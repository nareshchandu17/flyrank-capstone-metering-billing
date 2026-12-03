const pool = require('../config/database');

/**
 * Database-Driven Pricing and Quota Service
 * 
 * Manages dynamic billing rates and plan configurations directly from PostgreSQL.
 * Rates and quotas are loaded from the database and cached with a short TTL,
 * ensuring database updates immediately reflect in calculations without redeployment.
 */

class PricingService {
  constructor() {
    this._cache = {
      rules: null,
      plans: null,
      lastFetched: 0,
    };
    this.CACHE_TTL_MS = 2000; // 2 seconds TTL allows immediate reflection of DB updates
    this._rulesRefreshPromise = null;
    this._plansRefreshPromise = null;
  }

  /**
   * Invalidate memory cache so next call immediately queries database
   */
  invalidateCache() {
    this._cache = {
      rules: null,
      plans: null,
      lastFetched: 0,
    };
    this._rulesRefreshPromise = null;
    this._plansRefreshPromise = null;
  }

  /**
   * Parse and validate a numeric unit multiplier
   * @param {*} rawMultiplier
   * @param {string} [ruleKey]
   * @returns {number}
   */
  _parsePositiveMultiplier(rawMultiplier, ruleKey = 'unknown') {
    if (
      rawMultiplier === null ||
      rawMultiplier === undefined ||
      (typeof rawMultiplier === 'string' && rawMultiplier.trim() === '')
    ) {
      throw new Error(
        `Invalid unit multiplier for rule ${ruleKey}: unit_multiplier is required and must be a finite positive number.`
      );
    }

    const multiplier = Number(rawMultiplier);
    if (!Number.isFinite(multiplier) || multiplier <= 0) {
      throw new Error(
        `Invalid unit multiplier for rule ${ruleKey}: unit_multiplier must be a finite positive number.`
      );
    }

    return multiplier;
  }

  /**
   * Validate pricing rules structure and consistency
   * Throws controlled configuration error if incomplete or invalid.
   * @param {Array<Object>} rules 
   */
  validatePricingRules(rules) {
    const diagnostic = this.diagnosePricingRules(rules);
    if (!diagnostic.isValid) {
      throw new Error(`Pricing configuration error: ${diagnostic.errors[0]}`);
    }
    return true;
  }

  /**
   * Diagnose pricing rules completeness, identifying missing categories,
   * gaps, overlaps, or unbounded issues without mutating the database.
   * 
   * @param {Array<Object>} rules 
   * @returns {Object} Diagnostic report object
   */
  diagnosePricingRules(rules) {
    const errors = [];
    const warnings = [];

    if (!Array.isArray(rules) || rules.length === 0) {
      errors.push('No active pricing rules found in database.');
      return {
        isValid: false,
        errors,
        warnings,
        missingAiTokens: ['input', 'cached_input', 'output', 'reasoning'],
        tierIssues: ['No API tiers defined.'],
        report: '⚠️ [Pricing Diagnostics] Table is empty or no active pricing rules loaded from database.'
      };
    }

    const apiRules = rules.filter(r => r.category === 'api_call' && r.is_active !== false);
    const aiRules = rules.filter(r => r.category === 'ai_token' && r.is_active !== false);

    // 1. AI Token Categories Completeness (all 4 required)
    const REQUIRED_AI_TOKENS = ['input', 'cached_input', 'output', 'reasoning'];
    const activeAiKeys = new Set(aiRules.map(r => r.rule_key));
    const missingAi = REQUIRED_AI_TOKENS.filter(k => !activeAiKeys.has(k));
    if (missingAi.length > 0) {
      errors.push(
        `Missing required AI token pricing rules: [${missingAi.join(', ')}]. All 4 AI categories (input, cached_input, output, reasoning) must be configured and active.`
      );
    }

    // Validate rates and multipliers
    for (const rule of rules) {
      if (
        rule.rate_cents === null ||
        rule.rate_cents === undefined ||
        (typeof rule.rate_cents === 'string' && rule.rate_cents.trim() === '')
      ) {
        errors.push(`Rule "${rule.rule_key}" has missing or empty rate_cents.`);
      } else {
        const rate = Number(rule.rate_cents);
        if (!Number.isFinite(rate) || rate < 0) {
          errors.push(`Rule "${rule.rule_key}" has invalid rate_cents (${rule.rate_cents}). Must be a non-negative number.`);
        }
      }

      try {
        this._parsePositiveMultiplier(rule.unit_multiplier, rule.rule_key);
      } catch (err) {
        errors.push(err.message);
      }
    }

    // 2. API Call Tier Completeness, Overlap, Gap, and Unbounded Final Tier Validation
    const tierIssues = [];
    if (apiRules.length === 0) {
      errors.push('No active pricing rules configured for category "api_call".');
      tierIssues.push('No active API tiers found.');
    } else {
      const sortedApi = [...apiRules].sort((a, b) => (Number(a.tier_min_units) || 0) - (Number(b.tier_min_units) || 0));

      for (const tier of sortedApi) {
        const tMin = tier.tier_min_units !== null && tier.tier_min_units !== undefined ? Number(tier.tier_min_units) : 0;
        if (!Number.isInteger(tMin) || tMin < 0) {
          const msg = `Tier "${tier.rule_key}" has invalid tier_min_units (${tier.tier_min_units}). Must be a non-negative integer.`;
          errors.push(msg);
          tierIssues.push(msg);
        }
        if (tier.tier_max_units !== null && tier.tier_max_units !== undefined) {
          const tMax = Number(tier.tier_max_units);
          if (!Number.isInteger(tMax) || tMax <= tMin) {
            const msg = `Tier "${tier.rule_key}" has invalid tier_max_units (${tier.tier_max_units}). Must be an integer strictly greater than tier_min_units (${tMin}).`;
            errors.push(msg);
            tierIssues.push(msg);
          }
        }
      }

      const firstMin = Number(sortedApi[0].tier_min_units) || 0;
      if (firstMin !== 0) {
        const msg = `API call tier 1 must start at 0 units, but starts at ${firstMin}. Volume between 0 and ${firstMin} is unpriced.`;
        errors.push(msg);
        tierIssues.push(msg);
      }

      for (let i = 0; i < sortedApi.length - 1; i++) {
        const currentTier = sortedApi[i];
        const nextTier = sortedApi[i + 1];

        const currentMin = Number(currentTier.tier_min_units) || 0;
        const currentMax = currentTier.tier_max_units != null ? Number(currentTier.tier_max_units) : null;
        const nextMin = Number(nextTier.tier_min_units) || 0;

        if (currentMax === null) {
          const msg = `Intermediate API call tier "${currentTier.rule_key}" is unbounded (tier_max_units is null). Only the final tier may be unbounded.`;
          errors.push(msg);
          tierIssues.push(msg);
        } else if (currentMax <= currentMin) {
          const msg = `Tier "${currentTier.rule_key}" has invalid bounds: tier_max_units (${currentMax}) must be strictly greater than tier_min_units (${currentMin}).`;
          errors.push(msg);
          tierIssues.push(msg);
        } else {
          if (nextMin < currentMax) {
            const msg = `Tier overlap detected: "${currentTier.rule_key}" ends at ${currentMax}, but "${nextTier.rule_key}" starts at ${nextMin}.`;
            errors.push(msg);
            tierIssues.push(msg);
          } else if (nextMin > currentMax) {
            const msg = `Tier gap detected: "${currentTier.rule_key}" ends at ${currentMax}, but "${nextTier.rule_key}" starts at ${nextMin}. Units from ${currentMax} to ${nextMin} are unpriced.`;
            errors.push(msg);
            tierIssues.push(msg);
          }
        }
      }

      const lastTier = sortedApi[sortedApi.length - 1];
      if (lastTier.tier_max_units != null) {
        const msg = `The final API call tier "${lastTier.rule_key}" must be unbounded (tier_max_units must be null) to ensure usage above ${lastTier.tier_min_units} units is billable.`;
        errors.push(msg);
        tierIssues.push(msg);
      }
    }

    const isValid = errors.length === 0;
    const reportLines = [
      '================================================================================',
      isValid ? '✅ [PRICING CONFIGURATION DIAGNOSTIC] All active pricing rules are valid.' : '⚠️ [PRICING CONFIGURATION DIAGNOSTIC REPORT]',
      isValid ? '   All 4 AI token categories and contiguous API call tiers are fully verified.' : '   The active pricing configuration has detected anomalies that require administrator attention:'
    ];

    if (!isValid) {
      if (missingAi.length > 0) {
        reportLines.push(`   - Missing AI Token Rules: [${missingAi.join(', ')}] (Expected: input, cached_input, output, reasoning)`);
      }
      if (tierIssues.length > 0) {
        tierIssues.forEach(issue => reportLines.push(`   - Tier Issue: ${issue}`));
      }
      errors.forEach(err => {
        if (!missingAi.some(m => err.includes(m)) && !tierIssues.includes(err)) {
          reportLines.push(`   - Error: ${err}`);
        }
      });
      reportLines.push('   Note: The billing engine does NOT silently insert default prices to protect administrative intent.');
      reportLines.push('   Please add or correct the missing rules in the database.');
    }
    reportLines.push('================================================================================');

    return {
      isValid,
      errors,
      warnings,
      missingAiTokens: missingAi,
      tierIssues,
      report: reportLines.join('\n')
    };
  }

  /**
   * Load active pricing rules from database
   * @param {Object} [client] - Database client or pool
   * @returns {Promise<Array<Object>>}
   */
  async loadPricingRules(client = pool) {
    const query = `
      SELECT
        id,
        category,
        rule_key,
        tier_name,
        rate_cents,
        billing_unit,
        unit_multiplier,
        currency,
        tier_min_units,
        tier_max_units,
        is_active,
        metadata
      FROM pricing_rules
      WHERE is_active = true
      ORDER BY category, tier_min_units ASC NULLS FIRST
    `;
    const res = await client.query(query);
    const rules = res.rows.map(row => ({
      ...row,
      rate_cents: Number(row.rate_cents),
      billing_unit: row.billing_unit,
      unit_multiplier:
        row.unit_multiplier === null || row.unit_multiplier === undefined || row.unit_multiplier === ''
          ? NaN
          : Number(row.unit_multiplier),
      tier_min_units: row.tier_min_units != null ? Number(row.tier_min_units) : 0,
      tier_max_units: row.tier_max_units != null ? Number(row.tier_max_units) : null,
    }));

    this.validatePricingRules(rules);
    this._cache.rules = rules;
    this._cache.lastFetched = Date.now();
    return rules;
  }

  /**
   * Load all plans from database
   * @param {Object} [client] - Database client or pool
   * @returns {Promise<Object>} Map of planName -> planObject
   */
  async loadPlans(client = pool) {
    const query = `
      SELECT id, name, api_calls_limit, ai_tokens_limit, allow_overage, 
             COALESCE(base_price_cents, 0) as base_price_cents, stripe_price_id
      FROM plans
      ORDER BY base_price_cents ASC
    `;
    const res = await client.query(query);
    const planMap = {};
    for (const row of res.rows) {
      planMap[row.name] = {
        id: row.id,
        name: row.name,
        api_calls_limit: Number(row.api_calls_limit),
        ai_tokens_limit: Number(row.ai_tokens_limit),
        allow_overage: Boolean(row.allow_overage),
        base_price_cents: Number(row.base_price_cents),
        stripe_price_id: row.stripe_price_id || null,
      };
    }

    this._cache.plans = planMap;
    return planMap;
  }

  /**
   * Get active pricing rules, refreshing cache if expired.
   * Utilizes a shared in-flight refresh promise to prevent thundering herd under concurrent load.
   * 
   * @param {Object} [client] 
   * @returns {Promise<Array<Object>>}
   */
  async getActivePricingRules(client = pool) {
    const now = Date.now();
    if (this._cache.rules && (now - this._cache.lastFetched < this.CACHE_TTL_MS)) {
      return this._cache.rules;
    }

    if (this._rulesRefreshPromise) {
      return this._rulesRefreshPromise;
    }

    this._rulesRefreshPromise = (async () => {
      try {
        const rules = await this.loadPricingRules(client);
        return rules;
      } finally {
        this._rulesRefreshPromise = null;
      }
    })();

    return this._rulesRefreshPromise;
  }

  /**
   * Get plans map, refreshing cache if expired.
   * Utilizes a shared in-flight refresh promise to prevent thundering herd under concurrent load.
   * 
   * @param {Object} [client]
   * @returns {Promise<Object>}
   */
  async getPlans(client = pool) {
    const now = Date.now();
    if (this._cache.plans && (now - this._cache.lastFetched < this.CACHE_TTL_MS)) {
      return this._cache.plans;
    }

    if (this._plansRefreshPromise) {
      return this._plansRefreshPromise;
    }

    this._plansRefreshPromise = (async () => {
      try {
        const plans = await this.loadPlans(client);
        return plans;
      } finally {
        this._plansRefreshPromise = null;
      }
    })();

    return this._plansRefreshPromise;
  }

  /**
   * Synchronously get cached rules or throw controlled configuration error
   * @param {string} [category]
   * @returns {Array<Object>}
   */
  getCachedRules(category = null) {
    const rules = this._cache.rules;
    if (!rules || rules.length === 0) {
      throw new Error(
        'Pricing configuration error: No active pricing rules loaded from database. Ensure pricing_rules table is populated and database connection is active.'
      );
    }
    if (category) {
      const filtered = rules.filter(r => r.category === category);
      if (filtered.length === 0) {
        throw new Error(`Pricing configuration error: No active pricing rules found for category "${category}".`);
      }
      return filtered;
    }
    return rules;
  }

  /**
   * Synchronously get cached plan or throw controlled configuration error
   * @param {string} planName
   * @returns {Object}
   */
  getCachedPlan(planName) {
    const plans = this._cache.plans;
    if (!plans || Object.keys(plans).length === 0) {
      throw new Error(
        'Plan configuration error: No plans loaded from database. Ensure plans table is populated and database connection is active.'
      );
    }
    const plan = plans[planName];
    if (!plan) {
      throw new Error(`Plan configuration error: Plan "${planName}" not found in database.`);
    }
    return plan;
  }

  /**
   * Get plan by name (alias for getCachedPlan)
   * @param {string} planName 
   * @returns {Object}
   */
  getPlan(planName) {
    return this.getCachedPlan(planName);
  }

  /**
   * Helper to resolve unit multiplier from rule record
   * @param {Object} rule 
   * @returns {number}
   */
  getUnitMultiplier(rule) {
    if (!rule || typeof rule !== 'object') {
      throw new Error('Invalid pricing rule: rule object is required.');
    }
    return this._parsePositiveMultiplier(rule.unit_multiplier, rule.rule_key);
  }

  /**
   * Manually prime/inject rules and plans into memory (used for tests or bootstrap)
   * @param {Array<Object>} rules 
   * @param {Object|Array<Object>} [plans]
   */
  setInMemoryConfig(rules, plans = null) {
    this.validatePricingRules(rules);
    this._cache.rules = rules;
    if (plans) {
      if (Array.isArray(plans)) {
        const plansMap = {};
        for (const p of plans) {
          plansMap[p.name] = { ...p };
        }
        this._cache.plans = plansMap;
      } else {
        this._cache.plans = plans;
      }
    }
    this._cache.lastFetched = Date.now();
  }

  /**
   * Calculate API call cost using database pricing rules
   * Supports tiered boundaries (tier_1, tier_2, tier_3) or flat rates
   * 
   * @param {number} quantity - Number of API calls
   * @param {Array<Object>} [rules] - Optional explicit rules array
   * @returns {number} Cost in integer cents
   */
  calculateAPICallCost(quantity, rules = null) {
    if (quantity == null || isNaN(quantity)) {
      throw new Error(`Invalid API call quantity: ${quantity}`);
    }
    const qty = parseInt(quantity, 10);
    if (qty <= 0) return 0;

    const activeRules = rules ? rules.filter(r => r.category === 'api_call') : this.getCachedRules('api_call');
    if (!activeRules || activeRules.length === 0) {
      throw new Error('Pricing configuration error: No active pricing rules found for "api_call".');
    }

    const sortedTiers = [...activeRules].sort((a, b) => (Number(a.tier_min_units) || 0) - (Number(b.tier_min_units) || 0));

    // Calculate in integer micro-cents (1 cent = 10,000 micro-cents) using half-open intervals [min, max)
    let totalMicroCents = 0;
    for (const tier of sortedTiers) {
      const min = Number(tier.tier_min_units) || 0;
      const max = tier.tier_max_units != null ? Number(tier.tier_max_units) : Infinity;

      if (qty > min) {
        const unitsInTier = Math.max(0, Math.min(qty, max) - min);
        if (unitsInTier > 0) {
          const rate = Number(tier.rate_cents);
          const divisor = this.getUnitMultiplier(tier);
          totalMicroCents += Math.round((unitsInTier * rate * 10000) / divisor);
        }
      }
    }

    return Math.round(totalMicroCents / 10000);
  }

  /**
   * Format an active pricing rule's rate into a human-readable invoice label (e.g. "$0.15/1M" or "$0.075/1M")
   * @param {Object} rule
   * @returns {string}
   */
  formatRuleRateLabel(rule) {
    if (!rule) return '';
    const rateCents = Number(rule.rate_cents);
    const divisor = this.getUnitMultiplier(rule);
    const dollars = rateCents / 100;
    // Preserve up to 4 decimals without trailing unnecessary zeros beyond 2 decimals
    let dollarStr = dollars.toFixed(4).replace(/0+$/, '');
    const dotIdx = dollarStr.indexOf('.');
    if (dotIdx !== -1 && dollarStr.length - dotIdx - 1 < 2) {
      dollarStr = dollars.toFixed(2);
    }

    let unitLabel;
    if (divisor === 1000000) unitLabel = '1M';
    else if (divisor === 1000) unitLabel = '1K';
    else if (divisor === 1) unitLabel = 'unit';
    else unitLabel = `${divisor.toLocaleString()} units`;

    return `$${dollarStr}/${unitLabel}`;
  }

  /**
   * Normalize token type to match database rule keys
   * @param {string} tokenType 
   * @returns {string}
   */
  normalizeTokenType(tokenType) {
    if (!tokenType || typeof tokenType !== 'string') return '';
    const clean = tokenType.trim().toLowerCase();
    if (clean === 'input_tokens' || clean === 'input') return 'input';
    if (clean === 'cached_input_tokens' || clean === 'cached_input' || clean === 'cached_tokens') return 'cached_input';
    if (clean === 'output_tokens' || clean === 'output') return 'output';
    if (clean === 'reasoning_tokens' || clean === 'reasoning') return 'reasoning';
    return clean;
  }

  /**
   * Find AI token rule from active rules
   * @param {string} tokenType 
   * @param {Array<Object>} [rules]
   * @returns {Object}
   */
  findTokenRule(tokenType, rules = null) {
    const normalized = this.normalizeTokenType(tokenType);
    const activeRules = rules ? rules.filter(r => r.category === 'ai_token') : this.getCachedRules('ai_token');

    const rule = activeRules.find(r => {
      const key = this.normalizeTokenType(r.rule_key);
      return key === normalized;
    });

    if (!rule) {
      throw new Error(`Unknown token type: ${tokenType}. Ensure pricing_rules contains active rule for "${normalized}".`);
    }

    return rule;
  }

  /**
   * Calculate cost for AI tokens based on type and quantity
   * @param {string} tokenType - 'input', 'cached_input', 'output', 'reasoning' (or '_tokens' variants)
   * @param {number} quantity - Number of tokens
   * @param {Object} [options] - { exact: boolean }
   * @param {Array<Object>} [rules] - Optional explicit rules array
   * @returns {number} Cost in cents
   */
  calculateTokenCost(tokenType, quantity, options = {}, rules = null) {
    if (quantity == null || isNaN(quantity)) {
      throw new Error(`Invalid token quantity: ${quantity}`);
    }
    const qty = parseInt(quantity, 10);
    if (qty <= 0) return 0;

    const rule = this.findTokenRule(tokenType, rules);
    const rate = Number(rule.rate_cents);
    const divisor = this.getUnitMultiplier(rule);
    const exactCents = (qty * rate) / divisor;

    if (options.exact) {
      return exactCents;
    }
    return Math.round(exactCents);
  }

  /**
   * Calculate cost for AI tokens in integer micro-cents (1 cent = 10,000 micro-cents)
   * @param {string} tokenType 
   * @param {number} quantity 
   * @param {Array<Object>} [rules] 
   * @returns {number}
   */
  calculateTokenCostMicroCents(tokenType, quantity, rules = null) {
    const qty = parseInt(quantity, 10) || 0;
    if (qty <= 0) return 0;
    const rule = this.findTokenRule(tokenType, rules);
    const rate = Number(rule.rate_cents);
    const divisor = this.getUnitMultiplier(rule);
    return Math.round((qty * rate * 10000) / divisor);
  }

  /**
   * Calculate total cost for AI token usage with exact sub-cent accumulation
   * @param {Object} tokenUsage - Object with token counts by type
   * @param {Object} [options] - { exact: boolean }
   * @param {Array<Object>} [rules] - Optional explicit rules array
   * @returns {number} Total cost in cents
   */
  calculateAITokenCost(tokenUsage, options = {}, rules = null) {
    if (!tokenUsage || typeof tokenUsage !== 'object') {
      return 0;
    }

    let totalExactCents = 0;

    if (tokenUsage.input_tokens || tokenUsage.input) {
      const qty = tokenUsage.input_tokens || tokenUsage.input || 0;
      totalExactCents += this.calculateTokenCost('input', qty, { exact: true }, rules);
    }

    if (tokenUsage.cached_input_tokens || tokenUsage.cached_input || tokenUsage.cached_tokens) {
      const qty = tokenUsage.cached_input_tokens || tokenUsage.cached_input || tokenUsage.cached_tokens || 0;
      totalExactCents += this.calculateTokenCost('cached_input', qty, { exact: true }, rules);
    }

    if (tokenUsage.output_tokens || tokenUsage.output) {
      const qty = tokenUsage.output_tokens || tokenUsage.output || 0;
      totalExactCents += this.calculateTokenCost('output', qty, { exact: true }, rules);
    }

    if (tokenUsage.reasoning_tokens || tokenUsage.reasoning) {
      const qty = tokenUsage.reasoning_tokens || tokenUsage.reasoning || 0;
      totalExactCents += this.calculateTokenCost('reasoning', qty, { exact: true }, rules);
    }

    if (options.exact) {
      return totalExactCents;
    }
    return Math.round(totalExactCents);
  }

  /**
   * Calculate total cost for AI token usage in integer micro-cents
   * @param {Object} tokenUsage 
   * @param {Array<Object>} [rules] 
   * @returns {number}
   */
  calculateAITokenCostMicroCents(tokenUsage, rules = null) {
    if (!tokenUsage || typeof tokenUsage !== 'object') {
      return 0;
    }

    let totalMicroCents = 0;

    if (tokenUsage.input_tokens || tokenUsage.input) {
      const qty = tokenUsage.input_tokens || tokenUsage.input || 0;
      totalMicroCents += this.calculateTokenCostMicroCents('input', qty, rules);
    }

    if (tokenUsage.cached_input_tokens || tokenUsage.cached_input || tokenUsage.cached_tokens) {
      const qty = tokenUsage.cached_input_tokens || tokenUsage.cached_input || tokenUsage.cached_tokens || 0;
      totalMicroCents += this.calculateTokenCostMicroCents('cached_input', qty, rules);
    }

    if (tokenUsage.output_tokens || tokenUsage.output) {
      const qty = tokenUsage.output_tokens || tokenUsage.output || 0;
      totalMicroCents += this.calculateTokenCostMicroCents('output', qty, rules);
    }

    if (tokenUsage.reasoning_tokens || tokenUsage.reasoning) {
      const qty = tokenUsage.reasoning_tokens || tokenUsage.reasoning || 0;
      totalMicroCents += this.calculateTokenCostMicroCents('reasoning', qty, rules);
    }

    return totalMicroCents;
  }
}

const pricingService = new PricingService();
pricingService.PricingService = PricingService;
module.exports = pricingService;
