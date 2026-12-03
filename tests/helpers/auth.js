const jwt = require('jsonwebtoken');

function createAccessToken({
  sub = 'auth0|test-user',
  expiresIn = '5m',
  email = 'developer@example.test'
} = {}) {
  return jwt.sign(
    { sub, email },
    global.__AUTH0_TEST_PRIVATE_KEY,
    {
      algorithm: 'RS256',
      audience: process.env.AUTH0_AUDIENCE,
      issuer: process.env.AUTH0_ISSUER_BASE_URL,
      expiresIn
    }
  );
}

module.exports = { createAccessToken };
