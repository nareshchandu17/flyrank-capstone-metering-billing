const request = require('supertest');
const app = require('../../src/app');
const { pool, resetDatabase } = require('../helpers/db');
const { createTestUser, createTestTenant, addTenantMembership } = require('../helpers/fixtures');
const { createAccessToken } = require('../helpers/auth');
const jwt = require('jsonwebtoken');

describe('Integration Tests: Auth0 Authentication, RBAC, and Tenant Isolation', () => {
  let tenantA;
  let tenantB;
  let devUser;
  let devToken;

  beforeEach(async () => {
    await resetDatabase();

    tenantA = await createTestTenant({ name: 'Tenant A' });
    tenantB = await createTestTenant({ name: 'Tenant B' });

    devUser = await createTestUser({ email: 'dev@tenanta.com' });
    await addTenantMembership({
      tenantId: tenantA.id,
      userId: devUser.id,
      role: 'Developer'
    });

    devToken = createAccessToken({
      sub: devUser.auth0_sub,
      email: devUser.email
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  test('1. Missing JWT returns 401 Unauthorized', async () => {
    const res = await request(app).get(`/api/tenants/${tenantA.id}/usage`);
    expect(res.status).toBe(401);
  });

  test('2. Expired JWT returns 401 Unauthorized', async () => {
    const expiredToken = createAccessToken({
      sub: devUser.auth0_sub,
      email: devUser.email,
      expiresIn: '-10s' // Expired in the past
    });

    const res = await request(app)
      .get(`/api/tenants/${tenantA.id}/usage`)
      .set('Authorization', `Bearer ${expiredToken}`);

    expect(res.status).toBe(401);
  });

  test('3. Invalid JWT signature returns 401 Unauthorized', async () => {
    // Generate token with an unaccepted secret
    const badToken = jwt.sign(
      { sub: devUser.auth0_sub, email: devUser.email },
      'wrong-secret-key-that-fails-rsa',
      { algorithm: 'HS256' }
    );

    const res = await request(app)
      .get(`/api/tenants/${tenantA.id}/usage`)
      .set('Authorization', `Bearer ${badToken}`);

    expect(res.status).toBe(401);
  });

  test('4. Valid JWT with correct Developer membership allows access to permitted endpoints', async () => {
    const res = await request(app)
      .get(`/api/tenants/${tenantA.id}/usage`)
      .set('Authorization', `Bearer ${devToken}`);

    expect(res.status).toBe(200);
  });

  test('5. Developer role attempting billing administration returns 403 Forbidden', async () => {
    // Developers have USAGE_VIEW and API_KEYS_MANAGE, but NOT BILLING_VIEW / BILLING_MANAGE
    const res = await request(app)
      .get(`/api/tenants/${tenantA.id}/subscription`)
      .set('Authorization', `Bearer ${devToken}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Forbidden');
  });

  test('6. Tenant Isolation: User in Tenant A attempting to access Tenant B returns 403 Forbidden', async () => {
    const res = await request(app)
      .get(`/api/tenants/${tenantB.id}/usage`)
      .set('Authorization', `Bearer ${devToken}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Forbidden');
  });
});
