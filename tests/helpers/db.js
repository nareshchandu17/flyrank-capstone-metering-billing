const pool = require('../../src/config/database');
const { pricingService } = require('../../src/config/pricing');

function assertTestDatabase() {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Refusing to run test database cleanup outside NODE_ENV=test.');
  }

  const databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl) {
    throw new Error('DATABASE_URL must point to the dedicated test database.');
  }

  const parsed = new URL(databaseUrl);
  const databaseName = parsed.pathname.replace(/^\//, '');

  if (!databaseName.endsWith('_test')) {
    throw new Error(
      `Refusing destructive cleanup of non-test database: ${databaseName}`
    );
  }
}

async function resetDatabase() {
  assertTestDatabase();

  await pool.query(`
    TRUNCATE TABLE
      invoice_adjustments,
      checkout_sessions,
      quota_reservations,
      invoice_line_items,
      invoices,
      usage_events,
      usage_alerts,
      webhook_events,
      api_keys,
      subscriptions,
      tenant_invitations,
      tenant_memberships,
      audit_logs,
      platform_admins,
      tenants,
      app_users
    RESTART IDENTITY CASCADE
  `);

  // Preserve seeded plans and pricing rules.
  await pricingService.loadPricingRules(pool);
  await pricingService.loadPlans(pool);
}

module.exports = {
  pool,
  resetDatabase,
  assertTestDatabase
};
