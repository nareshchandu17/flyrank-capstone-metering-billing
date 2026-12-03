const crypto = require('crypto');
const pool = require('../../src/config/database');

/**
 * Fixture helpers for seeding database entities in integration tests
 */

async function createTestPlan({
  name = 'Custom Test Plan',
  apiCallsLimit = 1000,
  aiTokensLimit = 100000,
  allowOverage = false,
  basePriceCents = 0,
  stripePriceId = null
} = {}) {
  const res = await pool.query(
    `INSERT INTO plans (name, api_calls_limit, ai_tokens_limit, allow_overage, base_price_cents, stripe_price_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [name, apiCallsLimit, aiTokensLimit, allowOverage, basePriceCents, stripePriceId]
  );
  return res.rows[0];
}

async function getPlanByName(name) {
  const res = await pool.query('SELECT * FROM plans WHERE name = $1', [name]);
  return res.rows[0] || null;
}

async function createTestTenant({
  name = 'Test Company',
  email = `test-${Date.now()}-${Math.random().toString(36).substring(7)}@example.com`,
  planId = null,
  planName = 'Free',
  status = 'active',
  currency = 'usd',
  stripeCustomerId = null
} = {}) {
  let resolvedPlanId = planId;
  if (!resolvedPlanId) {
    const plan = await getPlanByName(planName);
    resolvedPlanId = plan ? plan.id : null;
  }

  const res = await pool.query(
    `INSERT INTO tenants (name, email, plan_id, status, currency, stripe_customer_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [name, email, resolvedPlanId, status, currency, stripeCustomerId]
  );
  return res.rows[0];
}

async function createTestApiKey({
  tenantId,
  name = 'Test Key'
}) {
  const secret = 'sk_live_' + crypto.randomBytes(24).toString('hex');
  const prefix = secret.substring(0, 12);
  const hash = crypto.createHash('sha256').update(secret).digest('hex');

  const res = await pool.query(
    `INSERT INTO api_keys (tenant_id, key_hash, prefix, name, status)
     VALUES ($1, $2, $3, $4, 'active')
     RETURNING id, tenant_id, prefix, name, status, created_at`,
    [tenantId, hash, prefix, name]
  );

  return {
    key: res.rows[0],
    secret
  };
}

async function createTestUser({
  auth0Sub = `auth0|${Date.now()}-${Math.random().toString(36).substring(7)}`,
  email = `user-${Date.now()}@example.com`,
  name = 'Test Developer'
} = {}) {
  const res = await pool.query(
    `INSERT INTO app_users (auth0_sub, email, name)
     VALUES ($1, $2, $3)
     RETURNING *`,
    [auth0Sub, email, name]
  );
  return res.rows[0];
}

async function addTenantMembership({
  tenantId,
  userId,
  role = 'Developer',
  status = 'active'
}) {
  const res = await pool.query(
    `INSERT INTO tenant_memberships (tenant_id, user_id, role, status)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [tenantId, userId, role, status]
  );
  return res.rows[0];
}

module.exports = {
  createTestPlan,
  getPlanByName,
  createTestTenant,
  createTestApiKey,
  createTestUser,
  addTenantMembership
};
