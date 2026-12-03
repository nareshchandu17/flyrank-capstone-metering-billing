const express = require('express');
const request = require('supertest');
const { createRateLimiters } = require('../../src/middleware/rateLimiter');

describe('Integration Tests: Redis Rate Limiter Distributed Counters & Reliability', () => {
  const redisUrl = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6380/0';
  let limiterInstanceA;
  let limiterInstanceB;
  let appA;
  let appB;

  beforeAll(async () => {
    // Instance A
    limiterInstanceA = createRateLimiters({
      redisUrl,
      apiMax: 5,
      windowMs: 60000,
      failurePolicy: 'fail-closed',
      enforceConnectionCheck: true
    });

    // Instance B (separate limiter representing a separate Node.js server in a cluster)
    limiterInstanceB = createRateLimiters({
      redisUrl,
      apiMax: 5,
      windowMs: 60000,
      failurePolicy: 'fail-closed',
      enforceConnectionCheck: true
    });

    await limiterInstanceA.waitForReady(10000);
    await limiterInstanceB.waitForReady(10000);

    appA = express();
    appA.set('trust proxy', 1);
    appA.use('/cluster-test', limiterInstanceA.apiLimiter, (req, res) => {
      res.status(200).json({ node: 'A', allowed: true });
    });

    appB = express();
    appB.set('trust proxy', 1);
    appB.use('/cluster-test', limiterInstanceB.apiLimiter, (req, res) => {
      res.status(200).json({ node: 'B', allowed: true });
    });
  });

  afterAll(async () => {
    if (limiterInstanceA && limiterInstanceA.close) await limiterInstanceA.close();
    if (limiterInstanceB && limiterInstanceB.close) await limiterInstanceB.close();
  });

  test('1. Two independent limiter instances sharing Redis share rate-limit counter across nodes', async () => {
    const clientIp = `192.168.10.${Math.floor(Math.random() * 200) + 1}`;

    // 3 requests to Node A
    for (let i = 0; i < 3; i++) {
      const res = await request(appA)
        .get('/cluster-test')
        .set('X-Forwarded-For', clientIp);
      expect(res.status).toBe(200);
    }

    // 2 requests to Node B (total hits = 5, hitting maximum 5 limit)
    for (let i = 0; i < 2; i++) {
      const res = await request(appB)
        .get('/cluster-test')
        .set('X-Forwarded-For', clientIp);
      expect(res.status).toBe(200);
    }

    // 6th request to Node A must be throttled (429) because Node B consumed the distributed counter!
    const resA = await request(appA)
      .get('/cluster-test')
      .set('X-Forwarded-For', clientIp);
    expect(resA.status).toBe(429);

    // 7th request to Node B must also be throttled (429)
    const resB = await request(appB)
      .get('/cluster-test')
      .set('X-Forwarded-For', clientIp);
    expect(resB.status).toBe(429);
  });

  test('2. Failure policy enforcement: fail-closed returns 503 when disconnected', async () => {
    const closedLimiter = createRateLimiters({
      redisClient: {
        status: 'close',
        on: () => {},
        removeListener: () => {},
        call: () => Promise.reject(new Error('Connection lost')),
        disconnect: () => {}
      },
      failurePolicy: 'fail-closed',
      enforceConnectionCheck: true
    });
    closedLimiter.setRedisConnected(false, 'Redis connection closed');

    const testApp = express();
    testApp.use('/test', closedLimiter.apiLimiter, (req, res) => {
      res.status(200).json({ ok: true });
    });

    const res = await request(testApp).get('/test');
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('Service Unavailable');
  });

  test('3. Failure policy enforcement: fail-open allows traffic through when disconnected', async () => {
    const openLimiter = createRateLimiters({
      redisClient: {
        status: 'close',
        on: () => {},
        removeListener: () => {},
        call: () => Promise.reject(new Error('Connection lost')),
        disconnect: () => {}
      },
      failurePolicy: 'fail-open',
      enforceConnectionCheck: true
    });
    openLimiter.setRedisConnected(false, 'Redis connection closed');

    const testApp = express();
    testApp.use('/test', openLimiter.apiLimiter, (req, res) => {
      res.status(200).json({ ok: true });
    });

    const res = await request(testApp).get('/test');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  test('4. Real Redis checkHealth reports healthy true', async () => {
    const isHealthy = await limiterInstanceA.checkHealth();
    expect(isHealthy).toBe(true);
  });
});
