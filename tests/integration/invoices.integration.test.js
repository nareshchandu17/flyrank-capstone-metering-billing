const { pool, resetDatabase } = require('../helpers/db');
const { createTestPlan, createTestTenant } = require('../helpers/fixtures');
const meterService = require('../../src/services/meterService');
const invoiceService = require('../../src/services/invoiceService');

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
});
