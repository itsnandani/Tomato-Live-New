/**
 * Tests for:
 *  1. Frontend deliveryGeo.js (no fabricated Bengaluru coords, signup/checkout validation, radius check, ETA formatting)
 *  2. Static regression check confirming AuthPage.jsx & CustomerDashboard.jsx contain no hardcoded Bengaluru defaults
 *  3. Backend eta.service.js (same-city, Budge Budge -> Bengaluru, invalid coords in every status branch including OUT_FOR_DELIVERY)
 *  4. Backend POST /api/orders delivery-radius validation (valid nearby succeeds, cross-city rejected with 400 OUT_OF_DELIVERY_RANGE)
 */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { spawnSync } = require('child_process');
const request = require('supertest');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';

const app = require('../src/app');
const db = require('../src/config/db');
const { calculateOrderEta } = require('../src/services/eta.service');
const { runMigrations } = require('../src/utils/migrate');

const DELIVERY_GEO_URL = pathToFileURL(
  path.resolve(__dirname, '../../frontend/src/services/deliveryGeo.js')
).href;

describe('Frontend deliveryGeo helper & no-default regression checks', () => {
  test('AuthPage.jsx and CustomerDashboard.jsx contain no hardcoded Bengaluru coordinates or address defaults', () => {
    const authPage = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/AuthPage.jsx'),
      'utf8'
    );
    const dashboard = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/CustomerDashboard.jsx'),
      'utf8'
    );

    for (const source of [authPage, dashboard]) {
      expect(source).not.toContain('42 Indiranagar 100ft Rd, Bengaluru');
      expect(source).not.toContain('18 CMH Road, Indiranagar, Bengaluru');
      expect(source).not.toContain('12.9784');
      expect(source).not.toContain('12.9716');
      expect(source).not.toContain('77.6408');
      expect(source).not.toContain('77.6412');
    }
  });

  test('validates customer signup payloads, checkout radius, and ETA formatting (ESM)', () => {
    const script = `
      import assert from 'node:assert/strict';
      import {
        DEFAULT_MAX_DELIVERY_RADIUS_KM,
        hasValidCoords,
        haversineDistanceKm,
        formatEtaDuration,
        buildCustomerSignupPayload,
        evaluateCheckoutDelivery,
      } from ${JSON.stringify(DELIVERY_GEO_URL)};

      assert.equal(DEFAULT_MAX_DELIVERY_RADIUS_KM, 25);

      // Blank customer signup must NOT fabricate coordinates or address
      const blank = buildCustomerSignupPayload({
        email: 'c@example.com',
        password: 'StrongPassword123',
        fullName: 'Test Customer',
        phone: '',
        defaultAddress: '',
        latitude: '',
        longitude: '',
      });
      assert.equal(blank.error, null);
      assert.equal('defaultAddress' in blank.payload, false);
      assert.equal('latitude' in blank.payload, false);
      assert.equal('longitude' in blank.payload, false);

      // Partial coordinate pair rejected
      const partial = buildCustomerSignupPayload({
        email: 'c@example.com',
        password: 'StrongPassword123',
        fullName: 'Test Customer',
        defaultAddress: '',
        latitude: '22.4580',
        longitude: '',
      });
      assert.match(partial.error, /both latitude and longitude/i);

      // Out-of-range coordinates rejected
      const badRange = buildCustomerSignupPayload({
        email: 'c@example.com',
        password: 'StrongPassword123',
        fullName: 'Test Customer',
        defaultAddress: '',
        latitude: '95',
        longitude: '88.17',
      });
      assert.match(badRange.error, /valid latitude/i);

      // Explicit valid coordinates included as numbers
      const explicit = buildCustomerSignupPayload({
        email: 'c@example.com',
        password: 'StrongPassword123',
        fullName: 'Test Customer',
        defaultAddress: '10 Budge Budge Road',
        latitude: '22.4580',
        longitude: '88.1700',
      });
      assert.equal(explicit.error, null);
      assert.equal(explicit.payload.defaultAddress, '10 Budge Budge Road');
      assert.equal(explicit.payload.latitude, 22.458);
      assert.equal(explicit.payload.longitude, 88.17);

      // Checkout validation
      const rest = {
        name: 'Tomato QA Kitchen',
        latitude: 22.458,
        longitude: 88.1701,
        maxDeliveryRadiusKm: 25,
      };
      const missingCoords = evaluateCheckoutDelivery({
        deliveryAddress: '10 Budge Budge Road',
        deliveryLat: '',
        deliveryLng: '',
        restaurant: rest,
      });
      assert.equal(missingCoords.valid, false);
      assert.match(missingCoords.error, /valid delivery coordinates/i);

      const nearby = evaluateCheckoutDelivery({
        deliveryAddress: '12 Budge Budge Road',
        deliveryLat: '22.4600',
        deliveryLng: '88.1720',
        restaurant: rest,
      });
      assert.equal(nearby.valid, true);
      assert.equal(nearby.outOfRange, false);
      assert.ok(nearby.distanceKm < 1);

      const bengaluru = evaluateCheckoutDelivery({
        deliveryAddress: '42 Indiranagar 100ft Rd, Bengaluru',
        deliveryLat: '12.9784',
        deliveryLng: '77.6408',
        restaurant: rest,
      });
      assert.equal(bengaluru.valid, false);
      assert.equal(bengaluru.outOfRange, true);
      assert.equal(bengaluru.distanceKm, haversineDistanceKm(22.458, 88.1701, 12.9784, 77.6408));
      assert.match(bengaluru.error, /max serviceable radius: 25 km/i);

      // ETA formatting
      assert.equal(formatEtaDuration(null), null);
      assert.equal(formatEtaDuration(0), null);
      assert.equal(formatEtaDuration(-5), null);
      assert.equal(formatEtaDuration(24), '24 min');
      assert.equal(formatEtaDuration(60), '1h');
      assert.equal(formatEtaDuration(75), '1h 15m');
      assert.equal(formatEtaDuration(3680), '61h 20m');

      console.log('DELIVERY_GEO_ESM_TESTS_OK');
    `;

    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('DELIVERY_GEO_ESM_TESTS_OK');
  });
});

describe('Backend eta.service.js coordinate validation & distance accuracy', () => {
  test('computes accurate same-city ETA during OUT_FOR_DELIVERY', () => {
    const eta = calculateOrderEta(
      {
        status: 'OUT_FOR_DELIVERY',
        restaurant_latitude: 22.458,
        restaurant_longitude: 88.1701,
        delivery_latitude: 22.468,
        delivery_longitude: 88.175,
      },
      null,
      { current_latitude: 22.458, current_longitude: 88.17 }
    );
    expect(eta.phase).toBe('EN_ROUTE_TO_CUSTOMER');
    expect(eta.distanceToDestinationKm).toBeCloseTo(1.225, 2);
    expect(eta.etaMinutes).toBeGreaterThanOrEqual(3);
    expect(eta.etaMinutes).toBeLessThanOrEqual(5);
  });

  test('reproduces exact Budge Budge to Bengaluru distance and ETA', () => {
    const eta = calculateOrderEta(
      {
        status: 'OUT_FOR_DELIVERY',
        restaurant_latitude: 22.458,
        restaurant_longitude: 88.1701,
        delivery_latitude: 12.9784,
        delivery_longitude: 77.6408,
      },
      null,
      { current_latitude: 22.458, current_longitude: 88.17 }
    );
    expect(eta.distanceToDestinationKm).toBe(1533.249);
    expect(eta.etaMinutes).toBe(3680);
  });

  test.each(['PLACED', 'READY_FOR_PICKUP', 'ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY'])(
    'returns ETA_UNAVAILABLE for invalid/missing delivery coordinates in %s status',
    (status) => {
      for (const bad of [
        { delivery_latitude: null, delivery_longitude: null },
        { delivery_latitude: NaN, delivery_longitude: 88.17 },
        { delivery_latitude: 95, delivery_longitude: 88.17 },
        { delivery_latitude: '', delivery_longitude: '' },
      ]) {
        const eta = calculateOrderEta(
          {
            status,
            restaurant_latitude: 22.458,
            restaurant_longitude: 88.1701,
            ...bad,
          },
          null,
          { current_latitude: 22.458, current_longitude: 88.17 }
        );
        expect(eta).toEqual({
          etaMinutes: null,
          estimatedDeliveryAt: null,
          distanceToDestinationKm: null,
          phase: 'ETA_UNAVAILABLE',
        });
      }
    }
  );
});

let dbAvailable = false;
const unique = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

beforeAll(async () => {
  const health = await db.healthCheck();
  if (health.status !== 'ok') {
    console.warn(`PostgreSQL unavailable (${health.message}) — skipping delivery radius DB tests.`);
    return;
  }
  dbAvailable = true;
  await runMigrations();
});

afterAll(async () => {
  await db.closePool();
});

const itDb = (name, fn) =>
  test(name, async () => {
    if (!dbAvailable) return;
    await fn();
  });

describe('Backend POST /api/orders delivery-radius validation', () => {
  itDb('exposes maxDeliveryRadiusKm on restaurant detail, accepts nearby order, rejects cross-city order, and allows blank customer signup coords', async () => {
    const id = unique();
    const rest = await request(app).post('/api/auth/register/restaurant').send({
      email: `dr_rest_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'DR Owner',
      restaurantName: `DR Kitchen ${id}`,
      cuisineType: 'Fast Food',
      address: '10 Budge Budge Road',
      latitude: 22.458,
      longitude: 88.1701,
    });
    const restToken = rest.body.data.token;
    const restaurantId = rest.body.data.restaurant.id;

    try {
      const item = await request(app)
        .post('/api/restaurants/me/menu')
        .set('Authorization', `Bearer ${restToken}`)
        .send({ name: 'DR Roll', priceCents: 12000, isVeg: true });
      const menuItemId = item.body.data.id;

      // Restaurant detail exposes configured maxDeliveryRadiusKm
      const restDetail = await request(app).get(`/api/restaurants/${restaurantId}`);
      expect(restDetail.status).toBe(200);
      expect(restDetail.body.data.maxDeliveryRadiusKm).toBe(25);

      // Customer signup with zero fabricated address/coords stores nulls
      const cust = await request(app).post('/api/auth/register/customer').send({
        email: `dr_cust_${id}@test.dev`,
        password: 'StrongPassword123',
        fullName: 'DR Customer',
      });
      expect(cust.status).toBe(201);
      const custToken = cust.body.data.token;
      const profile = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${custToken}`);
      expect(profile.body.data.customer.defaultAddress).toBeNull();
      expect(profile.body.data.customer.latitude).toBeNull();
      expect(profile.body.data.customer.longitude).toBeNull();

      // Nearby order within 25 km succeeds
      const okOrder = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          restaurantId,
          items: [{ menuItemId, quantity: 1 }],
          deliveryAddress: '12 Budge Budge Road',
          deliveryLatitude: 22.46,
          deliveryLongitude: 88.172,
        });
      expect(okOrder.status).toBe(201);

      // Cross-city Budge Budge -> Bengaluru rejected with 400 OUT_OF_DELIVERY_RANGE
      const farOrder = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          restaurantId,
          items: [{ menuItemId, quantity: 1 }],
          deliveryAddress: '42 Indiranagar 100ft Rd, Bengaluru',
          deliveryLatitude: 12.9784,
          deliveryLongitude: 77.6408,
        });
      expect(farOrder.status).toBe(400);
      expect(farOrder.body.error.code).toBe('OUT_OF_DELIVERY_RANGE');
      expect(farOrder.body.error.details.maxDeliveryRadiusKm).toBe(25);
      expect(farOrder.body.error.details.distanceKm).toBeGreaterThan(1500);

      // Invalid coordinate rejected with 400
      const invalidOrder = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          restaurantId,
          items: [{ menuItemId, quantity: 1 }],
          deliveryAddress: '12 Budge Budge Road',
          deliveryLatitude: 95,
          deliveryLongitude: 88.17,
        });
      expect(invalidOrder.status).toBe(400);
    } finally {
      await request(app)
        .patch('/api/restaurants/me/status')
        .set('Authorization', `Bearer ${restToken}`)
        .send({ isOpen: false })
        .catch(() => {});
    }
  });
});
