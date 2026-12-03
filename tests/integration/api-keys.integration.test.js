const request = require('supertest');
const app = require('../../src/app');
const { pool, resetDatabase } = require('../helpers/db');
const { createTestUser, createTestTenant, addTenantMembership } = require('../helpers/fixtures');
const { createAccessToken } = require('../helpers/auth');

describe('Integration Tests: API Key Lifecycle and Authentication', () => {
  let tenant;
  let ownerUser;
  let authToken;

  beforeEach(async () => {
    await resetDatabase();
    tenant = await createTestTenant({ name: 'Key Management Corp' });
    ownerUser = await createTestUser({ email: 'owner@keycorp.com' });
    await addTenantMembership({
      tenantId: tenant.id,
      userId: ownerUser.id,
      role: 'Tenant Owner'
    });

    authToken = createAccessToken({
      sub: ownerUser.auth0_sub,
      email: ownerUser.email
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  test('1. Key creation generates unique secret returned ONLY during creation', async () => {
    const res = await request(app)
      .post(`/api/tenants/${tenant.id}/api-keys`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ name: 'Production Backend Key' });

    expect(res.status).toBe(201);
    const keyData = res.body.data || res.body.key;
    expect(keyData).toBeDefined();
    const secret = keyData.api_key || keyData.secret;
    expect(secret).toBeDefined();
    expect(secret).toMatch(/^sk_live_[a-f0-9]{48}$/);
    expect(keyData.prefix).toBe(secret.substring(0, 12));
    expect(keyData.key_hash).toBeUndefined();
  });

  test('2. Listing keys never returns key_hash or plaintext secrets', async () => {
    await request(app)
      .post(`/api/tenants/${tenant.id}/api-keys`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ name: 'Secret Test Key' });

    const listRes = await request(app)
      .get(`/api/tenants/${tenant.id}/api-keys`)
      .set('Authorization', `Bearer ${authToken}`);

    expect(listRes.status).toBe(200);
    const keys = listRes.body.data || listRes.body.keys;
    expect(keys.length).toBeGreaterThan(0);

    for (const key of keys) {
      expect(key.key_hash).toBeUndefined();
      expect(key.api_key).toBeUndefined();
      expect(key.secret).toBeUndefined();
      expect(key.prefix).toBeDefined();
      expect(key.status).toBe('active');
    }
  });

  test('3. Key authenticates usage requests successfully', async () => {
    const createRes = await request(app)
      .post(`/api/tenants/${tenant.id}/api-keys`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ name: 'Usable Key' });

    const keyData = createRes.body.data || createRes.body.key;
    const secret = keyData.api_key || keyData.secret;

    const usageRes = await request(app)
      .post('/api/usage')
      .set('X-API-Key', secret)
      .send({
        usage_type: 'api_call',
        quantity: 1,
        idempotency_key: `key-test-${Date.now()}`
      });

    expect(usageRes.status).toBe(201);
    const data = usageRes.body.data || usageRes.body;
    expect(data.id || data.event_id).toBeDefined();
    expect(data.tenant_id).toBe(tenant.id);
  });

  test('4. Rotating a key revokes the old key and creates a new usable key', async () => {
    const createRes = await request(app)
      .post(`/api/tenants/${tenant.id}/api-keys`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ name: 'Pre-rotation Key' });

    const keyData = createRes.body.data || createRes.body.key;
    const oldSecret = keyData.api_key || keyData.secret;
    const keyId = keyData.id;

    // Rotate the key
    const rotateRes = await request(app)
      .post(`/api/tenants/${tenant.id}/api-keys/${keyId}/rotate`)
      .set('Authorization', `Bearer ${authToken}`);

    expect(rotateRes.status).toBe(200);
    const rotatedData = rotateRes.body.data || rotateRes.body.key;
    const newSecret = rotatedData.new_key ? rotatedData.new_key.api_key : (rotatedData.api_key || rotatedData.secret);
    expect(newSecret).toBeDefined();
    expect(newSecret).not.toBe(oldSecret);

    // Old key now fails authentication
    const oldUsageRes = await request(app)
      .post('/api/usage')
      .set('X-API-Key', oldSecret)
      .send({
        usage_type: 'api_call',
        quantity: 1,
        idempotency_key: `old-key-call-${Date.now()}`
      });
    expect(oldUsageRes.status).toBe(401);

    // New key succeeds
    const newUsageRes = await request(app)
      .post('/api/usage')
      .set('X-API-Key', newSecret)
      .send({
        usage_type: 'api_call',
        quantity: 1,
        idempotency_key: `new-key-call-${Date.now()}`
      });
    expect(newUsageRes.status).toBe(201);
  });

  test('5. Revoked key fails authentication', async () => {
    const createRes = await request(app)
      .post(`/api/tenants/${tenant.id}/api-keys`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ name: 'Key To Revoke' });

    const keyData = createRes.body.data || createRes.body.key;
    const secret = keyData.api_key || keyData.secret;
    const keyId = keyData.id;

    // Revoke key
    const revokeRes = await request(app)
      .post(`/api/tenants/${tenant.id}/api-keys/${keyId}/revoke`)
      .set('Authorization', `Bearer ${authToken}`);

    expect(revokeRes.status).toBe(200);

    const usageRes = await request(app)
      .post('/api/usage')
      .set('X-API-Key', secret)
      .send({
        usage_type: 'api_call',
        quantity: 1,
        idempotency_key: `revoked-call-${Date.now()}`
      });

    expect(usageRes.status).toBe(401);
  });

  test('6. Unknown API key fails authentication with 401', async () => {
    const fakeKey = 'sk_live_' + 'f'.repeat(48);
    const res = await request(app)
      .post('/api/usage')
      .set('X-API-Key', fakeKey)
      .send({
        usage_type: 'api_call',
        quantity: 1,
        idempotency_key: `fake-key-call-${Date.now()}`
      });

    expect(res.status).toBe(401);
  });

  test('7. Inactive tenant API key is rejected with 403', async () => {
    // Create key for tenant
    const createRes = await request(app)
      .post(`/api/tenants/${tenant.id}/api-keys`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ name: 'Suspended Tenant Key' });

    const keyData = createRes.body.data || createRes.body.key;
    const secret = keyData.api_key || keyData.secret;

    // Suspend tenant in DB
    await pool.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [tenant.id]);

    const res = await request(app)
      .post('/api/usage')
      .set('X-API-Key', secret)
      .send({
        usage_type: 'api_call',
        quantity: 1,
        idempotency_key: `suspended-call-${Date.now()}`
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Forbidden');
  });
});
