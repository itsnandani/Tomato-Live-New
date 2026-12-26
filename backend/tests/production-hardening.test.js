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
});
