const crypto = require('node:crypto');

process.env.NODE_ENV = 'test';

process.env.DATABASE_URL =
  process.env.DATABASE_URL ||
  'postgresql://postgres:password@localhost:5433/usage_metering_test';

process.env.TEST_REDIS_URL =
  process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6380/0';

process.env.AUTH0_ISSUER_BASE_URL =
  process.env.AUTH0_ISSUER_BASE_URL || 'https://flyrank-test.auth0.com/';

process.env.AUTH0_AUDIENCE =
  process.env.AUTH0_AUDIENCE || 'https://api.flyrank.test';

process.env.RATE_LIMIT_FAILURE_POLICY =
  process.env.RATE_LIMIT_FAILURE_POLICY || 'fail-open';

// Set REDIS_URL to empty string so dotenv.config() will not inject external cloud Redis into tests
process.env.REDIS_URL = '';

// Ensure Stripe test-mode defaults exist in CI environments without a .env file
process.env.STRIPE_SECRET_KEY =
  process.env.STRIPE_SECRET_KEY || 'sk_test_ci_placeholder_key_for_hmac_tests';
process.env.STRIPE_WEBHOOK_SECRET =
  process.env.STRIPE_WEBHOOK_SECRET || 'whsec_test_ci_secret';

// Generate isolated RSA keys for JWT verification tests.
// This test-only public key is accepted by auth.js only in NODE_ENV=test.
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048
});

process.env.AUTH0_TEST_PUBLIC_KEY = publicKey.export({
  type: 'spki',
  format: 'pem'
});

global.__AUTH0_TEST_PRIVATE_KEY = privateKey.export({
  type: 'pkcs8',
  format: 'pem'
});

jest.setTimeout(30000);

afterAll(async () => {
  try {
    const { closeRateLimiter } = require('../src/middleware/rateLimiter');
    await closeRateLimiter();
  } catch (_) {}
});
