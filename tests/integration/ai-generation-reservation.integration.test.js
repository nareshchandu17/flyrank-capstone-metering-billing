const request = require('supertest');
const app = require('../../src/app');
const { pool, resetDatabase } = require('../helpers/db');
const { createTestPlan, createTestTenant, createTestApiKey } = require('../helpers/fixtures');
const aiService = require('../../src/services/aiService');
const meterService = require('../../src/services/meterService');
const notificationService = require('../../src/services/notificationService');

describe('Integration Tests: AI Generation Quota Reservation & Settlement', () => {
  let strictPlan;
  let tenant;
  let apiKey;

  beforeEach(async () => {
    await resetDatabase();
    jest.restoreAllMocks();
    jest.spyOn(notificationService, 'dispatchUsageAlert').mockResolvedValue({ success: true });

    strictPlan = await createTestPlan({
      name: `AI Strict Plan ${Date.now()}`,
      apiCallsLimit: 1000,
      aiTokensLimit: 200,
      allowOverage: false
    });

    tenant = await createTestTenant({
      name: 'AI Reservation Tenant',
      planId: strictPlan.id
    });

    const keyRecord = await createTestApiKey({
      tenantId: tenant.id,
      name: 'AI Test Key'
    });
    apiKey = keyRecord.secret;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await pool.end();
  });

  test('1. Successful generation reserves budget, settles actual tokens, and releases unused reservation', async () => {
    const spy = jest.spyOn(aiService, 'generateCompletion').mockResolvedValue({
      provider: 'mock-provider',
      model: 'gpt-test',
      text: 'Hello world response',
      tokens: {
        input_tokens: 10,
        cached_input_tokens: 2,
        output_tokens: 15,
        reasoning_tokens: 3,
        total_tokens: 30
      },
      latency_ms: 42
    });

    const idempotencyKey = `ai-success-${Date.now()}`;
    const res = await request(app)
      .post('/api/generate')
      .set('X-API-Key', apiKey)
      .send({
        prompt: 'Explain quantum computing briefly',
        max_tokens: 100,
        idempotency_key: idempotencyKey
      });

    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(res.body.generated_text).toBe('Hello world response');
    expect(res.body.billing_info.usage_recorded).toBeDefined();
    expect(res.body.billing_info.usage_recorded.quantity).toBe(30);
    expect(res.body.billing_info.tokens.input_tokens).toBe(10);
    expect(res.body.billing_info.tokens.cached_input_tokens).toBe(2);
    expect(res.body.billing_info.tokens.output_tokens).toBe(15);
    expect(res.body.billing_info.tokens.reasoning_tokens).toBe(3);

    // Verify reservation is settled and unused budget (104 - 30 = 74) is released
    const resDb = await pool.query(
      'SELECT * FROM quota_reservations WHERE tenant_id = $1 AND idempotency_key = $2',
      [tenant.id, idempotencyKey]
    );
    expect(resDb.rows.length).toBe(1);
    expect(resDb.rows[0].status).toBe('settled');
    expect(resDb.rows[0].actual_units).toBe(30);

    // Remaining quota should be 200 - 30 = 170 (not 200 - 104)
    const summary = await meterService.getUsageSummary(tenant.id);
    expect(summary.usage.ai_tokens.used).toBe(30);
    expect(summary.usage.ai_tokens.active_reservations).toBe(0);
    expect(summary.usage.ai_tokens.remaining).toBe(170);
  });

  test('2. Insufficient quota rejects BEFORE calling external AI provider', async () => {
    // Tenant has 200 limit; pre-consume 100 tokens
    await meterService.recordUsage(tenant.id, 'ai_tokens', 100, 'pre-used-100', {});

    const spy = jest.spyOn(aiService, 'generateCompletion');

    // Request with max_tokens=150 (budget > 100 remaining)
    const res = await request(app)
      .post('/api/generate')
      .set('X-API-Key', apiKey)
      .send({
        prompt: 'Write a very long essay',
        max_tokens: 150,
        idempotency_key: `ai-over-quota-${Date.now()}`
      });

    expect([402, 429]).toContain(res.status);
    expect(spy).not.toHaveBeenCalled();

    const usageRows = await pool.query('SELECT * FROM usage_events WHERE tenant_id = $1', [tenant.id]);
    expect(usageRows.rows.length).toBe(1); // Only the initial 100-token event
  });

  test('3. Idempotent retry after settlement returns cached response without re-invoking AI provider', async () => {
    const spy = jest.spyOn(aiService, 'generateCompletion').mockResolvedValue({
      provider: 'mock-provider',
      model: 'gpt-test',
      text: 'Cached response text',
      tokens: {
        input_tokens: 5,
        cached_input_tokens: 0,
        output_tokens: 10,
        reasoning_tokens: 0,
        total_tokens: 15
      },
      latency_ms: 25
    });

    const idempotencyKey = `ai-replay-${Date.now()}`;

    const firstRes = await request(app)
      .post('/api/generate')
      .set('X-API-Key', apiKey)
      .send({
        prompt: 'Hello',
        max_tokens: 50,
        idempotency_key: idempotencyKey
      });

    expect(firstRes.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);

    const retryRes = await request(app)
      .post('/api/generate')
      .set('X-API-Key', apiKey)
      .send({
        prompt: 'Hello',
        max_tokens: 50,
        idempotency_key: idempotencyKey
      });

    expect(retryRes.status).toBe(200);
    expect(retryRes.body.idempotent_replay).toBe(true);
    expect(retryRes.body.generated_text).toBe('Cached response text');
    expect(retryRes.body.billing_info.usage_recorded.quantity).toBe(15);
    expect(spy).toHaveBeenCalledTimes(1); // Never called a second time

    const events = await pool.query('SELECT * FROM usage_events WHERE tenant_id = $1', [tenant.id]);
    expect(events.rows.length).toBe(1);
  });

  test('4. In-flight pending reservation rejects concurrent duplicate idempotency key with 409', async () => {
    const idempotencyKey = `ai-inflight-${Date.now()}`;
    await meterService.createReservation({
      tenantId: tenant.id,
      reservedTokens: 50,
      idempotencyKey
    });

    const spy = jest.spyOn(aiService, 'generateCompletion');

    const res = await request(app)
      .post('/api/generate')
      .set('X-API-Key', apiKey)
      .send({
        prompt: 'Concurrent duplicate',
        max_tokens: 50,
        idempotency_key: idempotencyKey
      });

    expect(res.status).toBe(409);
    expect(spy).not.toHaveBeenCalled();
  });

  test('5. Provider failure releases reservation and restores full quota', async () => {
    jest.spyOn(aiService, 'generateCompletion').mockRejectedValue(
      new Error('Upstream AI provider timeout')
    );

    const idempotencyKey = `ai-fail-${Date.now()}`;
    const res = await request(app)
      .post('/api/generate')
      .set('X-API-Key', apiKey)
      .send({
        prompt: 'Trigger provider error',
        max_tokens: 150,
        idempotency_key: idempotencyKey
      });

    expect(res.status).toBe(500);

    const resDb = await pool.query(
      'SELECT * FROM quota_reservations WHERE tenant_id = $1 AND idempotency_key = $2',
      [tenant.id, idempotencyKey]
    );
    expect(resDb.rows.length).toBe(1);
    expect(resDb.rows[0].status).toBe('released');
    expect(resDb.rows[0].metadata.release_reason).toContain('Upstream AI provider timeout');

    // Full 200 tokens are available again
    const summary = await meterService.getUsageSummary(tenant.id);
    expect(summary.usage.ai_tokens.used).toBe(0);
    expect(summary.usage.ai_tokens.active_reservations).toBe(0);
    expect(summary.usage.ai_tokens.remaining).toBe(200);
  });

  test('6. Concurrent reservations serialize safely: 5 parallel requests with budget 110 against limit 200 allow only 1', async () => {
    const spy = jest.spyOn(aiService, 'generateCompletion').mockImplementation(async () => {
      // Simulate provider latency and consume 110 tokens so remaining quota (90) cannot fit another 108-token budget
      await new Promise((r) => setTimeout(r, 200));
      return {
        provider: 'mock-provider',
        model: 'gpt-test',
        text: 'Concurrent response',
        tokens: {
          input_tokens: 50,
          cached_input_tokens: 0,
          output_tokens: 60,
          reasoning_tokens: 0,
          total_tokens: 110
        },
        latency_ms: 200
      };
    });

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        request(app)
          .post('/api/generate')
          .set('X-API-Key', apiKey)
          .send({
            prompt: 'Concurrent test prompt with ten words here now',
            max_tokens: 100,
            idempotency_key: `concurrent-ai-${i}`
          })
      )
    );

    const successes = responses.filter((r) => r.status === 200);
    const rejections = responses.filter((r) => r.status === 402 || r.status === 429);

    expect(successes.length).toBe(1);
    expect(rejections.length).toBe(4);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test('7. Expired pending reservation is recovered and frees blocked quota', async () => {
    // Insert an expired pending reservation consuming 180 tokens
    await pool.query(
      `INSERT INTO quota_reservations (tenant_id, idempotency_key, usage_type, reserved_units, status, expires_at)
       VALUES ($1, $2, 'ai_tokens', 180, 'pending', CURRENT_TIMESTAMP - INTERVAL '2 minutes')`,
      [tenant.id, 'expired-res-key']
    );

    const recovered = await meterService.recoverExpiredReservations();
    expect(recovered.length).toBe(1);
    expect(recovered[0].idempotency_key).toBe('expired-res-key');

    const resDb = await pool.query(
      'SELECT status FROM quota_reservations WHERE tenant_id = $1 AND idempotency_key = $2',
      [tenant.id, 'expired-res-key']
    );
    expect(resDb.rows[0].status).toBe('expired');

    // Now a 150-token budget request succeeds
    jest.spyOn(aiService, 'generateCompletion').mockResolvedValue({
      provider: 'mock-provider',
      model: 'gpt-test',
      text: 'Recovered quota response',
      tokens: {
        input_tokens: 5,
        cached_input_tokens: 0,
        output_tokens: 10,
        reasoning_tokens: 0,
        total_tokens: 15
      },
      latency_ms: 15
    });

    const genRes = await request(app)
      .post('/api/generate')
      .set('X-API-Key', apiKey)
      .send({
        prompt: 'After recovery',
        max_tokens: 150,
        idempotency_key: 'after-recovery-key'
      });

    expect(genRes.status).toBe(200);
  });

  test('8. Actual usage exceeding reservation expands quota atomically when remaining quota exists', async () => {
    const reservation = await meterService.createReservation({
      tenantId: tenant.id,
      usageType: 'ai_tokens',
      reservedTokens: 100,
      idempotencyKey: 'overrun-expand-key'
    });
    expect(reservation.allowed).toBe(true);

    const settled = await meterService.settleReservation({
      reservationId: reservation.reservation.id,
      tenantId: tenant.id,
      actualTokens: 160,
      metadata: { input_tokens: 40, output_tokens: 120 }
    });

    expect(settled.status).toBe('success');
    expect(settled.settlementPolicy).toBe('additional_reservation');
    expect(settled.overrunTokens).toBe(0);
    expect(settled.reservation.reserved_units).toBe(160);
    expect(settled.reservation.actual_units).toBe(160);
    expect(settled.usageEvent.quantity).toBe(160);
    expect(settled.usageEvent.metadata.settlement_policy).toBe('additional_reservation');
  });

  test('9. Actual usage exceeding reservation on exhausted strict plan applies explicit overrun policy', async () => {
    // Reserve 150 of 200 tokens, then consume remaining 50 via another event so 0 quota remains
    const res1 = await meterService.createReservation({
      tenantId: tenant.id,
      usageType: 'ai_tokens',
      reservedTokens: 100,
      idempotencyKey: 'strict-overrun-debt-key'
    });
    expect(res1.allowed).toBe(true);

    await pool.query(
      `INSERT INTO usage_events (tenant_id, usage_type, quantity, idempotency_key, metadata)
       VALUES ($1, 'ai_tokens', 50, 'other-committed-usage', '{}'::jsonb)`,
      [tenant.id]
    );

    // strict_cap policy rejects with 402 without settling (150 used/reserved + 80 excess > 200 limit)
    await expect(
      meterService.settleReservation({
        reservationId: res1.reservation.id,
        tenantId: tenant.id,
        actualTokens: 180,
        overrunPolicy: 'strict_cap'
      })
    ).rejects.toMatchObject({ statusCode: 402, code: 'RESERVATION_OVERRUN_REJECTED' });

    // Default policy for already-executed external AI call records explicit billable debt
    const settled = await meterService.settleReservation({
      reservationId: res1.reservation.id,
      tenantId: tenant.id,
      actualTokens: 180,
      metadata: { input_tokens: 60, output_tokens: 120 }
    });

    expect(settled.status).toBe('success');
    expect(settled.settlementPolicy).toBe('recorded_debt');
    expect(settled.overrunTokens).toBe(80);
    expect(settled.reservation.reserved_units).toBe(100);
    expect(settled.reservation.actual_units).toBe(180);
    expect(settled.usageEvent.quantity).toBe(180);
    expect(settled.usageEvent.metadata.quota_overrun).toBe(true);
    expect(settled.usageEvent.metadata.overrun_tokens).toBe(80);
    expect(settled.usageEvent.metadata.settlement_policy).toBe('recorded_debt');
  });

  test('10. Actual usage exceeding reservation on allow_overage plan settles as overage_authorized', async () => {
    const overagePlan = await createTestPlan({
      name: `Overage AI Plan ${Date.now()}`,
      apiCallsLimit: 1000,
      aiTokensLimit: 200,
      allowOverage: true
    });
    const overageTenant = await createTestTenant({
      name: 'Overage AI Tenant',
      planId: overagePlan.id
    });

    const res1 = await meterService.createReservation({
      tenantId: overageTenant.id,
      usageType: 'ai_tokens',
      reservedTokens: 150,
      idempotencyKey: 'overage-auth-key'
    });
    expect(res1.allowed).toBe(true);

    const settled = await meterService.settleReservation({
      reservationId: res1.reservation.id,
      tenantId: overageTenant.id,
      actualTokens: 250
    });

    expect(settled.settlementPolicy).toBe('overage_authorized');
    expect(settled.overrunTokens).toBe(100);
    expect(settled.reservation.actual_units).toBe(250);
    expect(settled.usageEvent.quantity).toBe(250);
  });

  test('11. Reservation expiring during AI provider execution is rejected with 409 and coordinates with new reservation', async () => {
    jest.spyOn(aiService, 'generateCompletion').mockImplementation(async () => {
      // Simulate TTL expiring while provider is executing
      await pool.query(
        `UPDATE quota_reservations
         SET expires_at = CURRENT_TIMESTAMP - INTERVAL '10 seconds'
         WHERE tenant_id = $1 AND idempotency_key = $2`,
        [tenant.id, 'expire-during-exec-key']
      );

      return {
        provider: 'mock-provider',
        model: 'gpt-test',
        text: 'Late response after TTL',
        tokens: {
          input_tokens: 10,
          cached_input_tokens: 0,
          output_tokens: 20,
          reasoning_tokens: 0,
          total_tokens: 30
        },
        latency_ms: 50
      };
    });

    const genRes = await request(app)
      .post('/api/generate')
      .set('X-API-Key', apiKey)
      .send({
        prompt: 'Short prompt',
        max_tokens: 150,
        idempotency_key: 'expire-during-exec-key'
      });

    expect(genRes.status).toBe(409);
    expect(genRes.body.error).toMatch(/expired/i);

    const resDb = await pool.query(
      'SELECT status FROM quota_reservations WHERE tenant_id = $1 AND idempotency_key = $2',
      [tenant.id, 'expire-during-exec-key']
    );
    expect(resDb.rows[0].status).toBe('expired');

    const usageDb = await pool.query(
      'SELECT * FROM usage_events WHERE tenant_id = $1 AND idempotency_key = $2',
      [tenant.id, 'expire-during-exec-key']
    );
    expect(usageDb.rows.length).toBe(0);

    // Concurrent new reservation can safely claim the freed quota
    const nextRes = await meterService.createReservation({
      tenantId: tenant.id,
      usageType: 'ai_tokens',
      reservedTokens: 180,
      idempotencyKey: 'post-expiry-claim-key'
    });
    expect(nextRes.allowed).toBe(true);
  });

  test('12. Idempotency collision during settlement never overwrites an existing usage event', async () => {
    const res1 = await meterService.createReservation({
      tenantId: tenant.id,
      usageType: 'ai_tokens',
      reservedTokens: 50,
      idempotencyKey: 'collision-protect-key'
    });
    expect(res1.allowed).toBe(true);

    // Simulate an unrelated existing usage_events row with the same idempotency_key
    await pool.query(
      `INSERT INTO usage_events (tenant_id, usage_type, quantity, idempotency_key, metadata)
       VALUES ($1, 'ai_tokens', 42, 'collision-protect-key', '{"source":"preexisting"}'::jsonb)`,
      [tenant.id]
    );

    await expect(
      meterService.settleReservation({
        reservationId: res1.reservation.id,
        tenantId: tenant.id,
        actualTokens: 99,
        metadata: { source: 'overwrite-attempt' }
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_CONFLICT' });

    // Verify original usage_events row is completely untouched
    const usageDb = await pool.query(
      'SELECT quantity, metadata FROM usage_events WHERE tenant_id = $1 AND idempotency_key = $2',
      [tenant.id, 'collision-protect-key']
    );
    expect(usageDb.rows.length).toBe(1);
    expect(usageDb.rows[0].quantity).toBe(42);
    expect(usageDb.rows[0].metadata).toEqual({ source: 'preexisting' });
  });

  test('13. Concurrent settlement and new reservation coordinate atomically under tenant advisory lock', async () => {
    const res1 = await meterService.createReservation({
      tenantId: tenant.id,
      usageType: 'ai_tokens',
      reservedTokens: 100,
      idempotencyKey: 'concurrent-settle-1'
    });
    expect(res1.allowed).toBe(true);

    // Concurrently settle res1 with 150 tokens (requiring +50) while another request tries to reserve 100 tokens
    const [settleOutcome, reserveOutcome] = await Promise.all([
      meterService.settleReservation({
        reservationId: res1.reservation.id,
        tenantId: tenant.id,
        actualTokens: 150
      }),
      meterService.createReservation({
        tenantId: tenant.id,
        usageType: 'ai_tokens',
        reservedTokens: 100,
        idempotencyKey: 'concurrent-reserve-2'
      })
    ]);

    expect(settleOutcome.status).toBe('success');
    // Total quota is 200; both 150 settled + 100 reserved = 250 cannot both be strictly within 200
    const usageSum = await pool.query(
      'SELECT COALESCE(SUM(quantity), 0)::int AS total FROM usage_events WHERE tenant_id = $1',
      [tenant.id]
    );
    const pendingSum = await pool.query(
      `SELECT COALESCE(SUM(reserved_units), 0)::int AS total
       FROM quota_reservations
       WHERE tenant_id = $1 AND status = 'pending'`,
      [tenant.id]
    );
    // Either reserve2 was rejected (total = 150), or reserve2 ran first and settle1 recorded 50 debt (total = 150 + 100 pending)
    if (reserveOutcome.allowed) {
      expect(settleOutcome.settlementPolicy).toBe('recorded_debt');
      expect(pendingSum.rows[0].total).toBe(100);
    } else {
      expect(settleOutcome.settlementPolicy).toBe('additional_reservation');
      expect(usageSum.rows[0].total + pendingSum.rows[0].total).toBeLessThanOrEqual(200);
    }
  });
});
