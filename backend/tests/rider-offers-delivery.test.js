/**
 * Tests for rider dispatch offer delivery fixes:
 *  1. Immediate Socket.IO payload normalization & deduplication by offer ID
 *  2. Dedicated 5-second pending-offer poller (enabled/visible gating, overlap guard, error preservation, cleanup)
 *  3. RiderDashboard.jsx static guarantees (Promise.allSettled, immediate merge, Accept/Reject preserved)
 *  4. Real PostgreSQL GET /api/dispatch/offers/pending, Accept, and Reject contract verification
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
const dispatchService = require('../src/services/dispatch.service');
const { runMigrations } = require('../src/utils/migrate');

const RIDER_OFFERS_URL = pathToFileURL(
  path.resolve(__dirname, '../../frontend/src/services/riderOffers.js')
).href;

describe('Frontend riderOffers helper & RiderDashboard wiring', () => {
  test('normalizes socket/REST offers, deduplicates by ID, removes on response, and runs safe 5s polling (ESM)', () => {
    const script = `
      import assert from 'node:assert/strict';
      import {
        OFFER_POLL_INTERVAL_MS,
        formatLoadErrors,
        normalizeOfferPayload,
        mergeIncomingOffer,
        removeOfferById,
        startPendingOffersPoller,
      } from ${JSON.stringify(RIDER_OFFERS_URL)};

      assert.equal(OFFER_POLL_INTERVAL_MS, 5000);

      // formatLoadErrors deduplication & recovery clearing
      assert.equal(formatLoadErrors([]), '');
      assert.equal(formatLoadErrors(null), '');
      assert.equal(formatLoadErrors(['', '   ', null]), '');
      assert.equal(formatLoadErrors(['Failed to fetch']), 'Failed to fetch');
      assert.equal(formatLoadErrors(['Failed to fetch', 'Failed to fetch']), 'Failed to fetch');
      assert.equal(
        formatLoadErrors(['Unable to load rider profile.', 'Unable to load assigned deliveries.']),
        'Unable to load rider profile. · Unable to load assigned deliveries.'
      );
      assert.equal(
        formatLoadErrors(['Failed to fetch', '  Failed to fetch  ', 'Orders unavailable']),
        'Failed to fetch · Orders unavailable'
      );

      // Missing id rejected
      assert.equal(normalizeOfferPayload(null), null);
      assert.equal(normalizeOfferPayload({ orderId: 'o1' }), null);

      // Immediate Socket.IO camelCase offer normalized cleanly
      const socketOffer = {
        offerId: 'offer-1',
        orderId: 'order-1',
        orderNumber: 'TML-TEST-1',
        restaurantName: 'Tomato QA Kitchen',
        deliveryAddress: '10 Budge Budge Rd',
        distanceKm: 0.548,
        totalCents: 24900,
        attemptNumber: 1,
        expiresAt: '2026-12-26T12:00:30.000Z',
      };
      const merged1 = mergeIncomingOffer([], socketOffer);
      assert.equal(merged1.length, 1);
      assert.equal(merged1[0].id, 'offer-1');
      assert.equal(merged1[0].order_id, 'order-1');
      assert.equal(merged1[0].order_number, 'TML-TEST-1');
      assert.equal(merged1[0].restaurant_name, 'Tomato QA Kitchen');
      assert.equal(merged1[0].distance_km, 0.548);
      assert.equal(merged1[0].total_cents, 24900);
      assert.equal(merged1[0].status, 'PENDING');

      // Duplicate offer arriving again via socket or REST deduplicates strictly by ID
      const restOffer = {
        id: 'offer-1',
        order_id: 'order-1',
        order_number: 'TML-TEST-1',
        restaurant_name: 'Tomato QA Kitchen',
        delivery_address: '10 Budge Budge Rd',
        distance_km: '0.548',
        total_cents: 24900,
        attempt_number: 1,
        expires_at: '2026-12-26T12:00:30.000Z',
        status: 'PENDING',
      };
      const deduped = mergeIncomingOffer(merged1, restOffer);
      assert.equal(deduped.length, 1);
      assert.equal(deduped[0].id, 'offer-1');

      // Distinct second offer added at top
      const withTwo = mergeIncomingOffer(deduped, { ...socketOffer, offerId: 'offer-2', orderId: 'order-2' });
      assert.equal(withTwo.length, 2);
      assert.equal(withTwo[0].id, 'offer-2');

      // Removal on expiry/accept/reject
      const afterRemove = removeOfferById(withTwo, 'offer-1');
      assert.equal(afterRemove.length, 1);
      assert.equal(afterRemove[0].id, 'offer-2');

      // Fake timer + fake document harness for 5s poller
      let capturedPoll = null;
      let capturedInterval = null;
      let cleared = 0;
      let visHandler = null;
      let visRemoved = 0;
      let enabled = true;
      let visible = true;
      let fetchCalls = 0;
      let releaseFirst = null;
      const receivedOffers = [];
      const errors = [];

      const fakeDoc = {
        addEventListener: (evt, fn) => {
          assert.equal(evt, 'visibilitychange');
          visHandler = fn;
        },
        removeEventListener: (evt, fn) => {
          assert.equal(evt, 'visibilitychange');
          assert.equal(fn, visHandler);
          visRemoved += 1;
        },
      };

      const stop = startPendingOffersPoller({
        isEnabled: () => enabled,
        isVisible: () => visible,
        fetchOffers: () => {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            return new Promise((resolve) => { releaseFirst = resolve; });
          }
          if (fetchCalls === 2) {
            return Promise.reject(new Error('poll timeout'));
          }
          if (fetchCalls === 3) {
            return Promise.resolve([{ id: 'offer-rest' }]);
          }
          return Promise.resolve([{ id: 'offer-late' }]);
        },
        onOffers: (list) => receivedOffers.push(list),
        onError: (err) => errors.push(err.message),
        setIntervalFn: (fn, ms) => {
          capturedPoll = fn;
          capturedInterval = ms;
          return 99;
        },
        clearIntervalFn: (id) => {
          assert.equal(id, 99);
          cleared += 1;
        },
        documentObj: fakeDoc,
      });

      assert.equal(capturedInterval, 5000);

      // Overlap guard: second tick skipped while first is in-flight
      const p1 = capturedPoll();
      await capturedPoll();
      assert.equal(fetchCalls, 1);
      releaseFirst([{ id: 'offer-1' }]);
      await p1;
      assert.equal(receivedOffers.length, 1);
      assert.equal(receivedOffers[0][0].id, 'offer-1');

      // Disabled -> skipped
      enabled = false;
      await capturedPoll();
      assert.equal(fetchCalls, 1);

      // Hidden tab -> skipped
      enabled = true;
      visible = false;
      await capturedPoll();
      assert.equal(fetchCalls, 1);

      // API failure -> reports error, NEVER clears valid existing offers
      visible = true;
      await capturedPoll();
      assert.equal(fetchCalls, 2);
      assert.deepEqual(errors, ['poll timeout']);
      assert.equal(receivedOffers.length, 1);

      // Visibility return triggers immediate poll and succeeds
      visHandler();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(fetchCalls, 3);
      assert.equal(receivedOffers.length, 2);
      assert.equal(receivedOffers[1][0].id, 'offer-rest');

      // Stop cleans up idempotently and blocks further polls
      stop();
      stop();
      assert.equal(cleared, 1);
      assert.equal(visRemoved, 1);
      await capturedPoll();
      visHandler();
      assert.equal(fetchCalls, 3);

      console.log('RIDER_OFFERS_ESM_TESTS_OK');
    `;

    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('RIDER_OFFERS_ESM_TESTS_OK');
  });

  test('RiderDashboard.jsx uses Promise.allSettled, immediate socket merge, 5s polling, and preserves Accept/Reject', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/RiderDashboard.jsx'),
      'utf8'
    );
    expect(src).toContain('Promise.allSettled');
    expect(src).not.toContain('Promise.all(');
    expect(src).toContain('mergeIncomingOffer(prev, payload)');
    expect(src).toContain('startPendingOffersPoller(');
    expect(src).toContain('OFFER_POLL_INTERVAL_MS');
    expect(src).toContain('removeOfferById(prev, offerId)');
    expect(src).toContain('/api/dispatch/offers/${offerId}/${action}');
    expect(src).toContain('() => loadAll({ syncInputs: false })');
    expect(src).toContain("const [loadError, setLoadError] = useState('')");
    expect(src).toContain('setLoadError(formatLoadErrors(errors))');
    expect(src).toContain('{loadError && <div className="alert alert-error">{loadError}</div>}');
    expect(src).toContain('{error && <div className="alert alert-error">{error}</div>}');
    expect(src).toContain('{heartbeatError && <div className="alert alert-error">{heartbeatError}</div>}');
    expect(src).toContain('{offersError && <div className="alert alert-error">{offersError}</div>}');
    // Ensure loadAll never overwrites or clears manual action error state
    const loadAllBlock = src.match(/const loadAll = useCallback\([\s\S]*?\n  \}, \[\]\);/);
    expect(loadAllBlock).not.toBeNull();
    expect(loadAllBlock[0]).not.toContain('setError(');
  });
});

let dbAvailable = false;
const unique = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

beforeAll(async () => {
  const health = await db.healthCheck();
  if (health.status !== 'ok') {
    console.warn(`PostgreSQL unavailable (${health.message}) — skipping rider offers DB tests.`);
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

describe('Backend pending-offers fetch, Accept, and Reject contract', () => {
  async function createReadyFixture() {
    const id = unique();
    const rest = await request(app).post('/api/auth/register/restaurant').send({
      email: `ro_rest_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'RO Owner',
      restaurantName: `RO Kitchen ${id}`,
      cuisineType: 'Indian',
      address: '10 RO Road',
      latitude: 22.4553,
      longitude: 88.1745,
    });
    const cust = await request(app).post('/api/auth/register/customer').send({
      email: `ro_cust_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'RO Customer',
    });
    const item = await request(app)
      .post('/api/restaurants/me/menu')
      .set('Authorization', `Bearer ${rest.body.data.token}`)
      .send({ name: 'RO Meal', priceCents: 18000, isVeg: true });

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.body.data.token}`)
      .send({
        restaurantId: rest.body.data.restaurant.id,
        items: [{ menuItemId: item.body.data.id, quantity: 1 }],
        deliveryAddress: '12 RO Lane',
        deliveryLatitude: 22.459,
        deliveryLongitude: 88.176,
      });
    const orderId = orderRes.body.data.id;
    await request(app)
      .patch(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.body.data.token}`)
      .send({ status: 'CONFIRMED' });
    await request(app)
      .patch(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.body.data.token}`)
      .send({ status: 'PREPARING' });
    await db.query(`UPDATE orders SET status = 'READY_FOR_PICKUP' WHERE id = $1`, [orderId]);

    const rider = await request(app).post('/api/auth/register/rider').send({
      email: `ro_rd_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'RO Rider',
      maxActiveOrders: 2,
    });
    return {
      restToken: rest.body.data.token,
      orderId,
      riderToken: rider.body.data.token,
      riderId: rider.body.data.rider.id,
    };
  }

  itDb('returns pending offer via GET /api/dispatch/offers/pending and supports Accept & Reject flows', async () => {
    const fx1 = await createReadyFixture();
    const fx2 = await createReadyFixture();
    try {
      await request(app)
        .post('/api/riders/location')
        .set('Authorization', `Bearer ${fx1.riderToken}`)
        .send({ latitude: 22.458, longitude: 88.17, isAvailable: true });

      // 1. Accept flow
      const d1 = await dispatchService.dispatchOrder(fx1.orderId);
      expect(d1.status).toBe('OFFER_CREATED');

      const pending1 = await request(app)
        .get('/api/dispatch/offers/pending')
        .set('Authorization', `Bearer ${fx1.riderToken}`);
      expect(pending1.status).toBe(200);
      expect(pending1.body.data.some((o) => o.id === d1.offer.id)).toBe(true);

      const acceptRes = await request(app)
        .post(`/api/dispatch/offers/${d1.offer.id}/accept`)
        .set('Authorization', `Bearer ${fx1.riderToken}`);
      expect(acceptRes.status).toBe(200);
      expect(acceptRes.body.data.order.status).toBe('ASSIGNED');

      // 2. Reject flow on separate isolated rider/order
      await request(app)
        .post('/api/riders/location')
        .set('Authorization', `Bearer ${fx2.riderToken}`)
        .send({ latitude: 22.458, longitude: 88.17, isAvailable: true });
      const d2 = await dispatchService.dispatchOrder(fx2.orderId);
      expect(d2.status).toBe('OFFER_CREATED');

      const rejectRes = await request(app)
        .post(`/api/dispatch/offers/${d2.offer.id}/reject`)
        .set('Authorization', `Bearer ${fx2.riderToken}`);
      expect(rejectRes.status).toBe(200);
      expect(rejectRes.body.data.status).toBe('REJECTED');

      const pendingAfterReject = await request(app)
        .get('/api/dispatch/offers/pending')
        .set('Authorization', `Bearer ${fx2.riderToken}`);
      expect(pendingAfterReject.status).toBe(200);
      expect(pendingAfterReject.body.data.some((o) => o.id === d2.offer.id)).toBe(false);
    } finally {
      await db.query(
        `UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = ANY($1::uuid[])`,
        [[fx1.riderId, fx2.riderId]]
      );
      await request(app)
        .patch('/api/restaurants/me/status')
        .set('Authorization', `Bearer ${fx1.restToken}`)
        .send({ isOpen: false })
        .catch(() => {});
      await request(app)
        .patch('/api/restaurants/me/status')
        .set('Authorization', `Bearer ${fx2.restToken}`)
        .send({ isOpen: false })
        .catch(() => {});
    }
  });
});
