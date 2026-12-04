const request = require('supertest');
const app = require('../../src/app');
const { pool, resetDatabase } = require('../helpers/db');
const { createTestPlan, createTestTenant } = require('../helpers/fixtures');
const { generateStripeSignature, createMockStripeEvent } = require('../helpers/stripe');
const stripeService = require('../../src/services/stripeService');

describe('Integration Tests: Stripe Webhooks and Lifecycle', () => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET || 'whsec_ci_placeholder';
  let tenant;

  beforeEach(async () => {
    await resetDatabase();
    tenant = await createTestTenant({
      name: 'Webhook Tenant',
      stripeCustomerId: 'cus_webhook_test_01'
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  test('1. Missing stripe-signature header returns 400', async () => {
    const res = await request(app)
      .post('/api/stripe/webhooks')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ id: 'evt_1' }));

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Missing stripe-signature header/i);
  });

  test('2. Invalid webhook signature returns 400', async () => {
    const payload = JSON.stringify({ id: 'evt_invalid_sig' });
    const res = await request(app)
      .post('/api/stripe/webhooks')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', 't=12345,v1=bad_signature')
      .send(payload);

    expect(res.status).toBe(400);
  });

  test('3. Valid checkout.session.completed marks webhook event as processed', async () => {
    const event = createMockStripeEvent({
      id: `evt_valid_${Date.now()}`,
      type: 'checkout.session.completed',
      data: {
        customer: tenant.stripe_customer_id,
        client_reference_id: tenant.id,
        metadata: { plan_name: 'Pro' }
      }
    });

    const payloadStr = JSON.stringify(event);
    const { header } = generateStripeSignature(payloadStr, secret);

    const res = await request(app)
      .post('/api/stripe/webhooks')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payloadStr);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');

    const dbRes = await pool.query('SELECT * FROM webhook_events WHERE stripe_event_id = $1', [event.id]);
    expect(dbRes.rows).toHaveLength(1);
    expect(dbRes.rows[0].status).toBe('processed');
  });

  test('4. Replaying a processed webhook returns duplicate without re-applying', async () => {
    const event = createMockStripeEvent({
      id: `evt_replay_${Date.now()}`,
      type: 'checkout.session.completed',
      data: {
        customer: tenant.stripe_customer_id,
        client_reference_id: tenant.id,
        metadata: { plan_name: 'Pro' }
      }
    });

    const payloadStr = JSON.stringify(event);
    const { header } = generateStripeSignature(payloadStr, secret);

    // First call
    const res1 = await request(app)
      .post('/api/stripe/webhooks')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payloadStr);
    expect(res1.status).toBe(200);

    // Second replay call
    const res2 = await request(app)
      .post('/api/stripe/webhooks')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payloadStr);
    expect(res2.status).toBe(200);
    expect(res2.body.status).toBe('duplicate');

    const dbRes = await pool.query('SELECT * FROM webhook_events WHERE stripe_event_id = $1', [event.id]);
    expect(dbRes.rows).toHaveLength(1);
    expect(dbRes.rows[0].status).toBe('processed');
  });

  test('5. Active processing event returns 409 conflict instead of duplicate processing', async () => {
    const eventId = `evt_processing_${Date.now()}`;
    await pool.query(
      `INSERT INTO webhook_events (stripe_event_id, event_type, status, created_at, updated_at)
       VALUES ($1, 'checkout.session.completed', 'processing', NOW(), NOW())`,
      [eventId]
    );

    const event = createMockStripeEvent({ id: eventId, type: 'checkout.session.completed' });
    const payloadStr = JSON.stringify(event);
    const { header } = generateStripeSignature(payloadStr, secret);

    const res = await request(app)
      .post('/api/stripe/webhooks')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payloadStr);

    expect(res.status).toBe(409);
  });

  test('6. Failed event can be retried successfully after prerequisite resolution', async () => {
    const nonExistentPlanName = `NonExistentPlan_${Date.now()}`;
    const eventId = `evt_fail_retry_${Date.now()}`;

    const event = createMockStripeEvent({
      id: eventId,
      type: 'checkout.session.completed',
      data: {
        customer: tenant.stripe_customer_id,
        client_reference_id: tenant.id,
        metadata: { plan_name: nonExistentPlanName }
      }
    });

    const payloadStr = JSON.stringify(event);
    const { header } = generateStripeSignature(payloadStr, secret);

    // 1st attempt fails because plan does not exist
    const res1 = await request(app)
      .post('/api/stripe/webhooks')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payloadStr);

    expect([400, 500]).toContain(res1.status);

    const failCheck = await pool.query('SELECT status FROM webhook_events WHERE stripe_event_id = $1', [eventId]);
    expect(failCheck.rows[0].status).toBe('failed');

    // Resolve prerequisite: create the missing plan
    await createTestPlan({ name: nonExistentPlanName });

    // 2nd attempt retry
    const res2 = await request(app)
      .post('/api/stripe/webhooks')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payloadStr);

    expect(res2.status).toBe(200);

    const successCheck = await pool.query('SELECT status FROM webhook_events WHERE stripe_event_id = $1', [eventId]);
    expect(successCheck.rows[0].status).toBe('processed');
  });

  test('7. Stale processing record (>5m) is automatically recovered and processed', async () => {
    const eventId = `evt_stale_${Date.now()}`;
    // Insert stale processing record updated 10 minutes ago
    await pool.query(
      `INSERT INTO webhook_events (stripe_event_id, event_type, status, created_at, updated_at)
       VALUES ($1, 'checkout.session.completed', 'processing', NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '10 minutes')`,
      [eventId]
    );

    const event = createMockStripeEvent({
      id: eventId,
      type: 'checkout.session.completed',
      data: {
        customer: tenant.stripe_customer_id,
        client_reference_id: tenant.id,
        metadata: { plan_name: 'Pro' }
      }
    });

    const payloadStr = JSON.stringify(event);
    const { header } = generateStripeSignature(payloadStr, secret);

    const res = await request(app)
      .post('/api/stripe/webhooks')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', header)
      .send(payloadStr);

    expect(res.status).toBe(200);

    const checkRes = await pool.query('SELECT status FROM webhook_events WHERE stripe_event_id = $1', [eventId]);
    expect(checkRes.rows[0].status).toBe('processed');
  });

  test('8. Delayed payment: checkout.session.completed (unpaid) withholds provisioning until async_payment_succeeded', async () => {
    const freePlanRes = await pool.query("SELECT id FROM plans WHERE name = 'Free'");
    const proPlanRes = await pool.query("SELECT id FROM plans WHERE name = 'Pro'");
    const freePlanId = freePlanRes.rows[0].id;
    const proPlanId = proPlanRes.rows[0].id;

    // Ensure tenant starts on Free plan with a pending checkout session
    await pool.query('UPDATE tenants SET plan_id = $1 WHERE id = $2', [freePlanId, tenant.id]);
    const sessionId = `cs_async_ok_${Date.now()}`;
    const subId = `sub_async_ok_${Date.now()}`;
    await pool.query(
      `INSERT INTO checkout_sessions (tenant_id, plan_name, stripe_session_id, status, expires_at)
       VALUES ($1, 'Pro', $2, 'pending', NOW() + INTERVAL '1 hour')`,
      [tenant.id, sessionId]
    );

    // 1. checkout.session.completed with payment_status: 'unpaid'
    const completedEvent = createMockStripeEvent({
      id: `evt_unpaid_${Date.now()}`,
      type: 'checkout.session.completed',
      data: {
        id: sessionId,
        customer: tenant.stripe_customer_id,
        client_reference_id: tenant.id,
        subscription: subId,
        payment_status: 'unpaid',
        metadata: { tenant_id: tenant.id, plan_name: 'Pro' }
      }
    });
    const payload1 = JSON.stringify(completedEvent);
    const sig1 = generateStripeSignature(payload1, secret).header;

    const res1 = await request(app)
      .post('/api/stripe/webhooks')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', sig1)
      .send(payload1);
    expect(res1.status).toBe(200);

    // Tenant MUST still be on Free plan, session still pending, subscription incomplete
    const tenantAfterUnpaid = await pool.query('SELECT plan_id FROM tenants WHERE id = $1', [tenant.id]);
    expect(tenantAfterUnpaid.rows[0].plan_id).toBe(freePlanId);

    const sessionAfterUnpaid = await pool.query(
      'SELECT status FROM checkout_sessions WHERE stripe_session_id = $1',
      [sessionId]
    );
    expect(sessionAfterUnpaid.rows[0].status).toBe('pending');

    const subAfterUnpaid = await pool.query(
      'SELECT status FROM subscriptions WHERE stripe_subscription_id = $1',
      [subId]
    );
    expect(subAfterUnpaid.rows[0].status).toBe('incomplete');

    // 2. checkout.session.async_payment_succeeded arrives later
    const asyncSucceededEvent = createMockStripeEvent({
      id: `evt_async_ok_${Date.now()}`,
      type: 'checkout.session.async_payment_succeeded',
      data: {
        id: sessionId,
        customer: tenant.stripe_customer_id,
        client_reference_id: tenant.id,
        subscription: subId,
        payment_status: 'paid',
        metadata: { tenant_id: tenant.id, plan_name: 'Pro' }
      }
    });
    const payload2 = JSON.stringify(asyncSucceededEvent);
    const sig2 = generateStripeSignature(payload2, secret).header;

    const res2 = await request(app)
      .post('/api/stripe/webhooks')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', sig2)
      .send(payload2);
    expect(res2.status).toBe(200);

    const tenantAfterPaid = await pool.query('SELECT plan_id FROM tenants WHERE id = $1', [tenant.id]);
    expect(tenantAfterPaid.rows[0].plan_id).toBe(proPlanId);

    const sessionAfterPaid = await pool.query(
      'SELECT status FROM checkout_sessions WHERE stripe_session_id = $1',
      [sessionId]
    );
    expect(sessionAfterPaid.rows[0].status).toBe('completed');

    const subAfterPaid = await pool.query(
      'SELECT status FROM subscriptions WHERE stripe_subscription_id = $1',
      [subId]
    );
    expect(subAfterPaid.rows[0].status).toBe('active');
  });

  test('9. Delayed payment: checkout.session.async_payment_failed cancels session, marks subscription incomplete_expired, and never upgrades tenant', async () => {
    const freePlanRes = await pool.query("SELECT id FROM plans WHERE name = 'Free'");
    const freePlanId = freePlanRes.rows[0].id;

    await pool.query('UPDATE tenants SET plan_id = $1 WHERE id = $2', [freePlanId, tenant.id]);
    const sessionId = `cs_async_fail_${Date.now()}`;
    const subId = `sub_async_fail_${Date.now()}`;
    await pool.query(
      `INSERT INTO checkout_sessions (tenant_id, plan_name, stripe_session_id, status, expires_at)
       VALUES ($1, 'Pro', $2, 'pending', NOW() + INTERVAL '1 hour')`,
      [tenant.id, sessionId]
    );

    // 1. Initial unpaid checkout.session.completed
    const unpaidEvent = createMockStripeEvent({
      id: `evt_unpaid_fail_${Date.now()}`,
      type: 'checkout.session.completed',
      data: {
        id: sessionId,
        customer: tenant.stripe_customer_id,
        client_reference_id: tenant.id,
        subscription: subId,
        payment_status: 'unpaid',
        metadata: { tenant_id: tenant.id, plan_name: 'Pro' }
      }
    });
    const payload1 = JSON.stringify(unpaidEvent);
    await request(app)
      .post('/api/stripe/webhooks')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', generateStripeSignature(payload1, secret).header)
      .send(payload1)
      .expect(200);

    // 2. Async payment fails
    const failEvent = createMockStripeEvent({
      id: `evt_async_fail_${Date.now()}`,
      type: 'checkout.session.async_payment_failed',
      data: {
        id: sessionId,
        customer: tenant.stripe_customer_id,
        client_reference_id: tenant.id,
        subscription: subId,
        payment_status: 'unpaid',
        metadata: { tenant_id: tenant.id, plan_name: 'Pro' }
      }
    });
    const payload2 = JSON.stringify(failEvent);
    const res2 = await request(app)
      .post('/api/stripe/webhooks')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', generateStripeSignature(payload2, secret).header)
      .send(payload2);
    expect(res2.status).toBe(200);

    // Tenant remains on Free plan
    const tenantAfterFail = await pool.query('SELECT plan_id FROM tenants WHERE id = $1', [tenant.id]);
    expect(tenantAfterFail.rows[0].plan_id).toBe(freePlanId);

    const sessionAfterFail = await pool.query(
      'SELECT status FROM checkout_sessions WHERE stripe_session_id = $1',
      [sessionId]
    );
    expect(sessionAfterFail.rows[0].status).toBe('cancelled');

    const subAfterFail = await pool.query(
      'SELECT status FROM subscriptions WHERE stripe_subscription_id = $1',
      [subId]
    );
    expect(subAfterFail.rows[0].status).toBe('incomplete_expired');
  });
});
