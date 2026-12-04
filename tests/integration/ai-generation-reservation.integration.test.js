const request = require('supertest');
const app = require('../../src/app');
const { pool, resetDatabase } = require('../helpers/db');
const { createTestPlan, createTestTenant, createTestApiKey } = require('../helpers/fixtures');
const aiService = require('../../src/services/aiService');
const meterService = require('../../src/services/meterService');

describe('Integration Tests: AI Generation Quota Reservation & Settlement', () => {
  let strictPlan;
  let tenant;
  let apiKey;

  beforeEach(async () => {
    await resetDatabase();
    jest.restoreAllMocks();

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
});
