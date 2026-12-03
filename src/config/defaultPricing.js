/**
 * Authoritative Default Pricing & Plan Configuration (Single Source of Truth)
 *
 * Used by:
 * - src/migrations/pricingMigration.js
 * - scripts/seed-db.js
 * - schema.sql (kept strictly synchronized)
 *
 * Tier Boundary Convention: Half-open intervals [tier_min_units, tier_max_units)
 * - Tier 1: [0, 10000)       -> units 1..10,000
 * - Tier 2: [10000, 100000)  -> units 10,001..100,000
 * - Tier 3: [100000, null)   -> units 100,001+
 */

const DEFAULT_PLANS = [
  {
    name: 'Free',
    api_calls_limit: 1000,
    ai_tokens_limit: 100000,
    allow_overage: false,
    base_price_cents: 0
  },
  {
    name: 'Pro',
    api_calls_limit: 10000,
    ai_tokens_limit: 1000000,
    allow_overage: true,
    base_price_cents: 2900
  },
  {
    name: 'Enterprise',
    api_calls_limit: 1000000,
    ai_tokens_limit: 50000000,
    allow_overage: true,
    base_price_cents: 29900
  }
];

const DEFAULT_PRICING_RULES = [
  {
    category: 'api_call',
    rule_key: 'tier_1',
    tier_name: 'API Calls Tier 1',
    name: 'API Calls (0 - 10,000)',
    rate_cents: 500.0,
    billing_unit: 'per_1k_units',
    unit_multiplier: 1000.0,
    currency: 'USD',
    tier_min_units: 0,
    tier_max_units: 10000,
    is_active: true
  },
  {
    category: 'api_call',
    rule_key: 'tier_2',
    tier_name: 'API Calls Tier 2',
    name: 'API Calls (10,000 - 100,000)',
    rate_cents: 300.0,
    billing_unit: 'per_1k_units',
    unit_multiplier: 1000.0,
    currency: 'USD',
    tier_min_units: 10000,
    tier_max_units: 100000,
    is_active: true
  },
  {
    category: 'api_call',
    rule_key: 'tier_3',
    tier_name: 'API Calls Tier 3',
    name: 'API Calls (100,000+)',
    rate_cents: 150.0,
    billing_unit: 'per_1k_units',
    unit_multiplier: 1000.0,
    currency: 'USD',
    tier_min_units: 100000,
    tier_max_units: null,
    is_active: true
  },
  {
    category: 'ai_token',
    rule_key: 'input',
    tier_name: 'AI Input Tokens',
    name: 'AI Input Tokens',
    rate_cents: 15.0,
    billing_unit: 'per_1m_tokens',
    unit_multiplier: 1000000.0,
    currency: 'USD',
    tier_min_units: 0,
    tier_max_units: null,
    is_active: true
  },
  {
    category: 'ai_token',
    rule_key: 'cached_input',
    tier_name: 'AI Cached Input Tokens',
    name: 'AI Cached Input Tokens',
    rate_cents: 7.5,
    billing_unit: 'per_1m_tokens',
    unit_multiplier: 1000000.0,
    currency: 'USD',
    tier_min_units: 0,
    tier_max_units: null,
    is_active: true
  },
  {
    category: 'ai_token',
    rule_key: 'output',
    tier_name: 'AI Output Tokens',
    name: 'AI Output Tokens',
    rate_cents: 60.0,
    billing_unit: 'per_1m_tokens',
    unit_multiplier: 1000000.0,
    currency: 'USD',
    tier_min_units: 0,
    tier_max_units: null,
    is_active: true
  },
  {
    category: 'ai_token',
    rule_key: 'reasoning',
    tier_name: 'AI Reasoning Tokens',
    name: 'AI Reasoning Tokens',
    rate_cents: 60.0,
    billing_unit: 'per_1m_tokens',
    unit_multiplier: 1000000.0,
    currency: 'USD',
    tier_min_units: 0,
    tier_max_units: null,
    is_active: true
  }
];

module.exports = {
  DEFAULT_PLANS,
  DEFAULT_PRICING_RULES
};
