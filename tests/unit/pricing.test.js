const {
  pricingService,
  calculateAPICallCost,
  calculateTokenCost,
  calculateTokenCostMicroCents,
  calculateAITokenCost,
  calculateAITokenCostMicroCents
} = require('../../src/config/pricing');

describe('Unit Tests: Pricing Calculations and Tier Boundaries', () => {
  // Authoritative explicit pricing rules matching schema and billing engine specs
  const mockRules = [
    {
      category: 'api_call',
      rule_key: 'tier_1',
      tier_name: 'Tier 1',
      rate_cents: 500.0, // 500 cents per 1,000 units = 0.5 cents / call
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
      tier_name: 'Tier 2',
      rate_cents: 300.0, // 300 cents per 1,000 units = 0.3 cents / call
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
      tier_name: 'Tier 3',
      rate_cents: 150.0, // 150 cents per 1,000 units = 0.15 cents / call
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
      tier_name: 'Input',
      rate_cents: 15.0, // 15 cents per 1M tokens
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
      tier_name: 'Cached Input',
      rate_cents: 7.5, // 7.5 cents per 1M tokens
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
      tier_name: 'Output',
      rate_cents: 60.0, // 60 cents per 1M tokens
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
      tier_name: 'Reasoning',
      rate_cents: 60.0, // 60 cents per 1M tokens
      billing_unit: 'per_1m_tokens',
      unit_multiplier: 1000000.0,
      currency: 'USD',
      tier_min_units: 0,
      tier_max_units: null,
      is_active: true
    }
  ];

  beforeAll(() => {
    pricingService.setInMemoryConfig(mockRules);
  });

  describe('API Call Tier Boundaries', () => {
    test('1. Zero API calls costs 0 cents', () => {
      expect(calculateAPICallCost(0, mockRules)).toBe(0);
    });

    test('2. One API call costs rounded integer cents', () => {
      // 1 * 500 / 1000 = 0.5 cents -> rounds to 1 cent
      expect(calculateAPICallCost(1, mockRules)).toBe(1);
    });

    test('3. First tier final unit (10,000 calls)', () => {
      // 10,000 * 500 / 1000 = 5,000 cents ($50.00)
      expect(calculateAPICallCost(10000, mockRules)).toBe(5000);
    });

    test('4. First unit in tier two (10,001 calls)', () => {
      // Tier 1 (10,000): 5,000 cents
      // Tier 2 (1 call): 1 * 300 / 1000 = 0.3 cents
      // Total = 5000.3 -> rounds to 5000 cents
      expect(calculateAPICallCost(10001, mockRules)).toBe(5000);
    });

    test('5. Second tier final unit (100,000 calls)', () => {
      // Tier 1 (10,000): 5,000 cents
      // Tier 2 (90,000): 90,000 * 300 / 1000 = 27,000 cents
      // Total = 32,000 cents ($320.00)
      expect(calculateAPICallCost(100000, mockRules)).toBe(32000);
    });

    test('6. First unit in tier three (100,001 calls)', () => {
      // Tier 1 + 2: 32,000 cents
      // Tier 3 (1 call): 1 * 150 / 1000 = 0.15 cents
      // Total = 32000.15 -> rounds to 32000 cents
      expect(calculateAPICallCost(100001, mockRules)).toBe(32000);
    });

    test('7. Multiple units in tier three (110,000 calls)', () => {
      // Tier 1 + 2: 32,000 cents
      // Tier 3 (10,000 calls): 10,000 * 150 / 1000 = 1,500 cents
      // Total = 33,500 cents
      expect(calculateAPICallCost(110000, mockRules)).toBe(33500);
    });

    test('7b. Half-open tier boundaries: 9,999, 10,000, 10,001, 10,002, 49,999, 50,000, 50,001', () => {
      // Configure half-open tiers: [0, 10000) @ $5/1K, [10000, 50000) @ $3/1K, [50000, null) @ $1.50/1K
      const boundaryRules = [
        { category: 'api_call', rule_key: 'tier_1', rate_cents: 500.0, unit_multiplier: 1000.0, tier_min_units: 0, tier_max_units: 10000, is_active: true },
        { category: 'api_call', rule_key: 'tier_2', rate_cents: 300.0, unit_multiplier: 1000.0, tier_min_units: 10000, tier_max_units: 50000, is_active: true },
        { category: 'api_call', rule_key: 'tier_3', rate_cents: 150.0, unit_multiplier: 1000.0, tier_min_units: 50000, tier_max_units: null, is_active: true },
        ...mockRules.filter(r => r.category === 'ai_token')
      ];

      // 9,999 -> all in tier 1: 9999 * 0.5 = 4999.5 -> 5000 cents
      expect(calculateAPICallCost(9999, boundaryRules)).toBe(5000);
      // 10,000 -> all in tier 1: 10000 * 0.5 = 5000 cents
      expect(calculateAPICallCost(10000, boundaryRules)).toBe(5000);
      // 10,001 -> 5000 + 0.3 = 5000.3 -> 5000 cents (5,000,3000 micro-cents)
      expect(calculateAPICallCost(10001, boundaryRules)).toBe(5000);
      // 10,002 -> 5000 + 0.6 = 5000.6 -> 5001 cents
      expect(calculateAPICallCost(10002, boundaryRules)).toBe(5001);
      // 49,999 -> 5000 + 39999 * 0.3 (11999.7) = 16999.7 -> 17000 cents
      expect(calculateAPICallCost(49999, boundaryRules)).toBe(17000);
      // 50,000 -> 5000 + 40000 * 0.3 (12000) = 17000 cents
      expect(calculateAPICallCost(50000, boundaryRules)).toBe(17000);
      // 50,001 -> 17000 + 1 * 0.15 = 17000.15 -> 17000 cents; 50,004 -> 17000 + 0.6 = 17001 cents
      expect(calculateAPICallCost(50001, boundaryRules)).toBe(17000);
      expect(calculateAPICallCost(50004, boundaryRules)).toBe(17001);
    });
  });

  describe('AI Token Rates and Micro-Cent Precision', () => {
    test('8. Input token cost per million tokens', () => {
      // 1,000,000 input tokens at 15 cents / 1M = 15 cents
      const microCents = calculateTokenCostMicroCents('input', 1000000, mockRules);
      expect(microCents).toBe(150000); // 15 cents * 10,000 microcents/cent
      expect(calculateTokenCost('input', 1000000, {}, mockRules)).toBe(15);
    });

    test('9. Cached input token cost per million tokens', () => {
      // 1,000,000 cached input tokens at 7.5 cents / 1M = 7.5 cents = 75,000 microcents
      const microCents = calculateTokenCostMicroCents('cached_input', 1000000, mockRules);
      expect(microCents).toBe(75000);
    });

    test('10. Output token cost per million tokens', () => {
      // 1,000,000 output tokens at 60 cents / 1M = 60 cents
      const microCents = calculateTokenCostMicroCents('output', 1000000, mockRules);
      expect(microCents).toBe(600000);
      expect(calculateTokenCost('output', 1000000, {}, mockRules)).toBe(60);
    });

    test('11. Reasoning token cost per million tokens', () => {
      // 1,000,000 reasoning tokens at 60 cents / 1M = 60 cents
      const microCents = calculateTokenCostMicroCents('reasoning', 1000000, mockRules);
      expect(microCents).toBe(600000);
      expect(calculateTokenCost('reasoning', 1000000, {}, mockRules)).toBe(60);
    });

    test('12. Sub-cent calculation accumulates without precision loss', () => {
      // 100 input tokens: 100 * 15 / 1,000,000 = 0.0015 cents = 15 micro-cents
      const microCents = calculateTokenCostMicroCents('input', 100, mockRules);
      expect(microCents).toBe(15);
    });

    test('13. Combined token breakdown calculation', () => {
      const breakdown = {
        input_tokens: 1000000,      // 15 cents
        cached_input_tokens: 2000000,// 15 cents (2 * 7.5)
        output_tokens: 500000,      // 30 cents (0.5 * 60)
        reasoning_tokens: 250000    // 15 cents (0.25 * 60)
      };
      // Total expected = 15 + 15 + 30 + 15 = 75 cents
      const totalCostCents = calculateAITokenCost(breakdown, {}, mockRules);
      expect(totalCostCents).toBe(75);

      const totalMicroCents = calculateAITokenCostMicroCents(breakdown, mockRules);
      expect(totalMicroCents).toBe(750000);
    });
  });

  describe('Validation & Edge Cases', () => {
    test('14. Negative API call quantity returns 0 cost', () => {
      expect(calculateAPICallCost(-5, mockRules)).toBe(0);
    });

    test('15. Non-numeric API call quantity throws descriptive error', () => {
      expect(() => calculateAPICallCost('invalid', mockRules)).toThrow('Invalid API call quantity');
    });

    test('16. Unknown token type throws error', () => {
      expect(() => calculateTokenCost('quantum_tokens', 1000, {}, mockRules)).toThrow();
    });

    test('17. Overlapping, gapped, inverted, and bounded-final tiers fail validation', () => {
      const aiOnly = mockRules.filter(r => r.category === 'ai_token');

      // Overlapping tiers
      expect(() => pricingService.validatePricingRules([
        { category: 'api_call', rule_key: 'tier_1', rate_cents: 500, unit_multiplier: 1000, tier_min_units: 0, tier_max_units: 10000, is_active: true },
        { category: 'api_call', rule_key: 'tier_2', rate_cents: 300, unit_multiplier: 1000, tier_min_units: 9999, tier_max_units: null, is_active: true },
        ...aiOnly
      ])).toThrow(/overlap/i);

      // Gapped tiers
      expect(() => pricingService.validatePricingRules([
        { category: 'api_call', rule_key: 'tier_1', rate_cents: 500, unit_multiplier: 1000, tier_min_units: 0, tier_max_units: 10000, is_active: true },
        { category: 'api_call', rule_key: 'tier_2', rate_cents: 300, unit_multiplier: 1000, tier_min_units: 10001, tier_max_units: null, is_active: true },
        ...aiOnly
      ])).toThrow(/gap/i);

      // Bounded final tier
      expect(() => pricingService.validatePricingRules([
        { category: 'api_call', rule_key: 'tier_1', rate_cents: 500, unit_multiplier: 1000, tier_min_units: 0, tier_max_units: 10000, is_active: true },
        ...aiOnly
      ])).toThrow(/unbounded/i);

      // Inverted bounds (max <= min)
      expect(() => pricingService.validatePricingRules([
        { category: 'api_call', rule_key: 'tier_1', rate_cents: 500, unit_multiplier: 1000, tier_min_units: 0, tier_max_units: 0, is_active: true },
        { category: 'api_call', rule_key: 'tier_2', rate_cents: 300, unit_multiplier: 1000, tier_min_units: 0, tier_max_units: null, is_active: true },
        ...aiOnly
      ])).toThrow(/tier_max_units/i);
    });
  });
});
