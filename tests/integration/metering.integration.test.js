const { pool, resetDatabase } = require('../helpers/db');
const { createTestTenant } = require('../helpers/fixtures');
const meterService = require('../../src/services/meterService');

describe('Integration Tests: Metering and Idempotency', () => {
  let tenant;

  beforeEach(async () => {
    await resetDatabase();
    tenant = await createTestTenant({ name: 'Metering Test Corp', planName: 'Enterprise' });
  });

  afterAll(async () => {
    await pool.end();
  });

  test('1. Record valid usage creates exactly one event in database', async () => {
    const res = await meterService.recordUsage(tenant.id, 'api_call', 5, 'idemp-001', { source: 'test' });
    expect(res.status).toBe('success');
    expect(res.data?.id).toBeDefined();

    const dbRes = await pool.query('SELECT * FROM usage_events WHERE tenant_id = $1', [tenant.id]);
    expect(dbRes.rows).toHaveLength(1);
    expect(dbRes.rows[0].quantity).toBe(5);
    expect(dbRes.rows[0].idempotency_key).toBe('idemp-001');
  });

  test('2. Replaying identical request returns duplicate and creates no second event', async () => {
    const first = await meterService.recordUsage(tenant.id, 'api_call', 1, 'idemp-replay-001', {});
    expect(first.status).toBe('success');

    const second = await meterService.recordUsage(tenant.id, 'api_call', 1, 'idemp-replay-001', {});
    expect(second.status).toBe('duplicate');

    const dbRes = await pool.query('SELECT * FROM usage_events WHERE idempotency_key = $1', ['idemp-replay-001']);
    expect(dbRes.rows).toHaveLength(1);
  });

  test('3. Replaying same idempotency key with different quantity returns 409 Conflict', async () => {
    await meterService.recordUsage(tenant.id, 'api_call', 2, 'idemp-mismatch-qty', {});

    const res = await meterService.recordUsage(tenant.id, 'api_call', 5, 'idemp-mismatch-qty', {});
    expect(res.status).toBe('conflict');
    expect(res.statusCode).toBe(409);
  });

  test('4. Replaying same idempotency key with different usage type returns 409 Conflict', async () => {
    await meterService.recordUsage(tenant.id, 'api_call', 10, 'idemp-mismatch-type', {});

    const res = await meterService.recordUsage(tenant.id, 'ai_tokens', 10, 'idemp-mismatch-type', {});
    expect(res.status).toBe('conflict');
    expect(res.statusCode).toBe(409);
  });

  test('5. 50 simultaneous identical requests results in exactly 1 created and 49 duplicates', async () => {
    const key = 'parallel-identical-request-001';
    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        meterService.recordUsage(tenant.id, 'api_call', 1, key, {})
      )
    );

    const created = results.filter((r) => r.status === 'success');
    const duplicates = results.filter((r) => r.status === 'duplicate');

    expect(created).toHaveLength(1);
    expect(duplicates).toHaveLength(49);

    const dbRes = await pool.query('SELECT count(*)::int as count FROM usage_events WHERE idempotency_key = $1', [key]);
    expect(dbRes.rows[0].count).toBe(1);
  }, 15000);

  test('6. 50 simultaneous requests with distinct keys all record valid events', async () => {
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        meterService.recordUsage(tenant.id, 'api_call', 1, `parallel-distinct-${i}`, {})
      )
    );

    expect(results.every((r) => r.status === 'success')).toBe(true);

    const dbRes = await pool.query('SELECT count(*)::int as count FROM usage_events WHERE tenant_id = $1', [tenant.id]);
    expect(dbRes.rows[0].count).toBe(50);
  }, 15000);

  test('7. Invalid quantity or idempotency key fails validation and records no event', async () => {
    await expect(
      meterService.recordUsage(tenant.id, 'api_call', -1, 'idemp-invalid', {})
    ).rejects.toThrow();

    await expect(
      meterService.recordUsage(tenant.id, 'api_call', 1, '', {})
    ).rejects.toThrow();

    const dbRes = await pool.query('SELECT count(*)::int as count FROM usage_events WHERE tenant_id = $1', [tenant.id]);
    expect(dbRes.rows[0].count).toBe(0);
  });
});
