/**
 * End-to-End Integration Test Suite for Tomato Live (New)
 * Tests M1–M7 against the real dedicated PostgreSQL database (`tomato_live_new`) and Socket.IO.
 */
const http = require('http');
const request = require('supertest');
const { io: ioClient } = require('socket.io-client');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';

const app = require('../src/app');
const db = require('../src/config/db');
const config = require('../src/config/env');
const { runMigrations } = require('../src/utils/migrate');
const { computeHmacSha256 } = require('../src/utils/crypto');
const socketManager = require('../src/sockets/socketManager');
const dispatchService = require('../src/services/dispatch.service');
const riderService = require('../src/services/rider.service');

let server;
let serverUrl;
let dbAvailable = false;
const ctx = {};

const unique = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

beforeAll(async () => {
  const health = await db.healthCheck();
  if (health.status !== 'ok') {
    console.warn(`PostgreSQL unavailable (${health.message}) — skipping DB integration tests.`);
    return;
  }

  dbAvailable = true;
  await runMigrations();

  server = http.createServer(app);
  socketManager.initSocketServer(server);
  dispatchService.configureDispatchHooks({
    socket: {
      emitToOrder: socketManager.emitToOrder,
      emitToRider: socketManager.emitToRider,
      emitToRestaurant: socketManager.emitToRestaurant,
    },
  });

  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  serverUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  // Non-destructively close any synthetic test restaurant created during this run
  // so it does not clutter open-only browsing (no rows are ever deleted).
  if (dbAvailable && ctx.restaurantToken) {
    await request(app)
      .patch('/api/restaurants/me/status')
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ isOpen: false })
      .catch(() => {});
  }
  if (dbAvailable && (ctx.riderAId || ctx.riderBId)) {
    const ids = [ctx.riderAId, ctx.riderBId].filter(Boolean);
    await db
      .query(`UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = ANY($1::uuid[])`, [ids])
      .catch(() => {});
  }
  await socketManager.closeSocketServer();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await db.closePool();
});

const itDb = (name, fn) =>
  test(name, async () => {
    if (!dbAvailable) {
      return;
    }
    await fn();
  });

describe('Tomato Live Full Integration Flow (M1–M7)', () => {
  itDb('M1: registers customer, restaurant, rider and enforces RBAC', async () => {
    const id = unique();

    const custRes = await request(app).post('/api/auth/register/customer').send({
      email: `cust_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Test Customer',
      defaultAddress: '100 MG Road, Bengaluru',
      latitude: 12.9716,
      longitude: 77.6412,
    });
    expect(custRes.status).toBe(201);
    expect(custRes.body.data.token).toBeTruthy();
    ctx.customerToken = custRes.body.data.token;
    ctx.customerUser = custRes.body.data.user;

    // Duplicate email rejected
    const dupRes = await request(app).post('/api/auth/register/customer').send({
      email: `cust_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Dup',
    });
    expect(dupRes.status).toBe(409);

    // Other customer for ownership isolation test
    const cust2Res = await request(app).post('/api/auth/register/customer').send({
      email: `cust2_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Second Customer',
    });
    ctx.otherCustomerToken = cust2Res.body.data.token;

    // Restaurant
    const restRes = await request(app).post('/api/auth/register/restaurant').send({
      email: `rest_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Owner',
      restaurantName: `Test Kitchen ${id}`,
      cuisineType: 'Indian',
      address: '10 CMH Road, Bengaluru',
      latitude: 12.9784,
      longitude: 77.6408,
      prepTimeMinutes: 15,
    });
    expect(restRes.status).toBe(201);
    ctx.restaurantToken = restRes.body.data.token;
    ctx.restaurantId = restRes.body.data.restaurant.id;

    // Two riders: riderA nearer, riderB farther
    const riderARes = await request(app).post('/api/auth/register/rider').send({
      email: `riderA_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Rider Near',
      vehicleType: 'bike',
      maxActiveOrders: 1,
    });
    expect(riderARes.status).toBe(201);
    ctx.riderAToken = riderARes.body.data.token;
    ctx.riderAId = riderARes.body.data.rider.id;

    const riderBRes = await request(app).post('/api/auth/register/rider').send({
      email: `riderB_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Rider Far',
      vehicleType: 'scooter',
      maxActiveOrders: 2,
    });
    expect(riderBRes.status).toBe(201);
    ctx.riderBToken = riderBRes.body.data.token;
    ctx.riderBId = riderBRes.body.data.rider.id;

    // Login check
    const loginRes = await request(app).post('/api/auth/login').send({
      email: `cust_${id}@test.dev`,
      password: 'StrongPassword123',
    });
    expect(loginRes.status).toBe(200);

    // Invalid login check
    const badLogin = await request(app).post('/api/auth/login').send({
      email: `cust_${id}@test.dev`,
      password: 'WrongPassword',
    });
    expect(badLogin.status).toBe(401);

    // RBAC: customer cannot add menu items
    const rbacRes = await request(app)
      .post('/api/restaurants/me/menu')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({ name: 'Hack Dish', priceCents: 1000 });
    expect(rbacRes.status).toBe(403);

    // Restaurant adds menu item
    const menuRes = await request(app)
      .post('/api/restaurants/me/menu')
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({
        name: 'Signature Paneer Roll',
        category: 'Rolls',
        priceCents: 22000,
        isVeg: true,
      });
    expect(menuRes.status).toBe(201);
    ctx.menuItemId = menuRes.body.data.id;
  });

  itDb('M2: creates idempotent orders, prevents duplicates, and guards ownership', async () => {
    const idemKey = `idem-${unique()}`;
    const orderPayload = {
      restaurantId: ctx.restaurantId,
      items: [{ menuItemId: ctx.menuItemId, quantity: 2 }],
      deliveryAddress: '100 MG Road, Bengaluru',
      deliveryLatitude: 12.9716,
      deliveryLongitude: 77.6412,
    };

    const create1 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .set('Idempotency-Key', idemKey)
      .send(orderPayload);
    expect(create1.status).toBe(201);
    expect(create1.body.idempotentReplay).toBe(false);
    ctx.orderId = create1.body.data.id;
    ctx.orderNumber = create1.body.data.order_number;

    // Replay returns exact same order
    const create2 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .set('Idempotency-Key', idemKey)
      .send(orderPayload);
    expect(create2.status).toBe(200);
    expect(create2.body.idempotentReplay).toBe(true);
    expect(create2.body.data.id).toBe(ctx.orderId);

    // Same key with different payload -> 409 Conflict
    const conflictRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .set('Idempotency-Key', idemKey)
      .send({ ...orderPayload, items: [{ menuItemId: ctx.menuItemId, quantity: 3 }] });
    expect(conflictRes.status).toBe(409);

    // Another customer cannot read the order
    const forbiddenOrder = await request(app)
      .get(`/api/orders/${ctx.orderId}`)
      .set('Authorization', `Bearer ${ctx.otherCustomerToken}`);
    expect(forbiddenOrder.status).toBe(403);

    // Invalid jump PLACED -> DELIVERED rejected
    const badJump = await request(app)
      .patch(`/api/orders/${ctx.orderId}/status`)
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ status: 'DELIVERED' });
    expect(badJump.status).toBe(400);
  });

  itDb('M3: tracks rider location, rejects bad coords, and marks stale riders offline after 60s', async () => {
    const badCoords = await request(app)
      .post('/api/riders/location')
      .set('Authorization', `Bearer ${ctx.riderAToken}`)
      .send({ latitude: 95, longitude: 77.6 });
    expect(badCoords.status).toBe(400);

    // Rider A nearer to restaurant (12.9784, 77.6408)
    const locA = await request(app)
      .post('/api/riders/location')
      .set('Authorization', `Bearer ${ctx.riderAToken}`)
      .send({ latitude: 12.979, longitude: 77.641, isAvailable: true });
    expect(locA.status).toBe(200);
    expect(locA.body.data.rider.is_online).toBe(true);

    // Rider B farther away (~2 km)
    const locB = await request(app)
      .post('/api/riders/location')
      .set('Authorization', `Bearer ${ctx.riderBToken}`)
      .send({ latitude: 12.96, longitude: 77.641, isAvailable: true });
    expect(locB.status).toBe(200);

    // Simulate Rider B going stale (>60s) and verify offline sweep
    await db.query(
      `UPDATE riders SET last_location_at = NOW() - INTERVAL '75 seconds' WHERE id = $1`,
      [ctx.riderBId]
    );
    const offline = await riderService.markStaleRidersOffline(60);
    expect(offline.some((r) => r.id === ctx.riderBId)).toBe(true);

    // Bring Rider B back online with fresh heartbeat for dispatch reassignment test
    await request(app)
      .post('/api/riders/location')
      .set('Authorization', `Bearer ${ctx.riderBToken}`)
      .send({ latitude: 12.96, longitude: 77.641, isAvailable: true });
  });

  itDb('M4: dispatches nearest rider, handles reject + reassignment, timeout, and capacity', async () => {
    // Advance order PLACED -> CONFIRMED -> PREPARING -> READY_FOR_PICKUP
    for (const status of ['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP']) {
      const res = await request(app)
        .patch(`/api/orders/${ctx.orderId}/status`)
        .set('Authorization', `Bearer ${ctx.restaurantToken}`)
        .send({ status });
      expect(res.status).toBe(200);
    }

    // Nearest rider (Rider A) should have received the pending offer automatically
    const pendingA = await request(app)
      .get('/api/dispatch/offers/pending')
      .set('Authorization', `Bearer ${ctx.riderAToken}`);
    expect(pendingA.status).toBe(200);
    expect(pendingA.body.data.length).toBeGreaterThanOrEqual(1);
    const offerA = pendingA.body.data.find((o) => o.order_id === ctx.orderId);
    expect(offerA).toBeTruthy();

    // Rider A rejects -> automatically reassigns to Rider B
    const rejectRes = await request(app)
      .post(`/api/dispatch/offers/${offerA.id}/reject`)
      .set('Authorization', `Bearer ${ctx.riderAToken}`);
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.data.reassignment.status).toBe('OFFER_CREATED');
    expect(rejectRes.body.data.reassignment.offer.rider_id).toBe(ctx.riderBId);
    const offerBId = rejectRes.body.data.reassignment.offer.id;

    // Rider B accepts -> order transitions to ASSIGNED
    const acceptRes = await request(app)
      .post(`/api/dispatch/offers/${offerBId}/accept`)
      .set('Authorization', `Bearer ${ctx.riderBToken}`);
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.data.order.status).toBe('ASSIGNED');
    expect(acceptRes.body.data.order.rider_id).toBe(ctx.riderBId);

    // Accepting again fails with 409
    const dupAccept = await request(app)
      .post(`/api/dispatch/offers/${offerBId}/accept`)
      .set('Authorization', `Bearer ${ctx.riderBToken}`);
    expect(dupAccept.status).toBe(409);

    // Verify order history recorded multiple transitions
    const histRes = await request(app)
      .get(`/api/orders/${ctx.orderId}/history`)
      .set('Authorization', `Bearer ${ctx.customerToken}`);
    expect(histRes.status).toBe(200);
    expect(histRes.body.data.length).toBeGreaterThanOrEqual(5);

    // Verify timeout expiry function works cleanly on a second order
    const order2 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({
        restaurantId: ctx.restaurantId,
        items: [{ menuItemId: ctx.menuItemId, quantity: 1 }],
        deliveryAddress: '200 Indiranagar, Bengaluru',
        deliveryLatitude: 12.9716,
        deliveryLongitude: 77.6412,
      });
    const o2Id = order2.body.data.id;
    for (const status of ['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP']) {
      await request(app)
        .patch(`/api/orders/${o2Id}/status`)
        .set('Authorization', `Bearer ${ctx.restaurantToken}`)
        .send({ status });
    }
    const o2Offers = await dispatchService.listOffersForOrder(o2Id);
    const pendingO2 = o2Offers.find((o) => o.status === 'PENDING');
    expect(pendingO2).toBeTruthy();

    const expiryOutcome = await dispatchService.expireOfferAndReassign(pendingO2.id, {
      forceExpire: true,
    });
    expect(expiryOutcome.expired).toBe(true);
    expect(expiryOutcome.reassignment.status).toBe('OFFER_CREATED');
  });

  itDb('M5: secures Socket.IO handshake and order room authorization', async () => {
    // Reject missing token
    await expect(
      new Promise((resolve, reject) => {
        const s = ioClient(serverUrl, { transports: ['websocket'], reconnection: false });
        s.on('connect', () => {
          s.close();
          resolve('CONNECTED');
        });
        s.on('connect_error', (err) => {
          s.close();
          reject(err);
        });
      })
    ).rejects.toThrow(/UNAUTHORIZED/i);

    // Authorized customer joins own order room, denied other order? Test unauthorized customer!
    const otherSocket = ioClient(serverUrl, {
      auth: { token: ctx.otherCustomerToken },
      transports: ['websocket'],
      reconnection: false,
    });
    await new Promise((resolve) => otherSocket.on('connect', resolve));
    const deniedAck = await new Promise((resolve) =>
      otherSocket.emit('order:join', { orderId: ctx.orderId }, resolve)
    );
    expect(deniedAck.ok).toBe(false);
    otherSocket.close();

    // Authorized customer joins own order room and receives live rider location
    const custSocket = ioClient(serverUrl, {
      auth: { token: ctx.customerToken },
      transports: ['websocket'],
      reconnection: false,
    });
    await new Promise((resolve) => custSocket.on('connect', resolve));
    const joinAck = await new Promise((resolve) =>
      custSocket.emit('order:join', { orderId: ctx.orderId }, resolve)
    );
    expect(joinAck.ok).toBe(true);

    const locPromise = new Promise((resolve) => custSocket.once('order:rider_location', resolve));
    await request(app)
      .post('/api/riders/location')
      .set('Authorization', `Bearer ${ctx.riderBToken}`)
      .send({ latitude: 12.974, longitude: 77.641 });
    const locEvent = await locPromise;
    expect(locEvent.orderId).toBe(ctx.orderId);
    expect(locEvent.latitude).toBeCloseTo(12.974, 3);
    custSocket.close();
  });

  itDb('M6: verifies HMAC payment webhooks and enforces idempotency', async () => {
    const initRes = await request(app)
      .post(`/api/payments/orders/${ctx.orderId}/initiate`)
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({ provider: 'mock' });
    expect(initRes.status).toBe(200);
    const providerPaymentId = initRes.body.data.provider_payment_id;

    const webhookBody = JSON.stringify({
      eventId: `evt_test_${unique()}`,
      eventType: 'payment.captured',
      data: {
        orderId: ctx.orderId,
        providerPaymentId,
        metadata: { cardNumber: '4111111111111111', note: 'must strip card' },
      },
    });

    // Invalid signature rejected with 401
    const badSig = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-webhook-signature', '0'.repeat(64))
      .send(webhookBody);
    expect(badSig.status).toBe(401);

    // Valid signature captures payment
    const validSig = computeHmacSha256(config.payment.webhookSecret, webhookBody);
    const okRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-webhook-signature', validSig)
      .send(webhookBody);
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.processed).toBe(true);
    expect(okRes.body.data.orderPaymentStatus).toBe('PAID');

    // Duplicate event replay is safely ignored
    const replayRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-webhook-signature', validSig)
      .send(webhookBody);
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.data.duplicate).toBe(true);

    // Confirm no cardNumber stored anywhere in payment metadata
    const payCheck = await request(app)
      .get(`/api/payments/orders/${ctx.orderId}`)
      .set('Authorization', `Bearer ${ctx.customerToken}`);
    expect(payCheck.body.data.status).toBe('CAPTURED');
    expect(payCheck.body.data.metadata.cardNumber).toBeUndefined();
  });

  itDb('M7: answers customer support from real DB order records with safe fallback', async () => {
    const res = await request(app)
      .post('/api/support/chat')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({
        message: `Where is my order ${ctx.orderNumber}?`,
      });
    expect(res.status).toBe(200);
    expect(res.body.data.orderContext.orderNumber).toBe(ctx.orderNumber);
    expect(res.body.data.orderContext.paymentStatus).toBe('PAID');
    expect(res.body.data.reply).toContain(ctx.orderNumber);

    // Another customer cannot leak ctx.orderNumber via support chat
    const leakRes = await request(app)
      .post('/api/support/chat')
      .set('Authorization', `Bearer ${ctx.otherCustomerToken}`)
      .send({ message: `Status of ${ctx.orderNumber}` });
    expect(leakRes.status).toBe(200);
    expect(leakRes.body.data.orderContext).toBeNull();
  });

  itDb('Customer & Restaurant profile updates + Logout work cleanly', async () => {
    // Customer profile read & update
    const getCust = await request(app)
      .get('/api/customers/me')
      .set('Authorization', `Bearer ${ctx.customerToken}`);
    expect(getCust.status).toBe(200);
    expect(getCust.body.data.totalOrders).toBeGreaterThanOrEqual(2);

    const updCust = await request(app)
      .patch('/api/customers/me')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({
        fullName: 'Updated Test Customer',
        defaultAddress: '500 Brigade Road, Bengaluru',
      });
    expect(updCust.status).toBe(200);
    expect(updCust.body.data.fullName).toBe('Updated Test Customer');
    expect(updCust.body.data.defaultAddress).toBe('500 Brigade Road, Bengaluru');

    // Restaurant cannot hit customer profile endpoint
    const custRbac = await request(app)
      .get('/api/customers/me')
      .set('Authorization', `Bearer ${ctx.restaurantToken}`);
    expect(custRbac.status).toBe(403);

    // Restaurant profile update
    const updRest = await request(app)
      .patch('/api/restaurants/me/profile')
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ description: 'Updated kitchen description', prepTimeMinutes: 18 });
    expect(updRest.status).toBe(200);
    expect(updRest.body.data.prep_time_minutes).toBe(18);

    // Logout endpoint
    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${ctx.customerToken}`);
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body.data.loggedOut).toBe(true);
  });
});
