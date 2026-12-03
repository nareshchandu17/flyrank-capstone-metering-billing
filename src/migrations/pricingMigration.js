/**
 * Versioned Database Migration: Pricing Rules Schema & Data Upgrade
 * Migration ID: 20261125_01_pricing_rules_unit_multiplier_v2
 * 
 * Objectives:
 * 1. Detect legacy column types (e.g. billing_unit BIGINT / INTEGER / NUMERIC).
 * 2. Preserve numeric divisor from legacy billing_unit and backfill unit_multiplier.
 * 3. Convert billing_unit to descriptive human-readable strings (per_1m_tokens, per_1k_units, per_unit).
 * 4. Guard against the $10^6$ AI token pricing corruption bug where unit_multiplier was defaulted to 1.0.
 * 5. Validate every single pricing record transactionally.
 * 6. Refuse application startup if migration or validation fails.
 */

const { DEFAULT_PRICING_RULES } = require('../config/defaultPricing');

const MIGRATION_VERSION = '20261125_01_pricing_rules_unit_multiplier_v2';
const MIGRATION_DESCRIPTION = 'Migrate legacy billing_unit and backfill unit_multiplier with transactional validation';

/**
 * Custom error class for migration validation failures
 */
class MigrationValidationError extends Error {
  constructor(message, details = null) {
    super(`FATAL MIGRATION VALIDATION ERROR: ${message}`);
    this.name = 'MigrationValidationError';
    this.details = details;
  }
}

/**
 * Validate pricing records in memory
 * @param {Array<Object>} records 
 */
function validatePricingRecords(records) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new MigrationValidationError('No pricing rules exist after migration');
  }

  const numericRegex = /^\d+$/;

  for (const r of records) {
    const rate = Number(r.rate_cents);
    if (!Number.isFinite(rate) || rate < 0) {
      throw new MigrationValidationError(
        `Invalid rate_cents for rule "${r.rule_key}": ${r.rate_cents}. Must be a finite non-negative number.`,
        r
      );
    }

    const multiplier = Number(r.unit_multiplier);
    if (!Number.isFinite(multiplier) || multiplier <= 0) {
      throw new MigrationValidationError(
        `Invalid unit_multiplier for rule "${r.rule_key}": ${r.unit_multiplier}. Must be a positive number.`,
        r
      );
    }

    // Critical Sanity Check: AI tokens must NEVER have multiplier <= 1.0 (prevents $10^6 pricing explosion)
    if (r.category === 'ai_token' && multiplier < 1000) {
      throw new MigrationValidationError(
        `Catastrophic multiplier corruption detected for AI token rule "${r.rule_key}": multiplier is ${multiplier}, expected >= 1000 (standard: 1,000,000). Migration aborted to protect billing integrity.`,
        r
      );
    }

    if (!r.billing_unit || typeof r.billing_unit !== 'string' || r.billing_unit.trim() === '') {
      throw new MigrationValidationError(
        `Missing or empty billing_unit for rule "${r.rule_key}".`,
        r
      );
    }

    // Ensure billing_unit is converted to descriptive string and not raw digits
    if (numericRegex.test(r.billing_unit.trim())) {
      throw new MigrationValidationError(
        `billing_unit for rule "${r.rule_key}" was not converted to a descriptive string (still raw numeric: "${r.billing_unit}").`,
        r
      );
    }
  }

  // Ensure minimum essential rules exist
  const apiRules = records.filter(r => r.category === 'api_call' && r.is_active);
  const aiRules = records.filter(r => r.category === 'ai_token' && r.is_active);

  // 1. All 4 AI categories must be present
  const REQUIRED_AI_TOKENS = ['input', 'cached_input', 'output', 'reasoning'];
  const activeAiKeys = new Set(aiRules.map(r => r.rule_key));
  const missingAi = REQUIRED_AI_TOKENS.filter(k => !activeAiKeys.has(k));
  if (missingAi.length > 0) {
    throw new MigrationValidationError(`Missing required AI token pricing rules: [${missingAi.join(', ')}]. Expected all 4: input, cached_input, output, reasoning.`);
  }

  // 2. API Call Tier Contiguity & Boundedness
  if (apiRules.length === 0) {
    throw new MigrationValidationError('No active API call pricing rules found in database.');
  }

  const sortedApi = [...apiRules].sort((a, b) => (Number(a.tier_min_units) || 0) - (Number(b.tier_min_units) || 0));
  if (Number(sortedApi[0].tier_min_units || 0) !== 0) {
    throw new MigrationValidationError(`API tier 1 must start at 0 units, starts at ${sortedApi[0].tier_min_units}.`);
  }

  for (let i = 0; i < sortedApi.length - 1; i++) {
    const cur = sortedApi[i];
    const nxt = sortedApi[i + 1];
    const curMax = cur.tier_max_units != null ? Number(cur.tier_max_units) : null;
    const nxtMin = Number(nxt.tier_min_units) || 0;
    if (curMax === null) {
      throw new MigrationValidationError(`Intermediate API tier "${cur.rule_key}" is unbounded.`);
    }
    if (nxtMin < curMax) {
      throw new MigrationValidationError(`Tier overlap detected between "${cur.rule_key}" and "${nxt.rule_key}".`);
    }
    if (nxtMin > curMax) {
      throw new MigrationValidationError(`Tier gap detected between "${cur.rule_key}" and "${nxt.rule_key}".`);
    }
  }

  if (sortedApi[sortedApi.length - 1].tier_max_units != null) {
    throw new MigrationValidationError(`The final API call tier "${sortedApi[sortedApi.length - 1].rule_key}" must be unbounded.`);
  }

  return true;
}

/**
 * Execute transactional migration on the provided database client
 * @param {Object} client - A connected pg client or pool client (with BEGIN/COMMIT support)
 */
async function runPricingMigration(client) {
  let inTransaction = false;

  try {
    await client.query('BEGIN');
    inTransaction = true;

    // 1. Ensure schema_migrations table exists
    const smExistsRes = await client.query(`
      SELECT 1 FROM information_schema.tables 
      WHERE table_name = 'schema_migrations'
    `);
    if (smExistsRes.rows.length === 0) {
      await client.query(`
        CREATE TABLE schema_migrations (
          version VARCHAR(100) PRIMARY KEY,
          description TEXT,
          applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
    }

    // 2. Check if this migration was already applied
    const appliedRes = await client.query(
      'SELECT version FROM schema_migrations WHERE version = $1',
      [MIGRATION_VERSION]
    );

    // Check if pricing_rules table exists
    const tableExistsRes = await client.query(`
      SELECT 1 FROM information_schema.tables 
      WHERE table_name = 'pricing_rules' 
        AND table_schema = current_schema()
    `);
    const tableExists = tableExistsRes.rows.length > 0;

    if (!tableExists) {
      // ---------------------------------------------------------
      // FRESH INSTALLATION PATH
      // ---------------------------------------------------------
      console.log('📦 [Pricing Migration] Fresh database detected: creating pricing_rules table with modern schema...');

      await client.query(`
        CREATE TABLE pricing_rules (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          category VARCHAR(50) NOT NULL,
          rule_key VARCHAR(50) NOT NULL,
          tier_name VARCHAR(100),
          name VARCHAR(100) NOT NULL,
          rate_cents NUMERIC(14, 6) NOT NULL,
          billing_unit VARCHAR(50) NOT NULL DEFAULT 'per_unit',
          unit_multiplier NUMERIC(14, 2) NOT NULL DEFAULT 1.0,
          tier_min_units BIGINT DEFAULT 0,
          tier_max_units BIGINT DEFAULT NULL,
          currency VARCHAR(10) NOT NULL DEFAULT 'USD',
          is_active BOOLEAN NOT NULL DEFAULT true,
          metadata JSONB DEFAULT '{}'::jsonb,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT uq_pricing_rules_category_key UNIQUE (category, rule_key)
        );
        CREATE INDEX IF NOT EXISTS idx_pricing_rules_active ON pricing_rules(category, is_active);
      `);

      for (const rule of DEFAULT_PRICING_RULES) {
        await client.query(`
          INSERT INTO pricing_rules (category, rule_key, tier_name, name, rate_cents, billing_unit, unit_multiplier, currency, tier_min_units, tier_max_units, is_active)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
          ON CONFLICT (category, rule_key) DO NOTHING
        `, [
          rule.category,
          rule.rule_key,
          rule.tier_name,
          rule.name,
          rule.rate_cents,
          rule.billing_unit,
          rule.unit_multiplier,
          rule.currency,
          rule.tier_min_units,
          rule.tier_max_units,
          rule.is_active
        ]);
      }
    } else {
      // ---------------------------------------------------------
      // EXISTING / UPGRADE INSTALLATION PATH
      // ---------------------------------------------------------
      console.log('🔄 [Pricing Migration] Existing pricing_rules detected: inspecting column types and data...');

      const colRes = await client.query(`
        SELECT column_name, data_type 
        FROM information_schema.columns 
        WHERE table_name = 'pricing_rules' 
          AND table_schema = current_schema()
      `);
      const colMap = {};
      for (const col of colRes.rows) {
        colMap[col.column_name] = col.data_type.toLowerCase();
      }

      const billingUnitType = colMap['billing_unit'];
      const hasUnitMultiplier = 'unit_multiplier' in colMap;
      const isLegacyNumeric = ['bigint', 'integer', 'smallint', 'numeric', 'decimal', 'real', 'double precision'].includes(billingUnitType);

      // Ensure tier_name column exists
      if (!('tier_name' in colMap)) {
        await client.query('ALTER TABLE pricing_rules ADD COLUMN tier_name VARCHAR(100)');
      }

      // Ensure tier_min_units and tier_max_units columns exist
      if (!('tier_min_units' in colMap)) {
        await client.query('ALTER TABLE pricing_rules ADD COLUMN tier_min_units BIGINT DEFAULT 0');
      }
      if (!('tier_max_units' in colMap)) {
        await client.query('ALTER TABLE pricing_rules ADD COLUMN tier_max_units BIGINT DEFAULT NULL');
      }

      // Backfill default tier boundaries for standard API tiers if unpopulated or defaulted to 0
      await client.query(`
        UPDATE pricing_rules SET tier_min_units = 0, tier_max_units = 10000 
        WHERE rule_key = 'tier_1' AND (tier_max_units IS NULL OR tier_min_units = 0)
      `);
      await client.query(`
        UPDATE pricing_rules SET tier_min_units = 10000, tier_max_units = 100000 
        WHERE rule_key = 'tier_2' AND (tier_max_units IS NULL OR tier_min_units = 0)
      `);
      await client.query(`
        UPDATE pricing_rules SET tier_min_units = 100000, tier_max_units = NULL 
        WHERE rule_key = 'tier_3' AND (tier_min_units IS NULL OR tier_min_units = 0)
      `);

      // Step A: Ensure unit_multiplier column exists without corrupting existing records
      if (!hasUnitMultiplier) {
        console.log('➕ [Pricing Migration] Adding unit_multiplier column...');
        await client.query('ALTER TABLE pricing_rules ADD COLUMN unit_multiplier NUMERIC(14, 2)');
      }

      // Step B: Preserve numeric divisor and backfill unit_multiplier from numeric billing_unit
      if (isLegacyNumeric) {
        console.log(`🔍 [Pricing Migration] Detected legacy numeric billing_unit (${billingUnitType}). Migrating divisor into unit_multiplier...`);
        await client.query(`
          UPDATE pricing_rules 
          SET unit_multiplier = CAST(billing_unit AS NUMERIC(14, 2))
          WHERE unit_multiplier IS NULL OR unit_multiplier = 1.0
        `);
      } else {
        // If billing_unit was string, it might contain raw digits ('1000000', '1000')
        await client.query(`
          UPDATE pricing_rules 
          SET unit_multiplier = CASE
            WHEN billing_unit = '1000000' THEN 1000000.00
            WHEN billing_unit = '1000' THEN 1000.00
            WHEN billing_unit = '10000' THEN 10000.00
            WHEN billing_unit = '100000' THEN 100000.00
            WHEN category = 'ai_token' THEN 1000000.00
            WHEN category = 'api_call' AND rule_key IN ('tier_1', 'tier_2', 'tier_3') THEN 1000.00
            ELSE unit_multiplier
          END
          WHERE unit_multiplier IS NULL OR unit_multiplier = 1.0
        `);
      }

      // Step C: Guard against $10^6 AI token pricing corruption (recovering proper multipliers)
      await client.query(`
        UPDATE pricing_rules
        SET unit_multiplier = 1000000.00
        WHERE category = 'ai_token'
          AND (unit_multiplier IS NULL OR unit_multiplier <= 1.0)
      `);

      await client.query(`
        UPDATE pricing_rules
        SET unit_multiplier = 1000.00
        WHERE category = 'api_call'
          AND (unit_multiplier IS NULL OR unit_multiplier <= 1.0)
          AND rule_key IN ('tier_1', 'tier_2', 'tier_3')
      `);

      // Any remaining nulls get 1.0 default
      await client.query(`
        UPDATE pricing_rules
        SET unit_multiplier = 1.0
        WHERE unit_multiplier IS NULL
      `);

      // Ensure NOT NULL and default constraint on unit_multiplier
      await client.query(`
        ALTER TABLE pricing_rules ALTER COLUMN unit_multiplier SET NOT NULL;
        ALTER TABLE pricing_rules ALTER COLUMN unit_multiplier SET DEFAULT 1.0;
      `);

      // Step D: Convert billing_unit to VARCHAR(50) if it is numeric
      if (isLegacyNumeric) {
        console.log('🔄 [Pricing Migration] Converting billing_unit column type to VARCHAR(50)...');
        try {
          await client.query('ALTER TABLE pricing_rules ALTER COLUMN billing_unit TYPE VARCHAR(50)');
        } catch {
          await client.query('ALTER TABLE pricing_rules ALTER COLUMN billing_unit TYPE VARCHAR(50) USING billing_unit::text');
        }
      }

      // Step E: Convert numeric billing_unit values into descriptive strings
      await client.query(`
        UPDATE pricing_rules
        SET billing_unit = 'per_1m_tokens'
        WHERE (billing_unit = '1000000' OR category = 'ai_token')
          AND (billing_unit NOT LIKE 'per_%' OR billing_unit = '1000000')
      `);

      await client.query(`
        UPDATE pricing_rules
        SET billing_unit = 'per_1k_units'
        WHERE (billing_unit = '1000' OR (category = 'api_call' AND unit_multiplier = 1000.0))
          AND (billing_unit NOT LIKE 'per_%' OR billing_unit = '1000')
      `);

      await client.query(`
        UPDATE pricing_rules
        SET billing_unit = 'per_unit'
        WHERE billing_unit IN ('1', 'unit', '') OR billing_unit IS NULL
      `);

      await client.query(`
        ALTER TABLE pricing_rules ALTER COLUMN billing_unit SET NOT NULL;
        ALTER TABLE pricing_rules ALTER COLUMN billing_unit SET DEFAULT 'per_unit';
      `);

      // Ensure index exists
      await client.query('CREATE INDEX IF NOT EXISTS idx_pricing_rules_active ON pricing_rules(category, is_active)');

      // If table was completely empty, seed defaults
      const countRes = await client.query('SELECT COUNT(*) as count FROM pricing_rules');
      if (parseInt(countRes.rows[0].count, 10) === 0) {
        console.log('🌱 [Pricing Migration] Table empty: seeding default pricing rules...');
        for (const rule of DEFAULT_PRICING_RULES) {
          await client.query(`
            INSERT INTO pricing_rules (category, rule_key, tier_name, name, rate_cents, billing_unit, unit_multiplier, currency, tier_min_units, tier_max_units, is_active)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            ON CONFLICT (category, rule_key) DO NOTHING
          `, [
            rule.category,
            rule.rule_key,
            rule.tier_name,
            rule.name,
            rule.rate_cents,
            rule.billing_unit,
            rule.unit_multiplier,
            rule.currency,
            rule.tier_min_units,
            rule.tier_max_units,
            rule.is_active
          ]);
        }
      }
    }

    // ---------------------------------------------------------
    // STEP 5: TRANSACTIONAL RECORD VALIDATION
    // ---------------------------------------------------------
    console.log('🛡️ [Pricing Migration] Validating all pricing records for calculation safety...');
    const allRecordsRes = await client.query(`
      SELECT id, category, rule_key, name, rate_cents, billing_unit, unit_multiplier, tier_min_units, tier_max_units, is_active
      FROM pricing_rules
    `);

    validatePricingRecords(allRecordsRes.rows);

    // Record migration in schema_migrations
    await client.query(`
      INSERT INTO schema_migrations (version, description, applied_at)
      VALUES ($1, $2, CURRENT_TIMESTAMP)
      ON CONFLICT (version) DO UPDATE SET applied_at = CURRENT_TIMESTAMP
    `, [MIGRATION_VERSION, MIGRATION_DESCRIPTION]);

    await client.query('COMMIT');
    inTransaction = false;
    console.log(`✅ [Pricing Migration] Migration ${MIGRATION_VERSION} committed successfully.`);
    return true;
  } catch (err) {
    if (inTransaction) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        console.error('Error rolling back migration transaction:', rollbackErr.message);
      }
    }
    console.error(`❌ [Pricing Migration] FAILED: ${err.message}`);
    throw err;
  }
}

module.exports = {
  runPricingMigration,
  validatePricingRecords,
  MigrationValidationError,
  MIGRATION_VERSION,
  DEFAULT_PRICING_RULES
};
