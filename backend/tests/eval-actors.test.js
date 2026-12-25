/**
 * Phase 2 — Task 1: POST /api/eval/actors Tests
 * Covers feature flag gating, exact response schema, JWT validity,
 * capacity & coordinate placement, validation, real DB rollback, and orphan checks.
 */
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';

const app = require('../src/app');
const db = require('../src/config/db');
const config = require('../src/config/env');
const { runMigrations } = require('../src/utils/migrate');
const { haversineDistanceKm } = require('../src/utils/geo');
const evalService = require('../src/services/eval.service');
const { createEvalRouter } = require('../src/routes/eval.routes');
const { errorHandler } = require('../src/middleware/errorHandler');

let dbAvailable = false;
const originalFlag = process.env.ENABLE_EVAL_ACTORS;
const createdRiderIds = [];
const createdRestaurantIds = [];

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

beforeAll(async () => {
  const health = await db.healthCheck();
  if (health.status !== 'ok') {
    console.warn(`PostgreSQL unavailable (${health.message}) — skipping eval actors DB tests.`);
    return;
  }
  dbAvailable = true;
  await runMigrations();
});

afterEach(() => {
  if (originalFlag === undefined) {
    delete process.env.ENABLE_EVAL_ACTORS;
  } else {
    process.env.ENABLE_EVAL_ACTORS = originalFlag;
  }
});

afterAll(async () => {
  // Non-destructively deactivate synthetic eval restaurants & riders (no rows deleted)
  if (dbAvailable && createdRestaurantIds.length > 0) {
    await db
      .query('UPDATE restaurants SET is_open = FALSE WHERE id = ANY($1::uuid[])', [
        createdRestaurantIds,
      ])
      .catch(() => {});
  }
  if (dbAvailable && createdRiderIds.length > 0) {
    await db
      .query('UPDATE riders SET is_available = FALSE WHERE id = ANY($1::uuid[])', [
        createdRiderIds,
      ])
      .catch(() => {});
  }
  await db.closePool();
});

const itDb = (name, fn) =>
  test(name, async () => {
    if (!dbAvailable) return;
    await fn();
  });

describe('POST /api/eval/actors', () => {
  test('rejects requests with 404 when ENABLE_EVAL_ACTORS is unset or false', async () => {
    delete process.env.ENABLE_EVAL_ACTORS;
    const beforeUsers = dbAvailable
      ? (await db.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt
      : 0;

    const unsetRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9784, lng: 77.6408 },
        rider_capacity: 2,
      });
    expect(unsetRes.status).toBe(404);
    expect(unsetRes.body.error.code).toBe('EVAL_DISABLED');

    process.env.ENABLE_EVAL_ACTORS = 'false';
    const falseRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9784, lng: 77.6408 },
        rider_capacity: 2,
      });
    expect(falseRes.status).toBe(404);

    if (dbAvailable) {
      const afterUsers = (await db.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt;
      expect(afterUsers).toBe(beforeUsers);
    }
  });

  test('validates invalid counts, coordinates, and rider_capacity when enabled', async () => {
    process.env.ENABLE_EVAL_ACTORS = 'true';
    const validNear = { lat: 12.9784, lng: 77.6408 };

    const badPayloads = [
      { riders: -1, near: validNear },
      { riders: 51, near: validNear },
      { riders: 0, restaurants: 0, customers: 0, near: validNear },
      { riders: 1 }, // missing near
      { riders: 1, near: { lat: 95, lng: 77.6 } },
      { riders: 1, near: { lat: 12.9, lng: -181 } },
      { riders: 1, near: validNear, rider_capacity: 0 },
      { riders: 1, near: validNear, rider_capacity: 6 },
      { riders: 1.5, near: validNear },
    ];

    for (const payload of badPayloads) {
      const res = await request(app).post('/api/eval/actors').send(payload);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  itDb('creates exact DB-backed actors, valid JWTs, nearby coords, capacity, and zero orphans', async () => {
    process.env.ENABLE_EVAL_ACTORS = 'true';
    const near = { lat: 12.9784, lng: 77.6408 };

    const res = await request(app).post('/api/eval/actors').send({
      riders: 3,
      restaurants: 2,
      customers: 2,
      near,
      rider_capacity: 4,
    });

    expect(res.status).toBe(201);

    // Exact top-level keys only (no { success, data } envelope)
    expect(Object.keys(res.body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(res.body.riders).toHaveLength(3);
    expect(res.body.restaurants).toHaveLength(2);
    expect(res.body.customers).toHaveLength(2);

    // Verify exact item schemas, UUIDs, JWTs, capacities, coordinates & live API access
    for (const rider of res.body.riders) {
      expect(Object.keys(rider).sort()).toEqual(['capacity', 'id', 'token']);
      expect(rider.id).toMatch(UUID_REGEX);
      expect(rider.capacity).toBe(4);
      expect(typeof rider.token).toBe('string');
      createdRiderIds.push(rider.id);

      const decoded = jwt.verify(rider.token, config.jwt.secret);
      expect(decoded.role).toBe('rider');

      const meRes = await request(app)
        .get('/api/riders/me')
        .set('Authorization', `Bearer ${rider.token}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.data.id).toBe(rider.id);
      expect(meRes.body.data.max_active_orders).toBe(4);
      expect(meRes.body.data.is_online).toBe(true);
      expect(meRes.body.data.is_available).toBe(true);
      expect(meRes.body.data.effective_online).toBe(true);

      const distKm = haversineDistanceKm(
        near.lat,
        near.lng,
        Number(meRes.body.data.current_latitude),
        Number(meRes.body.data.current_longitude)
      );
      expect(distKm).toBeLessThan(1.0);
    }

    for (const restaurant of res.body.restaurants) {
      expect(Object.keys(restaurant).sort()).toEqual(['id', 'token']);
      expect(restaurant.id).toMatch(UUID_REGEX);
      createdRestaurantIds.push(restaurant.id);

      const decoded = jwt.verify(restaurant.token, config.jwt.secret);
      expect(decoded.role).toBe('restaurant');

      const profRes = await request(app)
        .get('/api/restaurants/me/profile')
        .set('Authorization', `Bearer ${restaurant.token}`);
      expect(profRes.status).toBe(200);
      expect(profRes.body.data.id).toBe(restaurant.id);
      expect(profRes.body.data.is_open).toBe(true);
      expect(profRes.body.data.menuItems.length).toBeGreaterThanOrEqual(1);
    }

    for (const customer of res.body.customers) {
      expect(Object.keys(customer).sort()).toEqual(['id', 'token']);
      expect(customer.id).toMatch(UUID_REGEX);

      const decoded = jwt.verify(customer.token, config.jwt.secret);
      expect(decoded.role).toBe('customer');

      const profRes = await request(app)
        .get('/api/customers/me')
        .set('Authorization', `Bearer ${customer.token}`);
      expect(profRes.status).toBe(200);
      expect(profRes.body.data.customerId).toBe(customer.id);
    }

    // Verify no duplicate IDs or orphaned records in PostgreSQL
    const allRiderIds = res.body.riders.map((r) => r.id);
    expect(new Set(allRiderIds).size).toBe(3);

    const orphanCheck = await db.query(
      `SELECT COUNT(*)::int AS cnt
       FROM riders rd
       LEFT JOIN users u ON u.id = rd.user_id
       WHERE rd.id = ANY($1::uuid[]) AND (u.id IS NULL OR u.role <> 'rider')`,
      [allRiderIds]
    );
    expect(orphanCheck.rows[0].cnt).toBe(0);
  });

  itDb('rolls back the entire transaction if any DB insert fails (no partial actors)', async () => {
    const beforeUsers = (await db.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt;
    const beforeRiders = (await db.query('SELECT COUNT(*)::int AS cnt FROM riders')).rows[0].cnt;
    const beforeRests = (await db.query('SELECT COUNT(*)::int AS cnt FROM restaurants')).rows[0].cnt;

    // Wrap a real PostgreSQL client so the restaurant INSERT fails AFTER rider INSERTs succeed
    const realClient = await db.getClient();
    const origQuery = realClient.query.bind(realClient);
    let injectedFailure = false;
    realClient.query = (...args) => {
      const sql = typeof args[0] === 'string' ? args[0] : '';
      if (!injectedFailure && sql.includes('INSERT INTO restaurants')) {
        injectedFailure = true;
        return Promise.reject(new Error('Simulated DB failure mid-provisioning'));
      }
      return origQuery(...args);
    };

    const getClientSpy = jest.spyOn(db.getPool(), 'connect').mockResolvedValueOnce(realClient);

    try {
      await expect(
        evalService.createEvalActors({
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9784, lng: 77.6408 },
          rider_capacity: 2,
        })
      ).rejects.toThrow('Simulated DB failure mid-provisioning');
    } finally {
      getClientSpy.mockRestore();
      realClient.query = origQuery;
    }

    expect(injectedFailure).toBe(true);

    // Confirm ZERO partial users, riders, or restaurants were committed
    const afterUsers = (await db.query('SELECT COUNT(*)::int AS cnt FROM users')).rows[0].cnt;
    const afterRiders = (await db.query('SELECT COUNT(*)::int AS cnt FROM riders')).rows[0].cnt;
    const afterRests = (await db.query('SELECT COUNT(*)::int AS cnt FROM restaurants')).rows[0].cnt;
    expect(afterUsers).toBe(beforeUsers);
    expect(afterRiders).toBe(beforeRiders);
    expect(afterRests).toBe(beforeRests);
  });

  test('Swagger /docs.json documents POST /api/eval/actors exact schema', async () => {
    const res = await request(app).get('/docs.json');
    expect(res.status).toBe(200);
    const op = res.body.paths['/api/eval/actors']?.post;
    expect(op).toBeTruthy();
    const respSchema = op.responses[201].content['application/json'].schema;
    expect(respSchema.required).toEqual(['riders', 'restaurants', 'customers']);
    expect(respSchema.properties.riders.items.required).toEqual(['id', 'token', 'capacity']);
    expect(respSchema.properties.restaurants.items.required).toEqual(['id', 'token']);
    expect(respSchema.properties.customers.items.required).toEqual(['id', 'token']);
  });
});

describe('POST /api/eval/actors — Dedicated Rate Limiting (20 req / 15 min)', () => {
  function buildIsolatedEvalApp() {
    const isolated = express();
    isolated.use(express.json());
    isolated.use('/api/eval', createEvalRouter());
    isolated.use(errorHandler);
    return isolated;
  }

  test('allows requests up to 20, rejects 21st with 429 RATE_LIMITED', async () => {
    process.env.ENABLE_EVAL_ACTORS = 'true';
    const isolatedApp = buildIsolatedEvalApp();

    // Send 20 requests that stop at validation (400) so no synthetic DB rows are created
    for (let i = 1; i <= 20; i += 1) {
      const res = await request(isolatedApp).post('/api/eval/actors').send({});
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.headers['ratelimit-limit']).toBe('20');
      expect(res.headers['ratelimit-remaining']).toBe(String(20 - i));
    }

    // 21st request must be blocked by the dedicated limiter with 429
    const blocked = await request(isolatedApp).post('/api/eval/actors').send({});
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({
      success: false,
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many eval actor provisioning requests, please try again later.',
      },
    });
  });

  test('disabled feature flag returns 404 EVAL_DISABLED before consuming rate-limit quota', async () => {
    delete process.env.ENABLE_EVAL_ACTORS;
    const isolatedApp = buildIsolatedEvalApp();

    // Send 25 disabled requests — all must return 404, never 429
    for (let i = 0; i < 25; i += 1) {
      const res = await request(isolatedApp).post('/api/eval/actors').send({});
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('EVAL_DISABLED');
    }

    // Enabling the flag afterwards still has full 20-request quota available
    process.env.ENABLE_EVAL_ACTORS = 'true';
    const firstEnabled = await request(isolatedApp).post('/api/eval/actors').send({});
    expect(firstEnabled.status).toBe(400);
    expect(firstEnabled.headers['ratelimit-limit']).toBe('20');
    expect(firstEnabled.headers['ratelimit-remaining']).toBe('19');
  });
});
