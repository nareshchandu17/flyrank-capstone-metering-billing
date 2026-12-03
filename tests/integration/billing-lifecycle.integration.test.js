const request = require('supertest');
const app = require('../../src/app');
const { pool, resetDatabase } = require('../helpers/db');
const { createTestTenant, createTestUser, addTenantMembership } = require('../helpers/fixtures');
const { createAccessToken } = require('../helpers/auth');
const stripeService = require('../../src/services/stripeService');
const invoiceService = require('../../src/services/invoiceService');
const { generateStripeSignature, createMockStripeEvent } = require('../helpers/stripe');

describe('Integration Tests: Billing Lifecycle (Subscriptions & Invoice State Machine)', () => {
  let tenant;
  let ownerUser;
  let authToken;

  beforeEach(async () => {
    await resetDatabase();
    jest.restoreAllMocks();

    tenant = await createTestTenant({ name: 'Lifecycle Corp', planName: 'Pro' });
    ownerUser = await createTestUser({ email: 'owner@lifecycle.test' });
    await addTenantMembership({
      tenantId: tenant.id,
      userId: ownerUser.id,
      role: 'Tenant Owner'
    });
    authToken = createAccessToken({
      sub: ownerUser.auth0_sub,
      email: ownerUser.email
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await pool.end();
  });

  describe('A. Stripe Subscription & Checkout Protection', () => {
    test('1. Rejects checkout creation with 409 if tenant already has an active subscription', async () => {
      await pool.query(
        `INSERT INTO subscriptions (tenant_id, stripe_subscription_id, status, plan_id)
         VALUES ($1, 'sub_existing_active_1', 'active', $2)`,
        [tenant.id, tenant.plan_id]
      );

      const mockStripe = {
        customers: { create: jest.fn() },
        checkout: { sessions: { create: jest.fn() } }
      };
      jest.spyOn(stripeService, 'getStripeClient').mockReturnValue(mockStripe);
      jest.spyOn(stripeService, 'resolvePriceId').mockResolvedValue('price_pro_test');

      await expect(stripeService.createCheckoutSession(tenant.id, 'Pro'))
        .rejects.toThrow(/already has an active subscription/i);

      expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    test('2. Reuses pending unexpired checkout session for same plan and rejects concurrent different plan', async () => {
      await pool.query("UPDATE tenants SET stripe_customer_id = 'cus_test_123' WHERE id = $1", [tenant.id]);

      const mockStripe = {
        customers: {
          retrieve: jest.fn().mockResolvedValue({ id: 'cus_test_123', deleted: false })
        },
        checkout: {
          sessions: {
            create: jest.fn().mockResolvedValue({
              id: 'cs_test_pending_1',
              url: 'https://checkout.stripe.com/pay/cs_test_pending_1'
            })
          }
        }
      };
      jest.spyOn(stripeService, 'getStripeClient').mockReturnValue(mockStripe);
      jest.spyOn(stripeService, 'resolvePriceId').mockResolvedValue('price_pro_test');

      // Concurrent calls for the same plan serialize via tenant FOR UPDATE lock
      const [res1, res2] = await Promise.all([
        stripeService.createCheckoutSession(tenant.id, 'Pro'),
        stripeService.createCheckoutSession(tenant.id, 'Pro')
      ]);

      expect(mockStripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
      expect(res1.sessionId).toBe('cs_test_pending_1');
      expect(res2.sessionId).toBe('cs_test_pending_1');
      expect(res1.reused || res2.reused).toBe(true);

      // Different plan while Pro checkout is pending is rejected with 409
      await expect(stripeService.createCheckoutSession(tenant.id, 'Enterprise'))
        .rejects.toThrow(/already pending/i);
    });

    test('3. Webhook checkout.session.completed and checkout.session.expired reconcile checkout_sessions state', async () => {
      await pool.query(
        `INSERT INTO checkout_sessions (tenant_id, plan_name, stripe_session_id, checkout_url, status, expires_at)
         VALUES ($1, 'Pro', 'cs_expire_1', 'https://checkout.stripe.com/1', 'pending', CURRENT_TIMESTAMP + INTERVAL '1 hour'),
                ($1, 'Pro', 'cs_complete_1', 'https://checkout.stripe.com/2', 'pending', CURRENT_TIMESTAMP + INTERVAL '1 hour')`,
        [tenant.id]
      );

      // Expire first session via webhook
      const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || 'whsec_test_secret_123';
      process.env.STRIPE_WEBHOOK_SECRET = webhookSecret;
      const Stripe = require('stripe');
      const stripeHelper = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_mock_key');
      jest.spyOn(stripeService, 'getStripeClient').mockReturnValue(stripeHelper);

      const expireEvent = createMockStripeEvent({
        type: 'checkout.session.expired',
        data: { id: 'cs_expire_1' }
      });
      const expirePayload = JSON.stringify(expireEvent);
      const expireSig = generateStripeSignature(expirePayload, webhookSecret);

      const expireRes = await request(app)
        .post('/api/stripe/webhooks')
        .set('stripe-signature', expireSig.header)
        .set('Content-Type', 'application/json')
        .send(expirePayload);
      expect(expireRes.status).toBe(200);

      const expiredRow = await pool.query(
        "SELECT status FROM checkout_sessions WHERE stripe_session_id = 'cs_expire_1'"
      );
      expect(expiredRow.rows[0].status).toBe('expired');

      // Complete second session via checkout.session.completed
      const completeEvent = createMockStripeEvent({
        type: 'checkout.session.completed',
        data: {
          id: 'cs_complete_1',
          customer: 'cus_completed_1',
          subscription: 'sub_completed_1',
          metadata: { tenant_id: tenant.id, plan_name: 'Pro' }
        }
      });
      const completePayload = JSON.stringify(completeEvent);
      const completeSig = generateStripeSignature(completePayload, webhookSecret);

      const completeRes = await request(app)
        .post('/api/stripe/webhooks')
        .set('stripe-signature', completeSig.header)
        .set('Content-Type', 'application/json')
        .send(completePayload);
      expect(completeRes.status).toBe(200);

      const completedRow = await pool.query(
        "SELECT status FROM checkout_sessions WHERE stripe_session_id = 'cs_complete_1'"
      );
      expect(completedRow.rows[0].status).toBe('completed');
    });
  });

  describe('B. Invoice Lifecycle (OPEN -> DRAFT -> FINALIZED -> PAID) & Adjustments', () => {
    const billingPeriod = '2026-11';

    test('4. Draft invoice can be recalculated as mid-period usage arrives, then finalized & locked', async () => {
      // Mid-period usage on Nov 10: 1,000 API calls ($5.00 = 500 cents)
      await pool.query(
        `INSERT INTO usage_events (tenant_id, usage_type, quantity, idempotency_key, created_at)
         VALUES ($1, 'api_call', 1000, 'nov-10-calls', '2026-11-10T10:00:00Z')`,
        [tenant.id]
      );

      // Generate initial OPEN/DRAFT invoice
      const draftRes = await invoiceService.generateInvoice(tenant.id, billingPeriod, {
        createStripeInvoice: false,
        status: 'draft'
      });
      expect(draftRes.invoice.status).toBe('draft');
      const initialAmount = draftRes.invoice.amount_cents;

      // More usage arrives on Nov 20: another 2,000 API calls ($10.00 = 1000 cents)
      await pool.query(
        `INSERT INTO usage_events (tenant_id, usage_type, quantity, idempotency_key, created_at)
         VALUES ($1, 'api_call', 2000, 'nov-20-calls', '2026-11-20T10:00:00Z')`,
        [tenant.id]
      );

      // Recalculate draft via HTTP API
      const recalcRes = await request(app)
        .post(`/api/invoices/${draftRes.invoice.id}/recalculate`)
        .set('Authorization', `Bearer ${authToken}`)
        .set('X-Tenant-ID', tenant.id);

      expect(recalcRes.status).toBe(200);
      expect(recalcRes.body.status).toBe('recalculated');
      expect(recalcRes.body.invoice.amount_cents).toBe(initialAmount + 1000);

      // Adjustments on a draft invoice must be rejected (400)
      const badAdjRes = await request(app)
        .post(`/api/invoices/${draftRes.invoice.id}/adjustments`)
        .set('Authorization', `Bearer ${authToken}`)
        .set('X-Tenant-ID', tenant.id)
        .send({
          adjustment_type: 'credit_note',
          amount_cents: 200,
          reason: 'Should fail on draft'
        });
      expect(badAdjRes.status).toBe(400);

      // Finalize invoice via HTTP API
      const finRes = await request(app)
        .post(`/api/invoices/${draftRes.invoice.id}/finalize`)
        .set('Authorization', `Bearer ${authToken}`)
        .set('X-Tenant-ID', tenant.id)
        .send({ create_stripe_invoice: false });

      expect(finRes.status).toBe(200);
      expect(finRes.body.invoice.status).toBe('finalized');
      expect(finRes.body.invoice.finalized_at).toBeTruthy();

      // Attempting to recalculate a finalized invoice must be rejected with 409 Conflict
      const blockedRecalc = await request(app)
        .post(`/api/invoices/${draftRes.invoice.id}/recalculate`)
        .set('Authorization', `Bearer ${authToken}`)
        .set('X-Tenant-ID', tenant.id);
      expect(blockedRecalc.status).toBe(409);

      // Issue a credit note adjustment on the finalized invoice
      const creditRes = await request(app)
        .post(`/api/invoices/${draftRes.invoice.id}/adjustments`)
        .set('Authorization', `Bearer ${authToken}`)
        .set('X-Tenant-ID', tenant.id)
        .send({
          adjustment_type: 'credit_note',
          amount_cents: 500,
          reason: 'Service SLA credit for Nov outage'
        });
      expect(creditRes.status).toBe(201);
      expect(creditRes.body.adjustment.amount_cents).toBe(-500);
      expect(creditRes.body.invoice.amount_cents).toBe(initialAmount + 1000); // Original finalized amount immutable
      expect(creditRes.body.invoice.net_amount_cents).toBe(initialAmount + 500); // Net reflects credit note
    });
  });
});
