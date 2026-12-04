const { pool, resetDatabase } = require('../helpers/db');
const { createTestPlan, createTestTenant } = require('../helpers/fixtures');
const meterService = require('../../src/services/meterService');
const invoiceService = require('../../src/services/invoiceService');
const pricingService = require('../../src/services/pricingService');

describe('Integration Tests: Invoices and Billing Engine', () => {
  let tenant;
  const billingPeriod = '2026-10';

  beforeEach(async () => {
    await resetDatabase();
    tenant = await createTestTenant({ name: 'Invoice Test Tenant', planName: 'Pro' });
  });

  afterAll(async () => {
    await pool.end();
  });

  test('1. Generate invoice with usage creates correct invoice and line items', async () => {
    // Record usage in October 2026
    await pool.query(
      `INSERT INTO usage_events (tenant_id, usage_type, quantity, idempotency_key, created_at)
       VALUES ($1, 'api_call', 500, 'usage-oct-01', '2026-10-15T12:00:00Z')`,
      [tenant.id]
    );

    const result = await invoiceService.generateInvoice(tenant.id, billingPeriod, {
      createStripeInvoice: false
    });

    expect(result.invoice).toBeDefined();
    expect(result.invoice.billing_period).toBe(billingPeriod);
    expect(result.invoice.amount_cents).toBeGreaterThan(0);

    const invRes = await pool.query(
      'SELECT * FROM invoices WHERE tenant_id = $1 AND billing_period = $2',
      [tenant.id, billingPeriod]
    );
    expect(invRes.rows).toHaveLength(1);

    const itemsRes = await pool.query(
      'SELECT * FROM invoice_line_items WHERE invoice_id = $1',
      [invRes.rows[0].id]
    );
    expect(itemsRes.rows.length).toBeGreaterThan(0);
  });

  test('2. Generate same invoice again returns existing invoice without duplicates', async () => {
    const first = await invoiceService.generateInvoice(tenant.id, billingPeriod, {
      createStripeInvoice: false
    });
    expect(first.invoice).toBeDefined();

    const second = await invoiceService.generateInvoice(tenant.id, billingPeriod, {
      createStripeInvoice: false
    });
    expect(second.status).toBe('existing');
    expect(second.invoice.id).toBe(first.invoice.id);

    const countRes = await pool.query(
      'SELECT count(*)::int as count FROM invoices WHERE tenant_id = $1 AND billing_period = $2',
      [tenant.id, billingPeriod]
    );
    expect(countRes.rows[0].count).toBe(1);
  });

  test('3. Concurrent invoice generation requests create only one invoice', async () => {
    const results = await Promise.all([
      invoiceService.generateInvoice(tenant.id, billingPeriod, { createStripeInvoice: false }),
      invoiceService.generateInvoice(tenant.id, billingPeriod, { createStripeInvoice: false }),
      invoiceService.generateInvoice(tenant.id, billingPeriod, { createStripeInvoice: false })
    ]);

    const countRes = await pool.query(
      'SELECT count(*)::int as count FROM invoices WHERE tenant_id = $1 AND billing_period = $2',
      [tenant.id, billingPeriod]
    );
    expect(countRes.rows[0].count).toBe(1);

    const invoiceIds = results.map((r) => r.invoice.id);
    expect(new Set(invoiceIds).size).toBe(1);
  });

  test('4. Financial invariant: Invoice amount_cents equals sum of line items', async () => {
    await pool.query(
      `INSERT INTO usage_events (tenant_id, usage_type, quantity, idempotency_key, created_at)
       VALUES ($1, 'api_call', 2000, 'usage-inv-fin', '2026-10-10T10:00:00Z')`,
      [tenant.id]
    );

    const result = await invoiceService.generateInvoice(tenant.id, billingPeriod, {
      createStripeInvoice: false
    });
    const invoiceId = result.invoice.id;

    const checkRes = await pool.query(
      `SELECT
         i.id,
         i.amount_cents,
         COALESCE(SUM(li.amount_cents), 0)::int AS line_item_total
       FROM invoices i
       LEFT JOIN invoice_line_items li ON li.invoice_id = i.id
       WHERE i.id = $1
       GROUP BY i.id`,
      [invoiceId]
    );

    expect(checkRes.rows).toHaveLength(1);
    expect(checkRes.rows[0].amount_cents).toBe(checkRes.rows[0].line_item_total);
  });

  test('5. Billing-period boundary excludes usage events outside period', async () => {
    // September event (before October)
    await pool.query(
      `INSERT INTO usage_events (tenant_id, usage_type, quantity, idempotency_key, created_at)
       VALUES ($1, 'api_call', 50000, 'usage-sep', '2026-09-30T23:59:59Z')`,
      [tenant.id]
    );
    // November event (after October)
    await pool.query(
      `INSERT INTO usage_events (tenant_id, usage_type, quantity, idempotency_key, created_at)
       VALUES ($1, 'api_call', 50000, 'usage-nov', '2026-11-01T00:00:01Z')`,
      [tenant.id]
    );

    // Generate for October with no October usage
    const result = await invoiceService.generateInvoice(tenant.id, billingPeriod, {
      createStripeInvoice: false
    });

    // Should only bill base fee for Pro plan ($49.00 = 4900 cents) without the 100,000 out-of-period calls
    const itemsRes = await pool.query(
      'SELECT * FROM invoice_line_items WHERE invoice_id = $1',
      [result.invoice.id]
    );
    const usageItems = itemsRes.rows.filter((item) => item.description.includes('Usage'));
    expect(usageItems).toHaveLength(0);
  });

  test('6. Fractional AI token rounding: 0.6 + 0.6 + 0.6 cents rounds combined total to 2 cents without 3-cent overcharge', async () => {
    const zeroBasePlan = await createTestPlan({
      name: `ZeroBaseFractional_${Date.now()}`,
      apiCallsLimit: 10000,
      aiTokensLimit: 10000000,
      allowOverage: true,
      basePriceCents: 0
    });
    await pricingService.loadPlans();
    const fracTenant = await createTestTenant({
      name: 'Fractional AI Tenant',
      planId: zeroBasePlan.id
    });

    // At default rates:
    // - 40,000 input tokens @ $0.15/1M (15 cents/1M) = 0.6 cents
    // - 80,000 cached_input tokens @ $0.075/1M (7.5 cents/1M) = 0.6 cents
    // - 10,000 output tokens @ $0.60/1M (60 cents/1M) = 0.6 cents
    // Combined exact = 1.8 cents -> 2 cents (NOT 1 + 1 + 1 = 3 cents)
    await pool.query(
      `INSERT INTO usage_events (tenant_id, usage_type, quantity, idempotency_key, metadata, created_at)
       VALUES ($1, 'ai_tokens', 130000, 'frac-06-06-06', $2, '2026-10-15T12:00:00Z')`,
      [
        fracTenant.id,
        JSON.stringify({
          input_tokens: 40000,
          cached_input_tokens: 80000,
          output_tokens: 10000
        })
      ]
    );

    const result = await invoiceService.generateInvoice(fracTenant.id, billingPeriod, {
      createStripeInvoice: false
    });

    expect(result.invoice.amount_cents).toBe(2);
    const lineItems = result.invoice.line_items;
    expect(lineItems).toHaveLength(3);

    const sumLineItems = lineItems.reduce((sum, li) => sum + li.amount_cents, 0);
    expect(sumLineItems).toBe(2);
    expect(lineItems.map((li) => li.amount_cents)).toEqual([1, 1, 0]);
  });

  test('7. Fractional AI token sweep across small amounts preserves invoice total == sum(line_items)', async () => {
    const zeroBasePlan = await createTestPlan({
      name: `ZeroBaseSweep_${Date.now()}`,
      apiCallsLimit: 10000,
      aiTokensLimit: 10000000,
      allowOverage: true,
      basePriceCents: 0
    });
    await pricingService.loadPlans();

    const cases = [
      // 0.3 + 0.3 + 0.3 = 0.9 -> 1 cent
      { input: 20000, cached: 40000, output: 5000, expectedCents: 1 },
      // 0.15 + 0.15 = 0.3 -> 0 cents
      { input: 10000, cached: 20000, output: 0, expectedCents: 0 },
      // 0.45 + 0.45 + 0.45 = 1.35 -> 1 cent
      { input: 30000, cached: 60000, output: 7500, expectedCents: 1 },
      // 0.75 + 0.75 + 0.60 = 2.10 -> 2 cents
      { input: 50000, cached: 100000, output: 10000, expectedCents: 2 },
      // 1.35 + 0.75 + 1.20 = 3.30 -> 3 cents
      { input: 90000, cached: 100000, output: 20000, expectedCents: 3 }
    ];

    for (let idx = 0; idx < cases.length; idx++) {
      const c = cases[idx];
      const t = await createTestTenant({
        name: `FracSweep_${idx}`,
        planId: zeroBasePlan.id
      });
      const total = c.input + c.cached + c.output;

      await pool.query(
        `INSERT INTO usage_events (tenant_id, usage_type, quantity, idempotency_key, metadata, created_at)
         VALUES ($1, 'ai_tokens', $2, $3, $4, '2026-10-15T12:00:00Z')`,
        [
          t.id,
          total,
          `sweep-${idx}`,
          JSON.stringify({
            input_tokens: c.input,
            cached_input_tokens: c.cached,
            output_tokens: c.output
          })
        ]
      );

      const res = await invoiceService.generateInvoice(t.id, billingPeriod, {
        createStripeInvoice: false
      });

      expect(res.invoice.amount_cents).toBe(c.expectedCents);
      const itemSum = res.invoice.line_items.reduce((sum, li) => sum + li.amount_cents, 0);
      expect(itemSum).toBe(res.invoice.amount_cents);
    }
  });
});
