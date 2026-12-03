const request = require('supertest');
const app = require('../../src/app');
const { pool, resetDatabase } = require('../helpers/db');
const { createTestUser, createTestTenant, createTestPlan } = require('../helpers/fixtures');
const { createAccessToken } = require('../helpers/auth');
const pricingService = require('../../src/services/pricingService');
const stripeService = require('../../src/services/stripeService');
const invoiceService = require('../../src/services/invoiceService');
const meterService = require('../../src/services/meterService');
const { DEFAULT_PLANS, DEFAULT_PRICING_RULES } = require('../../src/config/defaultPricing');

describe('Integration Tests: Single Source of Truth Pricing, Admin Validation, Stripe & Invoices', () => {
  let adminUser;
  let adminToken;

  beforeEach(async () => {
    await resetDatabase();
    pricingService.invalidateCache();
    stripeService._priceIdCache.clear();

    adminUser = await createTestUser({
      email: 'platform-admin@flyrank.test'
    });
    await pool.query(
      'INSERT INTO platform_admins (user_id, granted_by) VALUES ($1, $2)',
      [adminUser.id, 'test-setup']
    );
    adminToken = createAccessToken({
      sub: adminUser.auth0_sub,
      email: adminUser.email
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  test('1. Authoritative default pricing rules and plans match database seed', async () => {
    const dbRules = await pricingService.loadPricingRules(pool);
    expect(dbRules.length).toBe(DEFAULT_PRICING_RULES.length);

    for (const def of DEFAULT_PRICING_RULES) {
      const found = dbRules.find(r => r.category === def.category && r.rule_key === def.rule_key);
      expect(found).toBeDefined();
      expect(Number(found.rate_cents)).toBe(def.rate_cents);
      expect(Number(found.unit_multiplier)).toBe(def.unit_multiplier);
      expect(Number(found.tier_min_units)).toBe(def.tier_min_units);
      expect(found.tier_max_units === null ? null : Number(found.tier_max_units)).toBe(def.tier_max_units);
    }

    const plansRes = await pool.query('SELECT * FROM plans');
    for (const defPlan of DEFAULT_PLANS) {
      const found = plansRes.rows.find(p => p.name === defPlan.name);
      if (found) {
        expect(found.base_price_cents).toBe(defPlan.base_price_cents);
      }
    }
  });

  test('2. Admin pricing rule update rejects overlapping/gapped/invalid tiers without mutating DB', async () => {
    const rulesRes = await pool.query("SELECT * FROM pricing_rules WHERE category = 'api_call' ORDER BY tier_min_units ASC");
    const tier1 = rulesRes.rows.find(r => r.rule_key === 'tier_1');
    const tier3 = rulesRes.rows.find(r => r.rule_key === 'tier_3');

    // Attempt to create a gap between tier_1 (max 9000) and tier_2 (min 10000)
    const gapRes = await request(app)
      .put(`/api/admin/pricing-rules/${tier1.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ tier_max_units: 9000 });
    expect(gapRes.status).toBe(400);
    expect(gapRes.body.error).toMatch(/gap/i);

    // Attempt to create an overlap between tier_1 (max 15000) and tier_2 (min 10000)
    const overlapRes = await request(app)
      .put(`/api/admin/pricing-rules/${tier1.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ tier_max_units: 15000 });
    expect(overlapRes.status).toBe(400);
    expect(overlapRes.body.error).toMatch(/overlap/i);

    // Attempt to bound the final tier (tier_3)
    const boundedRes = await request(app)
      .put(`/api/admin/pricing-rules/${tier3.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ tier_max_units: 500000 });
    expect(boundedRes.status).toBe(400);
    expect(boundedRes.body.error).toMatch(/unbounded/i);

    // Attempt negative rate
    const negRes = await request(app)
      .put(`/api/admin/pricing-rules/${tier1.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ rate_cents: -10 });
    expect(negRes.status).toBe(400);

    // Verify tier_1 was NOT mutated in DB
    const check = await pool.query('SELECT tier_max_units, rate_cents FROM pricing_rules WHERE id = $1', [tier1.id]);
    expect(Number(check.rows[0].tier_max_units)).toBe(10000);
    expect(Number(check.rows[0].rate_cents)).toBe(500);
  });

  test('3. Stripe resolvePriceId uses database plans.stripe_price_id before env fallback', async () => {
    const planName = `CustomStripePlan_${Date.now()}`;
    await pool.query(
      `INSERT INTO plans (name, api_calls_limit, ai_tokens_limit, allow_overage, base_price_cents, stripe_price_id)
       VALUES ($1, 5000, 500000, true, 1900, 'price_db_authoritative_123')`,
      [planName]
    );

    const resolved = await stripeService.resolvePriceId(planName);
    expect(resolved).toBe('price_db_authoritative_123');
  });

  test('4. Invoice line item descriptions reflect active database pricing rules dynamically', async () => {
    const plan = await createTestPlan({
      name: `DynamicInvoicePlan_${Date.now()}`,
      apiCallsLimit: 10000,
      aiTokensLimit: 10000000,
      allowOverage: true,
      basePriceCents: 0
    });
    await pricingService.loadPricingRules(pool);
    await pricingService.loadPlans(pool);
    const tenant = await createTestTenant({
      name: 'Dynamic Invoice Tenant',
      planId: plan.id
    });

    await meterService.recordUsage(tenant.id, 'ai_tokens', 1000000, `dyn-inv-1-${Date.now()}`, {
      input_tokens: 1000000,
      cached_input_tokens: 1000000,
      output_tokens: 1000000,
      reasoning_tokens: 1000000
    });

    const period = new Date().toISOString().substring(0, 7);
    const inv1 = await invoiceService.generateInvoice(tenant.id, period, { createStripeInvoice: false });
    const items1 = (await pool.query('SELECT * FROM invoice_line_items WHERE invoice_id = $1', [inv1.invoice.id])).rows;
    const descriptions1 = items1.map(li => li.description).join(' | ');

    // Default authoritative rates: input=$0.15/1M, cached=$0.075/1M, output=$0.60/1M, reasoning=$0.60/1M
    expect(descriptions1).toContain('@ $0.15/1M');
    expect(descriptions1).toContain('@ $0.075/1M');
    expect(descriptions1).toContain('@ $0.60/1M');
    expect(descriptions1).not.toContain('@ $0.30/1M');
    expect(descriptions1).not.toContain('@ $0.10/1M');

    // Now update input token rate via Admin API to 25 cents ($0.25/1M) and verify new invoice uses $0.25/1M
    const inputRuleRes = await pool.query(
      "SELECT id FROM pricing_rules WHERE category = 'ai_token' AND rule_key = 'input'"
    );
    try {
      const updateRes = await request(app)
        .put(`/api/admin/pricing-rules/${inputRuleRes.rows[0].id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ rate_cents: 25.0 });
      expect(updateRes.status).toBe(200);

      // Reload rules and plans and generate invoice for next tenant
      await pricingService.loadPricingRules(pool);
      await pricingService.loadPlans(pool);
      const tenant2 = await createTestTenant({
        name: 'Dynamic Invoice Tenant 2',
        planId: plan.id
      });
      await meterService.recordUsage(tenant2.id, 'ai_tokens', 1000000, `dyn-inv-2-${Date.now()}`, {
        input_tokens: 1000000
      });

      const inv2 = await invoiceService.generateInvoice(tenant2.id, period, { createStripeInvoice: false });
      const items2 = (await pool.query('SELECT * FROM invoice_line_items WHERE invoice_id = $1', [inv2.invoice.id])).rows;
      const descriptions2 = items2.map(li => li.description).join(' | ');
      expect(descriptions2).toContain('@ $0.25/1M');
      expect(inv2.invoice.amount_cents).toBe(25);
    } finally {
      // Always restore input rate back to 15.0 for subsequent tests
      await pool.query("UPDATE pricing_rules SET rate_cents = 15.0 WHERE id = $1", [inputRuleRes.rows[0].id]);
      pricingService.invalidateCache();
    }
  });
});
