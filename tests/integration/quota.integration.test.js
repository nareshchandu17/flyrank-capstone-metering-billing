const { pool, resetDatabase } = require('../helpers/db');
const { createTestPlan, createTestTenant } = require('../helpers/fixtures');
const meterService = require('../../src/services/meterService');
const notificationService = require('../../src/services/notificationService');

describe('Integration Tests: Quota Enforcement and Concurrency', () => {
  let strictPlan;
  let tenant;

  beforeEach(async () => {
    await resetDatabase();
    jest.restoreAllMocks();
    jest.spyOn(notificationService, 'dispatchUsageAlert').mockResolvedValue({ success: true });
    strictPlan = await createTestPlan({
      name: `Strict Quota Plan ${Date.now()}`,
      apiCallsLimit: 10,
      aiTokensLimit: 1000,
      allowOverage: false
    });
    tenant = await createTestTenant({
      name: 'Quota Limited Tenant',
      planId: strictPlan.id
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  test('1. Sequential quota exact boundaries: 8->1 (accepted), 9->1 (accepted=10), 10->1 (rejected)', async () => {
    // 8 calls recorded initially
    await meterService.recordUsage(tenant.id, 'api_call', 8, 'key-init-8', {});

    // 8 + 1 = 9 -> accepted
    const res9 = await meterService.recordUsage(tenant.id, 'api_call', 1, 'key-to-9', {});
    expect(res9.status).toBe('success');

    // 9 + 1 = 10 -> reaches exact limit -> accepted
    const res10 = await meterService.recordUsage(tenant.id, 'api_call', 1, 'key-to-10', {});
    expect(res10.status).toBe('success');

    // 10 + 1 = 11 -> exceeded -> rejected with quota error
    const res11 = await meterService.recordUsage(tenant.id, 'api_call', 1, 'key-exceed-1', {});
    expect(res11.status).toBe('rejected');
    expect(res11.statusCode).toBe(429);
  });

  test('2. Boundary check: Starting usage 9 requesting 2 calls is rejected', async () => {
    await meterService.recordUsage(tenant.id, 'api_call', 9, 'key-init-9', {});

    // 9 + 2 = 11 -> exceeded -> rejected
    const resOverflow = await meterService.recordUsage(tenant.id, 'api_call', 2, 'key-overflow-2', {});
    expect(resOverflow.status).toBe('rejected');
    expect([402, 429]).toContain(resOverflow.statusCode);

    const sumRes = await pool.query('SELECT sum(quantity)::int as total FROM usage_events WHERE tenant_id = $1', [tenant.id]);
    expect(sumRes.rows[0].total).toBe(9);
  });

  test('3. 50 concurrent requests against plan limit 10: exactly 10 accepted, 40 rejected', async () => {
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        meterService.recordUsage(tenant.id, 'api_call', 1, `concurrent-quota-${i}`, {})
      )
    );

    const accepted = results.filter((r) => r.status === 'success');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(accepted).toHaveLength(10);
    expect(rejected).toHaveLength(40);

    for (const rej of rejected) {
      expect([402, 429]).toContain(rej.statusCode);
    }

    const dbRes = await pool.query(
      'SELECT count(*)::int as count, sum(quantity)::int as total FROM usage_events WHERE tenant_id = $1',
      [tenant.id]
    );
    expect(dbRes.rows[0].count).toBe(10);
    expect(dbRes.rows[0].total).toBe(10);
  }, 20000);
});
