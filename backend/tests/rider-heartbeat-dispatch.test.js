/**
 * Tests for:
 *  1. Frontend riderHeartbeat.js (auto heartbeat start/stop, overlap guard, invalid coords, errors, age label)
 *  2. Backend rider GPS freshness parity (stale rejection, availability does not fake online, fresh eligibility, separate pending_offer_count)
 *  3. Dispatch offer exclusion policy (EXPIRED 60s cooldown + fallback retry, fresh rider preferred, REJECTED permanently excluded)
 */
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

const HEARTBEAT_MODULE_URL = pathToFileURL(
  path.resolve(__dirname, '../../frontend/src/services/riderHeartbeat.js')
).href;

describe('Frontend riderHeartbeat helper (ESM)', () => {
  test('validates adaptive intervals, socket-first fallback, geolocation errors, visibility gating, overlap guard, and cleanup', () => {
    const script = `
      import assert from 'node:assert/strict';
      import {
        HEARTBEAT_INTERVAL_MS,
        ACTIVE_DELIVERY_HEARTBEAT_MS,
        hasValidCoordinates,
        hasActiveDelivery,
        getHeartbeatIntervalMs,
        getGeolocationErrorMessage,
        formatLastPingAge,
        sendAdaptiveRiderLocation,
        startRiderHeartbeat,
      } from ${JSON.stringify(HEARTBEAT_MODULE_URL)};

      assert.equal(HEARTBEAT_INTERVAL_MS, 25000);
      assert.equal(ACTIVE_DELIVERY_HEARTBEAT_MS, 5000);

      // Adaptive cadence helpers
      assert.equal(hasActiveDelivery([]), false);
      assert.equal(hasActiveDelivery([{ status: 'PLACED' }, { status: 'DELIVERED' }]), false);
      assert.equal(hasActiveDelivery([{ status: 'ASSIGNED' }]), true);
      assert.equal(hasActiveDelivery([{ status: 'PICKED_UP' }]), true);
      assert.equal(hasActiveDelivery([{ status: 'OUT_FOR_DELIVERY' }]), true);
      assert.equal(getHeartbeatIntervalMs({ hasActiveDelivery: false }), 25000);
      assert.equal(getHeartbeatIntervalMs({ hasActiveDelivery: true }), 5000);

      // Distinct geolocation error messages
      assert.match(getGeolocationErrorMessage({ code: 1 }), /permission denied/i);
      assert.match(getGeolocationErrorMessage({ code: 2 }), /unavailable/i);
      assert.match(getGeolocationErrorMessage({ code: 3 }), /timed out/i);
      assert.match(getGeolocationErrorMessage({ code: 99 }), /unable to read gps/i);

      // Coordinate validation (never invents defaults)
      assert.equal(hasValidCoordinates(22.458, 88.17), true);
      assert.equal(hasValidCoordinates(0, 0), true);
      assert.equal(hasValidCoordinates(-90, 180), true);
      assert.equal(hasValidCoordinates('', ''), false);
      assert.equal(hasValidCoordinates(null, 88.17), false);
      assert.equal(hasValidCoordinates(undefined, 88.17), false);
      assert.equal(hasValidCoordinates('abc', 88.17), false);
      assert.equal(hasValidCoordinates(91, 88.17), false);
      assert.equal(hasValidCoordinates(22.458, 181), false);

      // Ping age formatting
      const now = 1_000_000_000;
      assert.equal(formatLastPingAge(null, now), 'Never');
      assert.equal(formatLastPingAge(new Date(now - 2000).toISOString(), now), 'Just now');
      assert.equal(formatLastPingAge(new Date(now - 18000).toISOString(), now), '18s ago');
      assert.equal(formatLastPingAge(new Date(now - 125000).toISOString(), now), '2m 5s ago');
      assert.equal(formatLastPingAge(new Date(now - 120000).toISOString(), now), '2m ago');
      assert.equal(formatLastPingAge('invalid-date', now), 'Unknown');

      // Socket.IO-first with HTTP fallback verification
      let httpCalls = 0;
      const fallbackHttp = async () => {
        httpCalls += 1;
        return { lastLocationAt: '2026-12-26T12:00:00.000Z', rider: null };
      };

      // 1. Connected Socket.IO with ok ack -> uses socket, never calls HTTP
      const okSocket = {
        connected: true,
        emit: (evt, payload, ack) => {
          assert.equal(evt, 'rider:location_update');
          assert.equal(payload.latitude, 22.458);
          assert.equal(payload.longitude, 88.17);
          ack({ ok: true, lastLocationAt: '2026-12-26T12:00:01.000Z' });
        },
      };
      const viaSocket = await sendAdaptiveRiderLocation({
        latitude: 22.458,
        longitude: 88.17,
        socket: okSocket,
        fallbackHttp,
      });
      assert.equal(viaSocket.transport, 'socket');
      assert.equal(httpCalls, 0);

      // 2. Disconnected socket -> falls back to HTTP
      const viaDisconnected = await sendAdaptiveRiderLocation({
        latitude: 22.458,
        longitude: 88.17,
        socket: { connected: false, emit: () => assert.fail('must not emit when disconnected') },
        fallbackHttp,
      });
      assert.equal(viaDisconnected.transport, 'http');
      assert.equal(httpCalls, 1);

      // 3. Socket ack error -> falls back to HTTP
      const failSocket = {
        connected: true,
        emit: (_evt, _payload, ack) => ack({ ok: false, error: 'rejected' }),
      };
      const viaAckError = await sendAdaptiveRiderLocation({
        latitude: 22.458,
        longitude: 88.17,
        socket: failSocket,
        fallbackHttp,
      });
      assert.equal(viaAckError.transport, 'http');
      assert.equal(httpCalls, 2);

      // 4. Socket ack timeout -> falls back to HTTP
      const silentSocket = {
        connected: true,
        emit: () => {},
      };
      const viaTimeout = await sendAdaptiveRiderLocation({
        latitude: 22.458,
        longitude: 88.17,
        socket: silentSocket,
        fallbackHttp,
        ackTimeoutMs: 25,
      });
      assert.equal(viaTimeout.transport, 'http');
      assert.equal(httpCalls, 3);

      // Fake timer + fake document harness for visibility, overlap guard, errors, and cleanup
      let capturedTick = null;
      let capturedInterval = null;
      let clearedCount = 0;
      let visHandler = null;
      let visRemoved = 0;
      let enabled = true;
      let visible = true;
      let coords = { latitude: 22.458, longitude: 88.17 };
      const calls = [];
      const errors = [];
      let releaseFirst = null;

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

      const stop = startRiderHeartbeat({
        intervalMs: ACTIVE_DELIVERY_HEARTBEAT_MS,
        isEnabled: () => enabled,
        isVisible: () => visible,
        getCoords: () => coords,
        sendPing: (lat, lng) => {
          calls.push([lat, lng]);
          if (calls.length === 1) {
            return new Promise((resolve) => { releaseFirst = resolve; });
          }
          if (calls.length === 2) {
            return Promise.reject(new Error('network blip'));
          }
          return Promise.resolve();
        },
        onError: (err) => errors.push(err.message),
        setIntervalFn: (fn, ms) => {
          capturedTick = fn;
          capturedInterval = ms;
          return 42;
        },
        clearIntervalFn: (id) => {
          assert.equal(id, 42);
          clearedCount += 1;
        },
        documentObj: fakeDoc,
      });

      assert.equal(capturedInterval, 5000);

      // Tick 1 starts in-flight ping; Tick 2 overlaps and must be skipped
      const p1 = capturedTick();
      await capturedTick();
      assert.equal(calls.length, 1);

      // Finish Tick 1
      releaseFirst();
      await p1;

      // Hidden tab -> skipped
      visible = false;
      await capturedTick();
      assert.equal(calls.length, 1);

      // Disabled -> skipped even when visible
      visible = true;
      enabled = false;
      await capturedTick();
      assert.equal(calls.length, 1);

      // Re-enabled with missing coords -> skipped
      enabled = true;
      coords = { latitude: '', longitude: '' };
      await capturedTick();
      assert.equal(calls.length, 1);

      // Valid coords -> Tick 2 errors visibly via onError without stopping future ticks
      coords = { latitude: 22.458, longitude: 88.17 };
      await capturedTick();
      assert.equal(calls.length, 2);
      assert.deepEqual(errors, ['network blip']);

      // Returning to visible triggers immediate recovery ping (Tick 3)
      visHandler();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(calls.length, 3);

      // Stop cleans up interval + visibilitychange idempotently and blocks further ticks
      stop();
      stop();
      assert.equal(clearedCount, 1);
      assert.equal(visRemoved, 1);
      await capturedTick();
      visHandler();
      assert.equal(calls.length, 3);

      console.log('HEARTBEAT_ESM_TESTS_OK');
    `;

    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('HEARTBEAT_ESM_TESTS_OK');
  });

  test('RiderDashboard.jsx uses adaptive Socket.IO-first GPS updates without calling loadAll() on auto-heartbeat', () => {
    const fs = require('fs');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/RiderDashboard.jsx'),
      'utf8'
    );
    expect(src).toContain('sendAdaptiveRiderLocation');
    expect(src).toContain('getHeartbeatIntervalMs');
    expect(src).toContain('getGeolocationErrorMessage');
    expect(src).toContain('socketRef.current');
    // Verify executable code in the auto-heartbeat branch never calls loadAll()
    const autoBranch = src.match(/if \(isAuto\) \{[\s\S]*?return;\s*\}/);
    expect(autoBranch).not.toBeNull();
    const autoCodeOnly = autoBranch[0].replace(/\/\/.*$/gm, '');
    expect(autoCodeOnly).not.toContain('loadAll(');
  });
});

let dbAvailable = false;
const unique = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

beforeAll(async () => {
  const health = await db.healthCheck();
  if (health.status !== 'ok') {
    console.warn(`PostgreSQL unavailable (${health.message}) — skipping rider heartbeat DB tests.`);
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

describe('Backend Rider Freshness & EXPIRED/REJECTED Policy', () => {
  async function createIsolatedFixture({ latitude = 22.458, longitude = 88.1701 } = {}) {
    const id = unique();
    const rest = await request(app).post('/api/auth/register/restaurant').send({
      email: `hb_rest_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'HB Owner',
      restaurantName: `HB Kitchen ${id}`,
      cuisineType: 'Fast Food',
      address: '10 HB Street',
      latitude,
      longitude,
    });
    const cust = await request(app).post('/api/auth/register/customer').send({
      email: `hb_cust_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'HB Customer',
    });
    const item = await request(app)
      .post('/api/restaurants/me/menu')
      .set('Authorization', `Bearer ${rest.body.data.token}`)
      .send({ name: 'HB Roll', priceCents: 12000, isVeg: true });

    const createOrderForFixture = async () => {
      const orderRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${cust.body.data.token}`)
        .send({
          restaurantId: rest.body.data.restaurant.id,
          items: [{ menuItemId: item.body.data.id, quantity: 1 }],
          deliveryAddress: '12 HB Lane',
          deliveryLatitude: latitude + 0.002,
          deliveryLongitude: longitude + 0.002,
        });
      const oid = orderRes.body.data.id;
      await request(app)
        .patch(`/api/orders/${oid}/status`)
        .set('Authorization', `Bearer ${rest.body.data.token}`)
        .send({ status: 'CONFIRMED' });
      await request(app)
        .patch(`/api/orders/${oid}/status`)
        .set('Authorization', `Bearer ${rest.body.data.token}`)
        .send({ status: 'PREPARING' });
      await db.query(`UPDATE orders SET status = 'READY_FOR_PICKUP' WHERE id = $1`, [oid]);
      return oid;
    };

    const orderId = await createOrderForFixture();

    const riderA = await request(app).post('/api/auth/register/rider').send({
      email: `hb_ra_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'HB Rider A',
      maxActiveOrders: 2,
    });
    return {
      id,
      restToken: rest.body.data.token,
      orderId,
      createOrderForFixture,
      riderAToken: riderA.body.data.token,
      riderAId: riderA.body.data.rider.id,
    };
  }

  itDb('rejects stale (>60s) rider, never fakes online via availability toggle, and shows pending offers separately', async () => {
    const fx = await createIsolatedFixture();
    try {
      // Initial GPS ping near restaurant (Kolkata 22.4580, 88.1700)
      await request(app)
        .post('/api/riders/location')
        .set('Authorization', `Bearer ${fx.riderAToken}`)
        .send({ latitude: 22.458, longitude: 88.17, isAvailable: true });

      // Simulate stale heartbeat (>60s) in DB while keeping is_online=TRUE & is_available=TRUE
      await db.query(
        `UPDATE riders SET last_location_at = NOW() - INTERVAL '65 seconds' WHERE id = $1`,
        [fx.riderAId]
      );

      // Toggling availability must NOT refresh last_location_at or fake effective_online
      await request(app)
        .patch('/api/riders/availability')
        .set('Authorization', `Bearer ${fx.riderAToken}`)
        .send({ isAvailable: true });

      const staleProfile = await request(app)
        .get('/api/riders/me')
        .set('Authorization', `Bearer ${fx.riderAToken}`);
      expect(staleProfile.status).toBe(200);
      expect(staleProfile.body.data.is_available).toBe(true);
      expect(staleProfile.body.data.effective_online).toBe(false);
      expect(staleProfile.body.data.last_location_age_seconds).toBeGreaterThanOrEqual(65);
      expect(staleProfile.body.data.offline_threshold_seconds).toBe(60);

      // Stale rider is rejected by dispatch
      const staleDispatch = await dispatchService.dispatchOrder(fx.orderId);
      expect(staleDispatch.status).toBe('NO_RIDERS_AVAILABLE');

      // Fresh GPS ping restores online status and makes rider immediately eligible
      await request(app)
        .post('/api/riders/location')
        .set('Authorization', `Bearer ${fx.riderAToken}`)
        .send({ latitude: 22.458, longitude: 88.17, isAvailable: true });

      const freshProfile = await request(app)
        .get('/api/riders/me')
        .set('Authorization', `Bearer ${fx.riderAToken}`);
      expect(freshProfile.body.data.effective_online).toBe(true);
      expect(freshProfile.body.data.last_location_age_seconds).toBeLessThan(10);

      const freshDispatch = await dispatchService.dispatchOrder(fx.orderId);
      expect(freshDispatch.status).toBe('OFFER_CREATED');
      expect(freshDispatch.offer.rider_id).toBe(fx.riderAId);

      // Pending offers are reported separately from committed active_order_count
      const withOfferProfile = await request(app)
        .get('/api/riders/me')
        .set('Authorization', `Bearer ${fx.riderAToken}`);
      expect(withOfferProfile.body.data.active_order_count).toBe(0);
      expect(withOfferProfile.body.data.pending_offer_count).toBe(1);
    } finally {
      await db.query(
        `UPDATE orders SET status = 'CANCELLED', version = version + 1 WHERE id = $1 AND status IN ('READY_FOR_PICKUP', 'DISPATCHING')`,
        [fx.orderId]
      );
      await db.query(`UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = $1`, [
        fx.riderAId,
      ]);
      await request(app)
        .patch('/api/restaurants/me/status')
        .set('Authorization', `Bearer ${fx.restToken}`)
        .send({ isOpen: false })
        .catch(() => {});
    }
  });

  itDb('applies 60s cooldown to EXPIRED offers, retries as fallback after cooldown, and keeps REJECTED permanently excluded', async () => {
    const fx = await createIsolatedFixture();
    try {
      await request(app)
        .post('/api/riders/location')
        .set('Authorization', `Bearer ${fx.riderAToken}`)
        .send({ latitude: 22.458, longitude: 88.1701, isAvailable: true });

      // 1. Dispatch to Rider A, force-expire immediately
      const first = await dispatchService.dispatchOrder(fx.orderId);
      expect(first.status).toBe('OFFER_CREATED');
      const expired = await dispatchService.expireOfferAndReassign(first.offer.id, {
        forceExpire: true,
      });
      expect(expired.expired).toBe(true);
      // Within 60s cooldown -> Rider A excluded -> NO_RIDERS_AVAILABLE
      expect(expired.reassignment.status).toBe('NO_RIDERS_AVAILABLE');

      // 2. After 60s cooldown elapses, Rider A becomes eligible again as fallback
      await db.query(
        `UPDATE dispatch_offers SET responded_at = NOW() - INTERVAL '65 seconds' WHERE id = $1`,
        [first.offer.id]
      );
      const retryAfterCooldown = await dispatchService.dispatchOrder(fx.orderId);
      expect(retryAfterCooldown.status).toBe('OFFER_CREATED');
      expect(retryAfterCooldown.offer.rider_id).toBe(fx.riderAId);

      // 3. Explicit REJECTED stays permanently excluded even after >60s
      const rejected = await dispatchService.rejectOffer(retryAfterCooldown.offer.id, fx.riderAId);
      expect(rejected.status).toBe('REJECTED');
      expect(rejected.reassignment.status).toBe('NO_RIDERS_AVAILABLE');
      await db.query(
        `UPDATE dispatch_offers SET responded_at = NOW() - INTERVAL '120 seconds' WHERE id = $1`,
        [retryAfterCooldown.offer.id]
      );
      const afterReject = await dispatchService.dispatchOrder(fx.orderId);
      expect(afterReject.status).toBe('NO_RIDERS_AVAILABLE');
    } finally {
      await db.query(
        `UPDATE orders SET status = 'CANCELLED', version = version + 1 WHERE id = $1 AND status IN ('READY_FOR_PICKUP', 'DISPATCHING')`,
        [fx.orderId]
      );
      await db.query(`UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = $1`, [
        fx.riderAId,
      ]);
      await request(app)
        .patch('/api/restaurants/me/status')
        .set('Authorization', `Bearer ${fx.restToken}`)
        .send({ isOpen: false })
        .catch(() => {});
    }
  });

  itDb('prefers a farther fresh rider over a strictly closer post-cooldown EXPIRED rider (non-vacuous)', async () => {
    const fx = await createIsolatedFixture({ latitude: 22.5, longitude: 88.3 });
    let riderBId = null;
    try {
      // Rider A is right on top of the restaurant (0.000 km)
      await request(app)
        .post('/api/riders/location')
        .set('Authorization', `Bearer ${fx.riderAToken}`)
        .send({ latitude: 22.5, longitude: 88.3, isAvailable: true });

      // Give Rider A ONLY an EXPIRED offer (no REJECTED offer!) older than the 60s cooldown
      const firstOffer = await dispatchService.dispatchOrder(fx.orderId);
      expect(firstOffer.status).toBe('OFFER_CREATED');
      expect(firstOffer.offer.rider_id).toBe(fx.riderAId);
      await dispatchService.expireOfferAndReassign(firstOffer.offer.id, { forceExpire: true });
      await db.query(
        `UPDATE dispatch_offers SET responded_at = NOW() - INTERVAL '65 seconds' WHERE id = $1`,
        [firstOffer.offer.id]
      );

      // Rider B is strictly farther (~0.19 km) with zero prior offers
      const riderB = await request(app).post('/api/auth/register/rider').send({
        email: `hb_rb_${fx.id}@test.dev`,
        password: 'StrongPassword123',
        fullName: 'HB Rider B',
        maxActiveOrders: 2,
      });
      riderBId = riderB.body.data.rider.id;
      await request(app)
        .post('/api/riders/location')
        .set('Authorization', `Bearer ${riderB.body.data.token}`)
        .send({ latitude: 22.5012, longitude: 88.3012, isAvailable: true });

      // Must select farther fresh Rider B; if ORDER BY EXISTS(... EXPIRED) ASC is removed, closer Rider A wins!
      const preferred = await dispatchService.dispatchOrder(fx.orderId);
      expect(preferred.status).toBe('OFFER_CREATED');
      expect(preferred.offer.rider_id).toBe(riderBId);
    } finally {
      const ids = [fx.riderAId, riderBId].filter(Boolean);
      await db.query(
        `UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = ANY($1::uuid[])`,
        [ids]
      );
      await request(app)
        .patch('/api/restaurants/me/status')
        .set('Authorization', `Bearer ${fx.restToken}`)
        .send({ isOpen: false })
        .catch(() => {});
    }
  });

  itDb('sweepReadyOrdersForDispatch skips EXPIRED rider during 60s cooldown and recovers after cooldown', async () => {
    // Distinct region (Chennai) so no leftover orders interfere
    const fx = await createIsolatedFixture({ latitude: 13.0827, longitude: 80.2707 });
    try {
      await request(app)
        .post('/api/riders/location')
        .set('Authorization', `Bearer ${fx.riderAToken}`)
        .send({ latitude: 13.0828, longitude: 80.2708, isAvailable: true });

      const first = await dispatchService.dispatchOrder(fx.orderId);
      expect(first.status).toBe('OFFER_CREATED');
      await dispatchService.expireOfferAndReassign(first.offer.id, { forceExpire: true });

      // During 60s cooldown, recovery sweep must NOT re-offer Rider A
      const duringCooldown = await dispatchService.sweepReadyOrdersForDispatch({
        minAgeSeconds: 0,
        limit: 25,
      });
      expect(duringCooldown.offersCreated).toBe(0);

      // After 60s cooldown, recovery sweep picks up the order and offers Rider A
      await db.query(
        `UPDATE dispatch_offers SET responded_at = NOW() - INTERVAL '65 seconds' WHERE id = $1`,
        [first.offer.id]
      );
      const afterCooldown = await dispatchService.sweepReadyOrdersForDispatch({
        minAgeSeconds: 0,
        limit: 25,
      });
      expect(afterCooldown.offersCreated).toBe(1);
      const pending = await db.query(
        `SELECT rider_id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
        [fx.orderId]
      );
      expect(pending.rowCount).toBe(1);
      expect(pending.rows[0].rider_id).toBe(fx.riderAId);
    } finally {
      await db.query(
        `UPDATE orders SET status = 'CANCELLED', version = version + 1 WHERE id = $1 AND status IN ('READY_FOR_PICKUP', 'DISPATCHING')`,
        [fx.orderId]
      );
      await db.query(`UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = $1`, [
        fx.riderAId,
      ]);
      await request(app)
        .patch('/api/restaurants/me/status')
        .set('Authorization', `Bearer ${fx.restToken}`)
        .send({ isOpen: false })
        .catch(() => {});
    }
  });
});
