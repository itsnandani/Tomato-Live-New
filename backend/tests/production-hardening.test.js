/**
 * Production Hardening Tests
 * Covers:
 * - Redis-backed shared rate limiting (Lua script on local Redis when reachable + graceful memory fallback)
 * - Login brute-force limiter (429 LOGIN_RATE_LIMITED, skipSuccessfulRequests)
 * - Multi-instance SSE Redis Pub/Sub fan-out & self-echo suppression
 * - Socket.IO Redis adapter idempotency & graceful fallback
 * - BullMQ/Redis subsystem startup recovery (ensureRedisSubsystems idempotency & retry after outage)
 * - Razorpay order creation (strict 503 when unset, Basic Auth, paise, no secret leak, 502 on error)
 * - Native Razorpay webhook normalization & real PostgreSQL HMAC-verified processing + idempotency
 */
const { EventEmitter } = require('events');
const http = require('http');
const { execFileSync } = require('child_process');
const express = require('express');
const request = require('supertest');
const IORedis = require('ioredis');

const config = require('../src/config/env');
const db = require('../src/config/db');
const { computeHmacSha256 } = require('../src/utils/crypto');
const {
  RedisRateLimitStore,
  createAuthLoginLimiter,
} = require('../src/middleware/rateLimiters');
const orderStream = require('../src/sockets/orderStream');
const socketManager = require('../src/sockets/socketManager');
const { ensureRedisSubsystems } = require('../src/server');
const paymentService = require('../src/services/payment.service');

function probeLocalRedis() {
  if (!config.redis.enabled) return false;
  try {
    const parsed = new URL(config.redis.url);
    if (!['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)) return false;
    const port = Number(parsed.port || 6379);
    const script =
      "const net=require('net');" +
      `const s=net.connect({host:${JSON.stringify(parsed.hostname)},port:${port}});` +
      'const done=(ok)=>{s.destroy();process.exit(ok?0:1);};' +
      's.setTimeout(500,()=>done(false));' +
      "s.on('connect',()=>done(true));" +
      "s.on('error',()=>done(false));";
    execFileSync(process.execPath, ['-e', script], { stdio: 'ignore', timeout: 1500 });
    return true;
  } catch {
    return false;
  }
}

function createFakePubSubPair() {
  const bus = new EventEmitter();
  const createClient = () => {
    const emitter = new EventEmitter();
    emitter.subscribed = [];
    emitter.subscribe = async (channel, cb) => {
      emitter.subscribed.push(channel);
      bus.on(channel, (msg) => emitter.emit('message', channel, msg));
      if (typeof cb === 'function') cb(null, emitter.subscribed.length);
    };
    emitter.psubscribe = async (pattern, cb) => {
      emitter.subscribed.push(pattern);
      if (typeof cb === 'function') cb(null, emitter.subscribed.length);
    };
    emitter.punsubscribe = async (pattern, cb) => {
      emitter.subscribed = emitter.subscribed.filter((c) => c !== pattern);
      if (typeof cb === 'function') cb(null, emitter.subscribed.length);
    };
    emitter.unsubscribe = async (channel, cb) => {
      emitter.subscribed = emitter.subscribed.filter((c) => c !== channel);
      if (typeof cb === 'function') cb(null, emitter.subscribed.length);
    };
    emitter.publish = async (channel, msg) => {
      bus.emit(channel, msg);
      return 1;
    };
    emitter.quit = async () => 'OK';
    emitter.disconnect = () => {};
    emitter.duplicate = () => createClient();
    return emitter;
  };
  return { pub: createClient(), sub: createClient() };
}

function createFakeSseResponse() {
  const frames = [];
  return {
    frames,
    writableEnded: false,
    destroyed: false,
    write(chunk) {
      frames.push(String(chunk));
    },
    end() {
      this.writableEnded = true;
    },
  };
}

const redisReachable = probeLocalRedis();
const itRedis = redisReachable ? it : it.skip;
let localRedis = null;
let dbAvailable = false;
const itDb = () => (dbAvailable ? it : it.skip);

beforeAll(async () => {
  if (redisReachable) {
    localRedis = new IORedis(config.redis.url, { maxRetriesPerRequest: 1 });
    await localRedis.ping();
  }
  try {
    await db.query('SELECT 1');
    dbAvailable = true;
  } catch {
    dbAvailable = false;
  }
});

afterEach(async () => {
  await orderStream.closeRedisPubSub();
  orderStream.closeAllStreams();
});

afterAll(async () => {
  await socketManager.closeSocketServer();
  if (localRedis) {
    await localRedis.quit().catch(() => localRedis.disconnect());
  }
  await db.closePool().catch(() => {});
});

describe('RedisRateLimitStore & login brute-force protection', () => {
  it('falls back gracefully to bounded in-memory hits when Redis is unavailable', async () => {
    const store = new RedisRateLimitStore({
      prefix: 'rl:test:mem:',
      windowMs: 60_000,
      getClient: () => null,
    });
    const r1 = await store.increment('k1');
    const r2 = await store.increment('k1');
    expect(r1.totalHits).toBe(1);
    expect(r2.totalHits).toBe(2);
    expect(store.lastBackend).toBe('memory');

    await store.decrement('k1');
    const r3 = await store.increment('k1');
    expect(r3.totalHits).toBe(2);

    await store.resetKey('k1');
    const r4 = await store.increment('k1');
    expect(r4.totalHits).toBe(1);
  });

  it('falls back to memory when Redis eval throws an error', async () => {
    const brokenClient = {
      eval: async () => {
        throw new Error('READONLY You can not write against a read only replica');
      },
      decr: async () => {
        throw new Error('offline');
      },
      del: async () => {
        throw new Error('offline');
      },
    };
    const store = new RedisRateLimitStore({
      prefix: 'rl:test:err:',
      windowMs: 60_000,
      getClient: () => brokenClient,
    });
    const res = await store.increment('user1');
    expect(res.totalHits).toBe(1);
    expect(store.lastBackend).toBe('memory');
  });

  it('blocks repeated failed login attempts with 429 LOGIN_RATE_LIMITED and ignores successes', async () => {
    const testApp = express();
    testApp.use(express.json());
    testApp.post(
      '/login',
      createAuthLoginLimiter({ max: 2, windowMs: 60_000, getClient: () => null }),
      (req, res) => {
        if (req.body.password === 'correct') return res.json({ ok: true });
        return res.status(401).json({ ok: false });
      }
    );

    // Successful logins must not exhaust brute-force quota
    expect((await request(testApp).post('/login').send({ email: 'a@test.com', password: 'correct' })).status).toBe(200);
    expect((await request(testApp).post('/login').send({ email: 'a@test.com', password: 'correct' })).status).toBe(200);

    // Different email on same IP keeps isolated bucket
    expect((await request(testApp).post('/login').send({ email: 'a@test.com', password: 'wrong' })).status).toBe(401);
    expect((await request(testApp).post('/login').send({ email: 'a@test.com', password: 'wrong' })).status).toBe(401);

    const blocked = await request(testApp).post('/login').send({ email: 'a@test.com', password: 'wrong' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('LOGIN_RATE_LIMITED');

    const otherEmail = await request(testApp).post('/login').send({ email: 'b@test.com', password: 'wrong' });
    expect(otherEmail.status).toBe(401);
  });

  it('keeps strict default rate-limit thresholds in config', () => {
    expect(config.rateLimit.apiMax).toBe(500);
    expect(config.rateLimit.registerMax).toBe(20);
    expect(config.rateLimit.loginMax).toBe(10);
    expect(config.rateLimit.windowMs).toBe(15 * 60 * 1000);
  });

  itRedis('executes atomic Lua INCR+PEXPIRE+PTTL script against real local Redis', async () => {
    const prefix = `rl:jest:${Date.now()}:`;
    const key = 'ip:email';
    const store = new RedisRateLimitStore({
      prefix,
      windowMs: 30_000,
      getClient: () => localRedis,
    });

    try {
      const h1 = await store.increment(key);
      const h2 = await store.increment(key);
      expect(h1.totalHits).toBe(1);
      expect(h2.totalHits).toBe(2);
      expect(store.lastBackend).toBe('redis');
      const ttl = await localRedis.pttl(`${prefix}${key}`);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(30_000);
    } finally {
      await store.resetKey(key);
    }
  });
});

describe('Multi-instance SSE Redis Pub/Sub', () => {
  it('fans out events from a remote instance and suppresses self-echoes', async () => {
    const pair = createFakePubSubPair();
    const attached = await orderStream.initRedisPubSub({
      clientsFactory: async () => pair,
      customInstanceId: 'inst-local',
    });
    expect(attached).toBe(true);
    expect(orderStream.isPubSubActive()).toBe(true);

    const res = createFakeSseResponse();
    orderStream.addSubscriber('ord-1', res);

    // Self-echo should NOT deliver a second copy
    await pair.pub.publish(
      orderStream.SSE_CHANNEL,
      JSON.stringify({
        instanceId: 'inst-local',
        orderId: 'ord-1',
        event: 'order:status_changed',
        payload: { status: 'CONFIRMED' },
      })
    );
    expect(res.frames.length).toBe(0);

    // Event from another replica MUST be delivered
    await pair.pub.publish(
      orderStream.SSE_CHANNEL,
      JSON.stringify({
        instanceId: 'inst-remote',
        orderId: 'ord-1',
        event: 'order:status_changed',
        payload: { status: 'PREPARING' },
      })
    );
    expect(res.frames.length).toBe(1);
    expect(res.frames[0]).toContain('event: order:status_changed');
    expect(res.frames[0]).toContain('"status":"PREPARING"');
  });

  it('degrades cleanly to local delivery when Redis Pub/Sub is unavailable', async () => {
    const attached = await orderStream.initRedisPubSub({ clientsFactory: async () => null });
    expect(attached).toBe(false);
    expect(orderStream.isPubSubActive()).toBe(false);

    const res = createFakeSseResponse();
    orderStream.addSubscriber('ord-local', res);
    const sent = orderStream.publishOrderEvent('ord-local', 'order:eta_updated', { orderId: 'ord-local', eta: 10 });
    expect(sent).toBe(1);
    expect(res.frames.length).toBe(1);
  });
});

describe('Socket.IO Redis adapter & BullMQ startup recovery', () => {
  it('attaches Redis adapter safely only when pub/sub clients succeed and stays idempotent', async () => {
    const server = http.createServer();
    socketManager.initSocketServer(server);

    const skipped = await socketManager.attachRedisAdapter({ clientsFactory: async () => null });
    expect(skipped).toBe(false);
    expect(socketManager.isRedisAdapterAttached()).toBe(false);

    const pair = createFakePubSubPair();
    const ok1 = await socketManager.attachRedisAdapter({ clientsFactory: async () => pair });
    const ok2 = await socketManager.attachRedisAdapter({
      clientsFactory: async () => {
        throw new Error('should not be called twice');
      },
    });
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(socketManager.isRedisAdapterAttached()).toBe(true);

    await socketManager.closeSocketServer();
    expect(socketManager.isRedisAdapterAttached()).toBe(false);
    server.close();
  });

  it('recovers BullMQ worker, schedulers, adapter, and SSE when Redis transitions unavailable -> ready', async () => {
    let available = false;
    const calls = { worker: 0, sched: 0, adapter: 0, sse: 0 };
    const deps = {
      isAvailable: () => available,
      startWorker: () => { calls.worker += 1; },
      scheduleJobs: async () => { calls.sched += 1; },
      attachAdapter: async () => { calls.adapter += 1; },
      initSsePubSub: async () => { calls.sse += 1; },
    };

    // Outage at startup: no subsystems started
    expect(await ensureRedisSubsystems(deps)).toBe(false);
    expect(calls).toEqual({ worker: 0, sched: 0, adapter: 0, sse: 0 });

    // Redis becomes ready: concurrent triggers coalesce through single promise lock
    available = true;
    const [r1, r2] = await Promise.all([ensureRedisSubsystems(deps), ensureRedisSubsystems(deps)]);
    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(calls).toEqual({ worker: 1, sched: 1, adapter: 1, sse: 1 });
  });
});

describe('Razorpay payment integration & webhook normalization', () => {
  const originalRazorpay = { ...config.payment.razorpay };

  afterEach(() => {
    Object.assign(config.payment.razorpay, originalRazorpay);
  });

  it('strictly returns 503 RAZORPAY_NOT_CONFIGURED when credentials are missing', async () => {
    config.payment.razorpay.keyId = '';
    config.payment.razorpay.keySecret = '';
    expect(paymentService.isRazorpayConfigured()).toBe(false);

    await expect(
      paymentService.createRazorpayOrder({ amountCents: 25000, currency: 'INR', receipt: 'TML-TEST' })
    ).rejects.toMatchObject({ statusCode: 503, code: 'RAZORPAY_NOT_CONFIGURED' });
  });

  it('creates a Razorpay order with Basic Auth, paise amount, and never leaks keySecret', async () => {
    config.payment.razorpay.keyId = 'rzp_test_key_123';
    config.payment.razorpay.keySecret = 'super_secret_do_not_leak';
    config.payment.razorpay.apiBaseUrl = 'https://api.razorpay.com/v1';

    let captured = null;
    const mockFetch = async (url, init) => {
      captured = { url, init, body: JSON.parse(init.body) };
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'order_TestRzp123', status: 'created', amount: 19750, currency: 'INR' }),
      };
    };

    const order = await paymentService.createRazorpayOrder({
      amountCents: 19750,
      currency: 'INR',
      receipt: 'TML-RZP-1',
      notes: { orderId: '00000000-0000-4000-8000-000000000001' },
      fetchFn: mockFetch,
    });

    expect(order.id).toBe('order_TestRzp123');
    expect(captured.url).toBe('https://api.razorpay.com/v1/orders');
    expect(captured.body.amount).toBe(19750);
    expect(captured.body.currency).toBe('INR');
    const expectedAuth = `Basic ${Buffer.from('rzp_test_key_123:super_secret_do_not_leak').toString('base64')}`;
    expect(captured.init.headers.Authorization).toBe(expectedAuth);
    expect(JSON.stringify(order)).not.toContain('super_secret_do_not_leak');
  });

  it('throws 502 RAZORPAY_API_ERROR on gateway failure without exposing secrets', async () => {
    config.payment.razorpay.keyId = 'rzp_test_key_123';
    config.payment.razorpay.keySecret = 'super_secret_do_not_leak';
    const failFetch = async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: { description: 'BAD_REQUEST_ERROR' } }),
    });

    await expect(
      paymentService.createRazorpayOrder({ amountCents: 5000, currency: 'INR', receipt: 'R1', fetchFn: failFetch })
    ).rejects.toMatchObject({ statusCode: 502, code: 'RAZORPAY_API_ERROR' });
  });

  it('normalizes native Razorpay payment and refund webhooks accurately', () => {
    const paymentNorm = paymentService.normalizeIncomingWebhookPayload(
      'razorpay',
      {
        event: 'order.paid',
        payload: {
          payment: {
            entity: {
              id: 'pay_abc',
              order_id: 'order_xyz',
              amount: 19750,
              currency: 'INR',
              notes: { orderId: '11111111-1111-4111-8111-111111111111' },
            },
          },
        },
      },
      'evt_hdr_001'
    );
    expect(paymentNorm.eventId).toBe('evt_hdr_001');
    expect(paymentNorm.eventType).toBe('payment.captured');
    expect(paymentNorm.data.providerPaymentId).toBe('order_xyz');
    expect(paymentNorm.data.amountCents).toBe(19750);

    const refundNorm = paymentService.normalizeIncomingWebhookPayload(
      'razorpay',
      {
        event: 'refund.processed',
        payload: {
          refund: {
            entity: {
              id: 'rfnd_123',
              payment_id: 'pay_abc',
              amount: 19750,
              currency: 'INR',
              notes: { orderId: '11111111-1111-4111-8111-111111111111' },
            },
          },
        },
      }
    );
    expect(refundNorm.eventType).toBe('payment.refunded');
    expect(refundNorm.data.providerPaymentId).toBeUndefined();
    expect(refundNorm.data.orderId).toBe('11111111-1111-4111-8111-111111111111');
  });

  test('native Razorpay webhook verifies dedicated secret, transitions order to PAID, and stays idempotent', async () => {
    if (!dbAvailable) return;

    const secret = 'rzp_whsec_test_isolated_987';
    config.payment.razorpay.webhookSecret = secret;
    const tag = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    let userId;
    let customerId;
    let restUserId;
    let restaurantId;
    let orderId;
    const rzpOrderId = `order_rzp_${tag}`;
    const eventId = `evt_rzp_native_${tag}`;

    try {
      const u1 = await db.query(
        `INSERT INTO users (email, password_hash, full_name, role) VALUES ($1, 'hash', 'Rzp Cust', 'customer') RETURNING id`,
        [`rzp_cust_${tag}@test.local`]
      );
      userId = u1.rows[0].id;
      const c1 = await db.query(
        `INSERT INTO customers (user_id, default_address, latitude, longitude) VALUES ($1, 'Addr', 22.46, 88.17) RETURNING id`,
        [userId]
      );
      customerId = c1.rows[0].id;

      const u2 = await db.query(
        `INSERT INTO users (email, password_hash, full_name, role) VALUES ($1, 'hash', 'Rzp Rest', 'restaurant') RETURNING id`,
        [`rzp_rest_${tag}@test.local`]
      );
      restUserId = u2.rows[0].id;
      const r1 = await db.query(
        `INSERT INTO restaurants (user_id, name, address, latitude, longitude) VALUES ($1, $2, 'Rest Addr', 22.46, 88.17) RETURNING id`,
        [restUserId, `Rzp Rest ${tag}`]
      );
      restaurantId = r1.rows[0].id;

      const o1 = await db.query(
        `INSERT INTO orders (order_number, customer_id, restaurant_id, status, payment_status, subtotal_cents, delivery_fee_cents, tax_cents, total_cents, delivery_address, delivery_latitude, delivery_longitude)
         VALUES ($1, $2, $3, 'PLACED', 'PENDING', 15000, 4000, 750, 19750, 'Addr', 22.46, 88.17)
         RETURNING id`,
        [`TML-RZP-${tag}`, customerId, restaurantId]
      );
      orderId = o1.rows[0].id;

      await db.query(
        `INSERT INTO payments (order_id, provider, provider_payment_id, amount_cents, currency, status, metadata)
         VALUES ($1, 'razorpay', $2, 19750, 'INR', 'PENDING', '{}'::jsonb)`,
        [orderId, rzpOrderId]
      );

      const nativePayload = {
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: `pay_${tag}`,
              order_id: rzpOrderId,
              amount: 19750,
              currency: 'INR',
              notes: { orderId },
            },
          },
        },
      };
      const rawBody = Buffer.from(JSON.stringify(nativePayload), 'utf8');

      // Wrong secret must fail 401
      await expect(
        paymentService.processPaymentWebhook({
          provider: 'razorpay',
          rawBody,
          signatureHeader: computeHmacSha256('wrong_secret', rawBody),
          payload: nativePayload,
          razorpayEventId: eventId,
        })
      ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_WEBHOOK_SIGNATURE' });

      // Valid Razorpay secret transitions to CAPTURED / PAID
      const validSig = computeHmacSha256(secret, rawBody);
      const res1 = await paymentService.processPaymentWebhook({
        provider: 'razorpay',
        rawBody,
        signatureHeader: validSig,
        payload: nativePayload,
        razorpayEventId: eventId,
      });
      expect(res1.processed).toBe(true);
      expect(res1.orderPaymentStatus).toBe('PAID');
      expect(res1.payment.status).toBe('CAPTURED');

      // Duplicate delivery with same eventId must be idempotent
      const res2 = await paymentService.processPaymentWebhook({
        provider: 'razorpay',
        rawBody,
        signatureHeader: validSig,
        payload: nativePayload,
        razorpayEventId: eventId,
      });
      expect(res2.duplicate).toBe(true);
      expect(res2.processed).toBe(false);
    } finally {
      await db.query(`DELETE FROM webhook_events WHERE provider = 'razorpay' AND event_id LIKE $1`, [`%${eventId}%`]).catch(() => {});
      if (orderId) {
        await db.query('DELETE FROM payments WHERE order_id = $1', [orderId]).catch(() => {});
        await db.query('DELETE FROM orders WHERE id = $1', [orderId]).catch(() => {});
      }
      if (restaurantId) await db.query('DELETE FROM restaurants WHERE id = $1', [restaurantId]).catch(() => {});
      if (customerId) await db.query('DELETE FROM customers WHERE id = $1', [customerId]).catch(() => {});
      if (userId) await db.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
      if (restUserId) await db.query('DELETE FROM users WHERE id = $1', [restUserId]).catch(() => {});
    }
  });

  test('end-to-end Razorpay Checkout flow (stub API): config, initiate, verify, fail, capture, duplicate, refund', async () => {
    if (!dbAvailable) return;

    const app = require('../src/app');
    const tag = `rzpe2e_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const stubKeyId = 'rzp_test_stub_key';
    const stubKeySecret = 'rzp_test_stub_secret_never_leak';
    const stubWebhookSecret = 'rzp_test_stub_whsec_never_leak';

    let seenAuth = null;
    let seenBody = null;
    const stubRzpOrderId = `order_stub_${tag}`;
    const stubServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/orders') {
        seenAuth = req.headers.authorization;
        let body = '';
        req.on('data', (chunk) => { body += chunk.toString(); });
        req.on('end', () => {
          seenBody = JSON.parse(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: stubRzpOrderId, status: 'created', amount: seenBody.amount, currency: seenBody.currency }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
    const stubPort = stubServer.address().port;

    config.payment.razorpay.keyId = stubKeyId;
    config.payment.razorpay.keySecret = stubKeySecret;
    config.payment.razorpay.webhookSecret = stubWebhookSecret;
    config.payment.razorpay.apiBaseUrl = `http://127.0.0.1:${stubPort}/v1`;

    let custUserId;
    let restUserId;
    let restaurantId;
    let orderId;
    const failEvt = `evt_fail_${tag}`;
    const capEvt = `evt_cap_${tag}`;
    const refEvt = `evt_ref_${tag}`;

    try {
      const restReg = await request(app).post('/api/auth/register/restaurant').send({
        email: `${tag}_rest@test.local`,
        password: 'StrongPassword123',
        fullName: 'Rzp E2E Rest',
        restaurantName: `Rzp E2E Kitchen ${tag}`,
        address: '10 Test Way',
        latitude: 12.9716,
        longitude: 77.6412,
      });
      restUserId = restReg.body.data.user.id;
      restaurantId = restReg.body.data.restaurant.id;
      const itemRes = await request(app)
        .post('/api/restaurants/me/menu')
        .set('Authorization', `Bearer ${restReg.body.data.token}`)
        .send({ name: 'Rzp Dosa', priceCents: 15000, isVeg: true });

      const custReg = await request(app).post('/api/auth/register/customer').send({
        email: `${tag}_cust@test.local`,
        password: 'StrongPassword123',
        fullName: 'Rzp E2E Cust',
      });
      custUserId = custReg.body.data.user.id;
      const custToken = custReg.body.data.token;

      // 1. Public config never leaks secrets
      const cfgRes = await request(app)
        .get('/api/payments/config')
        .set('Authorization', `Bearer ${custToken}`);
      expect(cfgRes.status).toBe(200);
      expect(cfgRes.body.data.razorpayConfigured).toBe(true);
      expect(cfgRes.body.data.razorpayKeyId).toBe(stubKeyId);
      expect(JSON.stringify(cfgRes.body)).not.toContain(stubKeySecret);
      expect(JSON.stringify(cfgRes.body)).not.toContain(stubWebhookSecret);

      // 2. Create order + initiate Razorpay payment via stub HTTP server
      const ordRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${custToken}`)
        .send({
          restaurantId,
          items: [{ menuItemId: itemRes.body.data.id, quantity: 1 }],
          deliveryAddress: '12 Test Way',
          deliveryLatitude: 12.975,
          deliveryLongitude: 77.645,
        });
      orderId = ordRes.body.data.id;
      const totalCents = Number(ordRes.body.data.total_cents);

      const initRes = await request(app)
        .post(`/api/payments/orders/${orderId}/initiate`)
        .set('Authorization', `Bearer ${custToken}`)
        .send({ provider: 'razorpay' });
      expect(initRes.status).toBe(200);
      expect(initRes.body.data.provider_payment_id).toBe(stubRzpOrderId);
      expect(seenAuth).toBe(`Basic ${Buffer.from(`${stubKeyId}:${stubKeySecret}`).toString('base64')}`);
      expect(seenBody.amount).toBe(totalCents);
      expect(JSON.stringify(initRes.body)).not.toContain(stubKeySecret);

      // 3. Checkout signature verification: reject wrong order ID & tampered signature
      const payId = `pay_stub_${tag}`;
      const goodSig = computeHmacSha256(stubKeySecret, `${stubRzpOrderId}|${payId}`);

      const wrongOrd = await request(app)
        .post(`/api/payments/orders/${orderId}/verify`)
        .set('Authorization', `Bearer ${custToken}`)
        .send({ razorpay_order_id: 'order_wrong_999', razorpay_payment_id: payId, razorpay_signature: goodSig });
      expect(wrongOrd.status).toBe(400);
      expect(wrongOrd.body.error.code).toBe('PAYMENT_ORDER_MISMATCH');

      const badSig = await request(app)
        .post(`/api/payments/orders/${orderId}/verify`)
        .set('Authorization', `Bearer ${custToken}`)
        .send({ razorpay_order_id: stubRzpOrderId, razorpay_payment_id: payId, razorpay_signature: 'a'.repeat(64) });
      expect(badSig.status).toBe(401);
      expect(badSig.body.error.code).toBe('INVALID_PAYMENT_SIGNATURE');

      const okVerify = await request(app)
        .post(`/api/payments/orders/${orderId}/verify`)
        .set('Authorization', `Bearer ${custToken}`)
        .send({ razorpay_order_id: stubRzpOrderId, razorpay_payment_id: payId, razorpay_signature: goodSig });
      expect(okVerify.status).toBe(200);
      expect(okVerify.body.data.verified).toBe(true);
      expect(okVerify.body.data.payment.status).toBe('AUTHORIZED');

      // 4. Webhook: payment.failed -> FAILED
      const failRaw = JSON.stringify({
        event: 'payment.failed',
        payload: { payment: { entity: { id: payId, order_id: stubRzpOrderId, amount: totalCents, currency: 'INR', notes: { orderId } } } },
      });
      const failRes = await request(app)
        .post('/api/payments/webhook/razorpay')
        .set('Content-Type', 'application/json')
        .set('x-razorpay-event-id', failEvt)
        .set('x-razorpay-signature', computeHmacSha256(stubWebhookSecret, failRaw))
        .send(failRaw);
      expect(failRes.status).toBe(200);
      expect(failRes.body.data.orderPaymentStatus).toBe('FAILED');

      // 5. Webhook: payment.captured -> PAID, then duplicate -> duplicate: true
      const capRaw = JSON.stringify({
        event: 'payment.captured',
        payload: { payment: { entity: { id: payId, order_id: stubRzpOrderId, amount: totalCents, currency: 'INR', notes: { orderId } } } },
      });
      const capSig = computeHmacSha256(stubWebhookSecret, capRaw);
      const capRes = await request(app)
        .post('/api/payments/webhook/razorpay')
        .set('Content-Type', 'application/json')
        .set('x-razorpay-event-id', capEvt)
        .set('x-razorpay-signature', capSig)
        .send(capRaw);
      expect(capRes.status).toBe(200);
      expect(capRes.body.data.processed).toBe(true);
      expect(capRes.body.data.orderPaymentStatus).toBe('PAID');

      const dupRes = await request(app)
        .post('/api/payments/webhook/razorpay')
        .set('Content-Type', 'application/json')
        .set('x-razorpay-event-id', capEvt)
        .set('x-razorpay-signature', capSig)
        .send(capRaw);
      expect(dupRes.status).toBe(200);
      expect(dupRes.body.data.duplicate).toBe(true);

      // 6. Webhook: refund.processed -> REFUNDED
      const refRaw = JSON.stringify({
        event: 'refund.processed',
        payload: { refund: { entity: { id: `rfnd_${tag}`, payment_id: payId, amount: totalCents, currency: 'INR', notes: { orderId } } } },
      });
      const refRes = await request(app)
        .post('/api/payments/webhook/razorpay')
        .set('Content-Type', 'application/json')
        .set('x-razorpay-event-id', refEvt)
        .set('x-razorpay-signature', computeHmacSha256(stubWebhookSecret, refRaw))
        .send(refRaw);
      expect(refRes.status).toBe(200);
      expect(refRes.body.data.orderPaymentStatus).toBe('REFUNDED');
    } finally {
      await new Promise((resolve) => stubServer.close(resolve));
      await db.query(`DELETE FROM webhook_events WHERE provider = 'razorpay' AND event_id = ANY($1::text[])`, [[failEvt, capEvt, refEvt]]).catch(() => {});
      if (orderId) {
        await db.query('DELETE FROM order_history WHERE order_id = $1', [orderId]).catch(() => {});
        await db.query('DELETE FROM order_items WHERE order_id = $1', [orderId]).catch(() => {});
        await db.query('DELETE FROM payments WHERE order_id = $1', [orderId]).catch(() => {});
        await db.query('DELETE FROM orders WHERE id = $1', [orderId]).catch(() => {});
      }
      if (restaurantId) {
        await db.query('DELETE FROM menu_items WHERE restaurant_id = $1', [restaurantId]).catch(() => {});
        await db.query('DELETE FROM restaurants WHERE id = $1', [restaurantId]).catch(() => {});
      }
      if (custUserId) await db.query('DELETE FROM customers WHERE user_id = $1', [custUserId]).catch(() => {});
      const uids = [custUserId, restUserId].filter(Boolean);
      if (uids.length) await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [uids]).catch(() => {});
    }
  });

  test('Razorpay safety guards: provider mismatch 409, prod webhook secret 503, prod mock simulation 403, UI AUTHORIZED state', async () => {
    const fs = require('fs');
    const path = require('path');

    // Fix 2: In production Razorpay mode, missing RAZORPAY_WEBHOOK_SECRET fails closed with 503
    const origIsProd = config.isProduction;
    const origProvider = config.payment.provider;
    const origAllowMock = config.payment.allowMockSimulation;
    try {
      config.isProduction = true;
      config.payment.provider = 'razorpay';
      config.payment.allowMockSimulation = true;
      config.payment.razorpay.webhookSecret = '';

      const rawBody = Buffer.from(JSON.stringify({ event: 'payment.captured' }), 'utf8');
      await expect(
        paymentService.processPaymentWebhook({
          provider: 'razorpay',
          rawBody,
          signatureHeader: 'a'.repeat(64),
          payload: { event: 'payment.captured' },
        })
      ).rejects.toMatchObject({ statusCode: 503, code: 'RAZORPAY_WEBHOOK_NOT_CONFIGURED' });

      // Fix 3 (backend): simulateMockWebhook blocked with 403 even if allowMockSimulation=true
      await expect(
        paymentService.simulateMockWebhook(
          '00000000-0000-4000-8000-000000000001',
          { role: 'customer', customerId: '00000000-0000-4000-8000-000000000002' },
          'captured'
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    } finally {
      config.isProduction = origIsProd;
      config.payment.provider = origProvider;
      config.payment.allowMockSimulation = origAllowMock;
    }

    // Fix 3 & 4 (frontend): OrderTracker hides mock buttons in razorpay mode and handles AUTHORIZED state
    const trackerSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/components/OrderTracker.jsx'),
      'utf8'
    );
    expect(trackerSrc).toContain("paymentConfig.allowMockSimulation && paymentConfig.provider !== 'razorpay'");
    expect(trackerSrc).toContain("order.payment_record_status === 'AUTHORIZED'");
    expect(trackerSrc).toContain('Payment authorized — awaiting webhook confirmation.');

    // Fix 1 (real PostgreSQL): initiatePayment rejects switching provider (mock -> razorpay) with 409
    if (!dbAvailable) return;
    const tag = `rzpmis_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let userId;
    let customerId;
    let restUserId;
    let restaurantId;
    let orderId;
    try {
      const u1 = await db.query(
        `INSERT INTO users (email, password_hash, full_name, role) VALUES ($1, 'hash', 'Mis Cust', 'customer') RETURNING id`,
        [`${tag}_c@test.local`]
      );
      userId = u1.rows[0].id;
      const c1 = await db.query(
        `INSERT INTO customers (user_id, default_address, latitude, longitude) VALUES ($1, 'Addr', 22.46, 88.17) RETURNING id`,
        [userId]
      );
      customerId = c1.rows[0].id;
      const u2 = await db.query(
        `INSERT INTO users (email, password_hash, full_name, role) VALUES ($1, 'hash', 'Mis Rest', 'restaurant') RETURNING id`,
        [`${tag}_r@test.local`]
      );
      restUserId = u2.rows[0].id;
      const r1 = await db.query(
        `INSERT INTO restaurants (user_id, name, address, latitude, longitude) VALUES ($1, $2, 'Rest', 22.46, 88.17) RETURNING id`,
        [restUserId, `Mis Rest ${tag}`]
      );
      restaurantId = r1.rows[0].id;
      const o1 = await db.query(
        `INSERT INTO orders (order_number, customer_id, restaurant_id, status, payment_status, subtotal_cents, delivery_fee_cents, tax_cents, total_cents, delivery_address, delivery_latitude, delivery_longitude)
         VALUES ($1, $2, $3, 'PLACED', 'PENDING', 10000, 4000, 500, 14500, 'Addr', 22.46, 88.17) RETURNING id`,
        [`TM-${tag}`, customerId, restaurantId]
      );
      orderId = o1.rows[0].id;

      const user = { role: 'customer', customerId };
      const mockPay = await paymentService.initiatePayment(orderId, user, 'mock');
      expect(mockPay.provider).toBe('mock');

      await expect(paymentService.initiatePayment(orderId, user, 'razorpay')).rejects.toMatchObject({
        statusCode: 409,
        code: 'PAYMENT_PROVIDER_MISMATCH',
      });
    } finally {
      if (orderId) {
        await db.query('DELETE FROM payments WHERE order_id = $1', [orderId]).catch(() => {});
        await db.query('DELETE FROM orders WHERE id = $1', [orderId]).catch(() => {});
      }
      if (restaurantId) await db.query('DELETE FROM restaurants WHERE id = $1', [restaurantId]).catch(() => {});
      if (customerId) await db.query('DELETE FROM customers WHERE id = $1', [customerId]).catch(() => {});
      const uids = [userId, restUserId].filter(Boolean);
      if (uids.length) await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [uids]).catch(() => {});
    }
  });
});
