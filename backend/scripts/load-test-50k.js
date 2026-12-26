#!/usr/bin/env node
/**
 * Tomato Live — Reproducible 50,000 Orders/Day Load Test Harness
 *
 * Benchmarks against an isolated LOCAL PostgreSQL instance (and optional local Redis/BullMQ).
 * Refuses Neon / Render / Vercel / non-local hosts unconditionally via assertSafeDatabaseUrl().
 *
 * Reference traffic math for 50,000 orders/day:
 *   - Sustained daily average: 50,000 / 86,400s  = 0.58 orders/sec
 *   - Peak dinner hour (20%):  10,000 /  3,600s  = 2.78 orders/sec
 *   - 2x dinner surge burst:                     = 5.56 orders/sec
 *
 * Usage:
 *   node scripts/load-test-50k.js --orders=500 --riders=150 --concurrency=15 [--with-redis] [--target-rps=0] [--output=report.json]
 *
 * DISCLAIMER: Running locally measures single-node DB/API correctness and latency.
 * It does NOT certify multi-instance cloud throughput for 50,000 orders/day without
 * running on target production-equivalent infrastructure.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { assertSafeDatabaseUrl, latencyStats } = require('./simulate-dispatch');

function parseArgs(argv) {
  const opts = {
    orders: 500,
    riders: 260,
    restaurants: 10,
    customers: 50,
    capacity: 2,
    concurrency: 15,
    targetRps: 0,
    withRedis: false,
    output: null,
  };
  for (const arg of argv) {
    if (arg === '--with-redis') opts.withRedis = true;
    else if (arg.startsWith('--orders=')) opts.orders = Number(arg.slice(9));
    else if (arg.startsWith('--riders=')) opts.riders = Number(arg.slice(9));
    else if (arg.startsWith('--restaurants=')) opts.restaurants = Number(arg.slice(14));
    else if (arg.startsWith('--customers=')) opts.customers = Number(arg.slice(12));
    else if (arg.startsWith('--capacity=')) opts.capacity = Number(arg.slice(11));
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Number(arg.slice(14));
    else if (arg.startsWith('--target-rps=')) opts.targetRps = Number(arg.slice(13));
    else if (arg.startsWith('--output=')) opts.output = arg.slice(9);
  }
  return opts;
}

function jitter(base, range) {
  return Number((base + (Math.random() - 0.5) * range).toFixed(6));
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

async function apiRequest(baseUrl, method, apiPath, { token, body, headers = {} } = {}) {
  const start = performance.now();
  const res = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const durationMs = performance.now() - start;
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data, durationMs };
}

async function sleep(ms) {
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
  assertSafeDatabaseUrl(process.env.DATABASE_URL);

  process.env.NODE_ENV = 'test';
  process.env.REDIS_ENABLED = opts.withRedis ? 'true' : 'false';

  const db = require('../src/config/db');
  const redis = require('../src/config/redis');
  const dispatchQueue = require('../src/queues/dispatch.queue');
  const dispatchWorker = require('../src/workers/dispatch.worker');
  const dispatchService = require('../src/services/dispatch.service');
  const socketManager = require('../src/sockets/socketManager');
  const { runMigrations } = require('../src/utils/migrate');
  const app = require('../src/app');

  const health = await db.healthCheck();
  if (health.status !== 'ok') {
    throw new Error(`Local PostgreSQL unavailable: ${health.message}`);
  }
  await runMigrations();

  const server = http.createServer(app);
  socketManager.initSocketServer(server);
  dispatchService.configureDispatchHooks({
    queue: {
      scheduleOfferTimeout: dispatchQueue.scheduleOfferTimeout,
      cancelOfferTimeout: dispatchQueue.cancelOfferTimeout,
    },
    socket: {
      emitToOrder: socketManager.emitToOrder,
      emitToRider: socketManager.emitToRider,
      emitToRestaurant: socketManager.emitToRestaurant,
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  if (opts.withRedis) {
    const rUrl = new URL(process.env.REDIS_URL || 'redis://127.0.0.1:6379');
    if (!['localhost', '127.0.0.1', '::1'].includes(rUrl.hostname)) {
      throw new Error(`Refusing non-local REDIS_URL for load test: ${rUrl.hostname}`);
    }
    await redis.initRedis();
    if (redis.isRedisAvailable()) {
      dispatchWorker.startDispatchWorker();
    }
  }

  const runId = `lt50k_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
  const randomPass = () => crypto.randomBytes(16).toString('base64url');
  const startedAt = new Date().toISOString();
  const restaurants = [];
  const riders = [];

  try {
    // 1. Seed isolated actors in local DB
    console.log(`[load-test] Seeding ${opts.restaurants} restaurants, ${opts.customers} customers, ${opts.riders} riders (cap ${opts.capacity})...`);
    const restList = await runPool(
      Array.from({ length: opts.restaurants }, (_, i) => i),
      Math.min(opts.concurrency, opts.restaurants),
      async (i) => {
        const reg = await apiRequest(baseUrl, 'POST', '/api/auth/register/restaurant', {
          body: {
            email: `${runId}_rest_${i}@load.local`,
            password: randomPass(),
            fullName: `Load Rest ${i}`,
            restaurantName: `Load Kitchen ${runId} #${i}`,
            cuisineType: 'North Indian',
            address: `${10 + i} Load Way`,
            latitude: jitter(17.3850, 0.03),
            longitude: jitter(78.4867, 0.03),
            prepTimeMinutes: 15,
          },
        });
        if (!reg.ok) throw new Error(`Restaurant register failed: ${reg.status}`);
        const token = reg.data.data.token;
        const restaurantId = reg.data.data.restaurant.id;
        const item = await apiRequest(baseUrl, 'POST', '/api/restaurants/me/menu', {
          token,
          body: { name: `Load Meal ${i}`, priceCents: 22000, isVeg: true },
        });
        if (!item.ok) throw new Error(`Menu create failed: ${item.status}`);
        return { token, restaurantId, menuItemId: item.data.data.id };
      }
    );
    restaurants.push(...restList);
    console.log(`[load-test] Seeded ${restaurants.length} restaurants. Seeding ${opts.customers} customers...`);

    const customers = await runPool(
      Array.from({ length: opts.customers }, (_, i) => i),
      Math.min(opts.concurrency, opts.customers),
      async (i) => {
        const reg = await apiRequest(baseUrl, 'POST', '/api/auth/register/customer', {
          body: {
            email: `${runId}_cust_${i}@load.local`,
            password: randomPass(),
            fullName: `Load Cust ${i}`,
          },
        });
        if (!reg.ok) throw new Error(`Customer register failed: ${reg.status}`);
        return { token: reg.data.data.token };
      }
    );
    console.log(`[load-test] Seeded ${customers.length} customers. Seeding ${opts.riders} riders...`);

    const riderList = await runPool(
      Array.from({ length: opts.riders }, (_, i) => i),
      opts.concurrency,
      async (i) => {
        const reg = await apiRequest(baseUrl, 'POST', '/api/auth/register/rider', {
          body: {
            email: `${runId}_rider_${i}@load.local`,
            password: randomPass(),
            fullName: `Load Rider ${i}`,
            maxActiveOrders: opts.capacity,
          },
        });
        if (!reg.ok) throw new Error(`Rider register failed: ${reg.status}`);
        const token = reg.data.data.token;
        const riderId = reg.data.data.rider.id;
        await apiRequest(baseUrl, 'POST', `/api/riders/${riderId}/location`, {
          token,
          body: { latitude: jitter(17.3850, 0.04), longitude: jitter(78.4867, 0.04), isAvailable: true },
        });
        return { token, riderId, capacity: opts.capacity };
      }
    );
    riders.push(...riderList);

    const metrics = {
      createOrderMs: [],
      statusTransitionMs: [],
      acceptOfferMs: [],
      errors: {},
      errorCount: 0,
    };
    const recordError = (step, code) => {
      const k = `${step}:${code}`;
      metrics.errors[k] = (metrics.errors[k] || 0) + 1;
      metrics.errorCount += 1;
    };

    const queueBefore = opts.withRedis && redis.isRedisAvailable()
      ? await dispatchQueue.getQueueStats()
      : null;

    // 2. Measure order creation + READY_FOR_PICKUP dispatch burst
    console.log(`[load-test] Creating & advancing ${opts.orders} orders (concurrency=${opts.concurrency}, redis=${Boolean(opts.withRedis && redis.isRedisAvailable())})...`);
    const loadStart = performance.now();
    const minIntervalMs = opts.targetRps > 0 ? 1000 / opts.targetRps : 0;

    const orderItems = await runPool(
      Array.from({ length: opts.orders }, (_, i) => i),
      opts.concurrency,
      async (i) => {
        if (minIntervalMs > 0) await sleep(Math.random() * minIntervalMs);
        const cust = customers[i % customers.length];
        const rest = restaurants[i % restaurants.length];
        const cr = await apiRequest(baseUrl, 'POST', '/api/orders', {
          token: cust.token,
          headers: { 'Idempotency-Key': `${runId}-ord-${i}` },
          body: {
            restaurantId: rest.restaurantId,
            items: [{ menuItemId: rest.menuItemId, quantity: 1 }],
            deliveryAddress: `${100 + i} Load Street`,
            deliveryLatitude: jitter(17.3850, 0.04),
            deliveryLongitude: jitter(78.4867, 0.04),
          },
        });
        metrics.createOrderMs.push(cr.durationMs);
        if (!cr.ok) {
          recordError('createOrder', cr.status);
          return null;
        }
        const orderId = cr.data.data.id;
        for (const st of ['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP']) {
          const sr = await apiRequest(baseUrl, 'POST', `/api/orders/${orderId}/status`, {
            token: rest.token,
            body: { status: st },
          });
          metrics.statusTransitionMs.push(sr.durationMs);
          if (!sr.ok) {
            recordError(`status:${st}`, sr.status);
            return null;
          }
        }
        return { orderId, restToken: rest.token };
      }
    );

    const validOrders = orderItems.filter(Boolean);
    const validOrderIds = new Set(validOrders.map((o) => o.orderId));
    const assigned = new Map();
    const riderCounts = new Map();
    const riderById = new Map(riders.map((r) => [r.riderId, r]));
    let wavesRun = 0;

    // 3. Accept & reassign waves
    console.log(`[load-test] Orders created: ${validOrders.length}/${opts.orders} (errors=${metrics.errorCount}). Running accept/reassign waves...`);
    for (let wave = 1; wave <= 12; wave += 1) {
      wavesRun = wave;
      let waveAccepted = 0;
      await runPool(riders, opts.concurrency, async (rider) => {
        const offersRes = await apiRequest(baseUrl, 'GET', `/api/riders/${rider.riderId}/offers`, {
          token: rider.token,
        });
        if (!offersRes.ok) return;
        for (const offer of offersRes.data?.offers || []) {
          if (!validOrderIds.has(offer.order_id)) continue;
          const acc = await apiRequest(
            baseUrl,
            'POST',
            `/api/riders/${rider.riderId}/offers/${offer.offer_id}/accept`,
            { token: rider.token }
          );
          metrics.acceptOfferMs.push(acc.durationMs);
          if (acc.ok) {
            const oid = acc.data.order_id;
            const rid = acc.data.rider_id;
            if (validOrderIds.has(oid)) {
              waveAccepted += 1;
              assigned.set(oid, (assigned.get(oid) || 0) + 1);
            }
            riderCounts.set(rid, (riderCounts.get(rid) || 0) + 1);
          } else {
            recordError('acceptOffer', acc.data?.error?.code || acc.status);
          }
        }
      });

      const remaining = validOrders.filter((o) => !assigned.has(o.orderId));
      console.log(`[load-test] Wave ${wave}: accepted=${waveAccepted}, totalAssigned=${assigned.size}/${validOrders.length}, remaining=${remaining.length}`);
      if (remaining.length === 0) break;

      let triggered = 0;
      await runPool(remaining, Math.min(4, opts.concurrency), async (ord) => {
        const tr = await apiRequest(baseUrl, 'POST', `/api/dispatch/orders/${ord.orderId}/trigger`, {
          token: ord.restToken,
        });
        if (tr.ok && tr.data?.data?.status === 'OFFER_CREATED') triggered += 1;
      });
      if (waveAccepted === 0 && triggered === 0) break;
    }

    const elapsedMs = Number((performance.now() - loadStart).toFixed(2));
    const ordersPerSec = Number(((validOrders.length / elapsedMs) * 1000).toFixed(2));
    const projectedOrdersPerDay = Math.round(ordersPerSec * 86400);

    const queueAfter = opts.withRedis && redis.isRedisAvailable()
      ? await dispatchQueue.getQueueStats()
      : null;

    const doubleAssignments = [...assigned.values()].filter((c) => c > 1).length;
    let capacityViolations = 0;
    for (const [rid, cnt] of riderCounts.entries()) {
      if (cnt > (riderById.get(rid)?.capacity ?? opts.capacity)) capacityViolations += 1;
    }

    const report = {
      runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      environment: 'local-single-node',
      redisEnabled: Boolean(opts.withRedis && redis.isRedisAvailable()),
      config: opts,
      benchmarks: {
        target50kDailyAvgRps: 0.58,
        target50kPeakHourRps: 2.78,
        target50kBurst2xRps: 5.56,
        achievedOrdersPerSec: ordersPerSec,
        projectedSingleNodeOrdersPerDay: projectedOrdersPerDay,
      },
      outcomes: {
        ordersCreated: validOrders.length,
        ordersAssigned: assigned.size,
        unassignedOrders: opts.orders - assigned.size,
        wavesRun,
        doubleAssignments,
        capacityViolations,
        errorCount: metrics.errorCount,
        errorBreakdown: metrics.errors,
      },
      latency: {
        elapsedMs,
        createOrder: latencyStats(metrics.createOrderMs),
        statusTransition: latencyStats(metrics.statusTransitionMs),
        acceptOffer: latencyStats(metrics.acceptOfferMs),
      },
      queueLag: queueAfter
        ? { before: queueBefore?.counts || null, after: queueAfter?.counts || null }
        : 'redis-disabled',
      correctnessPassed:
        doubleAssignments === 0 && capacityViolations === 0 && assigned.size === validOrders.length,
      disclaimer:
        'Single-node LOCAL benchmark only. Projected orders/day is NOT certified production capacity for 50,000 orders/day on multi-instance cloud infrastructure.',
    };

    if (opts.output) {
      const outPath = path.resolve(opts.output);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
    }

    console.log('\n=== Tomato Live 50k/day Load Test Report ===');
    console.log(`Environment:         ${report.environment} (Redis: ${report.redisEnabled})`);
    console.log(`Orders:              ${report.outcomes.ordersCreated}/${opts.orders} created | ${report.outcomes.ordersAssigned} assigned | ${report.outcomes.unassignedOrders} unassigned`);
    console.log(`Throughput:          ${ordersPerSec} orders/sec (vs 0.58 avg / 2.78 peak / 5.56 2x burst for 50k/day)`);
    console.log(`Elapsed:             ${elapsedMs} ms (waves: ${wavesRun})`);
    console.log(`createOrder latency: p50=${report.latency.createOrder.p50Ms}ms p95=${report.latency.createOrder.p95Ms}ms p99=${report.latency.createOrder.p99Ms}ms`);
    console.log(`statusTrans latency: p50=${report.latency.statusTransition.p50Ms}ms p95=${report.latency.statusTransition.p95Ms}ms p99=${report.latency.statusTransition.p99Ms}ms`);
    console.log(`acceptOffer latency: p50=${report.latency.acceptOffer.p50Ms}ms p95=${report.latency.acceptOffer.p95Ms}ms p99=${report.latency.acceptOffer.p99Ms}ms`);
    console.log(`Errors:              ${report.outcomes.errorCount} ${JSON.stringify(report.outcomes.errorBreakdown)}`);
    console.log(`Double assignments:  ${doubleAssignments}`);
    console.log(`Capacity violations: ${capacityViolations}`);
    console.log(`Correctness passed:  ${report.correctnessPassed}`);
    console.log(`Queue lag:           ${typeof report.queueLag === 'string' ? report.queueLag : JSON.stringify(report.queueLag)}`);
    console.log(`Disclaimer:          ${report.disclaimer}\n`);

    if (doubleAssignments > 0 || capacityViolations > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (riders.length) {
      await db
        .query('UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = ANY($1::uuid[])', [
          riders.map((r) => r.riderId),
        ])
        .catch(() => {});
    }
    if (restaurants.length) {
      await db
        .query('UPDATE restaurants SET is_open = FALSE WHERE id = ANY($1::uuid[])', [
          restaurants.map((r) => r.restaurantId),
        ])
        .catch(() => {});
    }
    console.log('[load-test] Cleaning up resources...');
    await dispatchWorker.stopDispatchWorker();
    await dispatchQueue.closeDispatchQueue();
    await socketManager.closeSocketServer();
    await redis.closeRedis();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await db.closePool();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Load test failed:', err.message);
    process.exit(1);
  });
}

module.exports = { parseArgs };
