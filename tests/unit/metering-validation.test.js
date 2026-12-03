const meterService = require('../../src/services/meterService');

describe('Unit Tests: Metering Input Validation', () => {
  const validTenantId = '11111111-2222-3333-4444-555555555555';
  const validKey = 'req_test_valid_001';

  test('1. Valid API call passes validation', () => {
    expect(() => {
      meterService.validateUsageInput(validTenantId, 'api_call', 10, validKey, {});
    }).not.toThrow();
  });

  test('2. Valid AI tokens with breakdown passes validation', () => {
    expect(() => {
      meterService.validateUsageInput(validTenantId, 'ai_tokens', 1500, validKey, {
        input_tokens: 1000,
        output_tokens: 500
      });
    }).not.toThrow();
  });

  test('3. Rejects missing or non-string tenantId', () => {
    expect(() => {
      meterService.validateUsageInput(null, 'api_call', 1, validKey);
    }).toThrow('Invalid or missing tenant_id');

    expect(() => {
      meterService.validateUsageInput(12345, 'api_call', 1, validKey);
    }).toThrow('Invalid or missing tenant_id');
  });

  test('4. Rejects invalid usage type', () => {
    expect(() => {
      meterService.validateUsageInput(validTenantId, 'database_storage', 1, validKey);
    }).toThrow('Invalid usage_type');
  });

  test('5. Rejects non-positive or float quantities', () => {
    expect(() => {
      meterService.validateUsageInput(validTenantId, 'api_call', 0, validKey);
    }).toThrow('Quantity must be a positive integer');

    expect(() => {
      meterService.validateUsageInput(validTenantId, 'api_call', -10, validKey);
    }).toThrow('Quantity must be a positive integer');

    expect(() => {
      meterService.validateUsageInput(validTenantId, 'api_call', 1.5, validKey);
    }).toThrow('Quantity must be a positive integer');

    expect(() => {
      meterService.validateUsageInput(validTenantId, 'api_call', '10', validKey);
    }).toThrow('Quantity must be a positive integer');
  });

  test('6. Rejects invalid or empty idempotency keys', () => {
    expect(() => {
      meterService.validateUsageInput(validTenantId, 'api_call', 1, '');
    }).toThrow('Missing or invalid idempotency_key');

    expect(() => {
      meterService.validateUsageInput(validTenantId, 'api_call', 1, 'invalid space in key');
    }).toThrow('only alphanumeric characters');

    const tooLong = 'a'.repeat(256);
    expect(() => {
      meterService.validateUsageInput(validTenantId, 'api_call', 1, tooLong);
    }).toThrow('exceeds maximum length of 255');
  });

  test('7. Rejects non-object metadata', () => {
    expect(() => {
      meterService.validateUsageInput(validTenantId, 'api_call', 1, validKey, 'string_meta');
    }).toThrow('Invalid metadata: must be a JSON object');

    expect(() => {
      meterService.validateUsageInput(validTenantId, 'api_call', 1, validKey, [1, 2, 3]);
    }).toThrow('Invalid metadata: must be a JSON object');
  });

  test('8. Rejects invalid token breakdown numbers in metadata', () => {
    expect(() => {
      meterService.validateUsageInput(validTenantId, 'ai_tokens', 100, validKey, {
        input_tokens: -50
      });
    }).toThrow('non-negative integer');

    expect(() => {
      meterService.validateUsageInput(validTenantId, 'ai_tokens', 100, validKey, {
        output_tokens: 'fifty'
      });
    }).toThrow('non-negative integer');
  });
});
