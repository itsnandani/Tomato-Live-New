#!/usr/bin/env node
/**
 * Tomato Live — Reproducible 50,000 Orders/Day Load Test Harness
 *
 * Supports:
 * - Single-process in-process mode (default)
 * - Multi-instance local staging mode (`--instances=2`, spawns real server.js processes)
 * - External staging cluster mode (`--target-urls=http://host1,http://host2 --allow-remote-staging`)
 * - Traffic modes: `burst` (max throughput or paced `--target-rps`) or `profile` (ramp -> 2.78 -> 5.56 rps)
 * - Concurrent rider offer acceptance (`--concurrent-dispatch`) so offers do not expire during sustained runs
 * - Realistic rider delivery recycling (`--recycle-riders`): progresses ASSIGNED -> PICKED_UP ->
 *   OUT_FOR_DELIVERY -> DELIVERED and keeps rider GPS fresh so a fixed rider pool serves sustained/chunked runs
 * - Multi-chunk replay (`--chunks=N`) reusing seeded actors in memory (zero JWTs written to disk)
 * - Mixed traffic (`--include-mixed-traffic`): rider GPS pings, order tracking reads, HMAC payment webhooks
 *
 * DISCLAIMER: Running locally or in a single-VM ephemeral runner validates correctness, concurrency,
 * and local latency only. It does NOT certify distributed cloud production capacity for 50,000 orders/day.
 */
const { spawn } = require('child_process');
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
    mode: 'burst',
    instances: 0,
    targetUrls: [],
    allowRemoteStaging: false,
    includeMixedTraffic: false,
    concurrentDispatch: false,
    recycleRiders: false,
    chunks: 1,
    minFreeDiskMb: 2048,
    output: null,
  };
  for (const arg of argv) {
    if (arg === '--with-redis') opts.withRedis = true;
    else if (arg === '--include-mixed-traffic') opts.includeMixedTraffic = true;
    else if (arg === '--allow-remote-staging') opts.allowRemoteStaging = true;
    else if (arg === '--concurrent-dispatch') opts.concurrentDispatch = true;
    else if (arg === '--recycle-riders') opts.recycleRiders = true;
    else if (arg.startsWith('--orders=')) opts.orders = Number(arg.slice(9));
    else if (arg.startsWith('--riders=')) opts.riders = Number(arg.slice(9));
    else if (arg.startsWith('--restaurants=')) opts.restaurants = Number(arg.slice(14));
    else if (arg.startsWith('--customers=')) opts.customers = Number(arg.slice(12));
    else if (arg.startsWith('--capacity=')) opts.capacity = Number(arg.slice(11));
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Number(arg.slice(14));
    else if (arg.startsWith('--target-rps=')) opts.targetRps = Number(arg.slice(13));
    else if (arg.startsWith('--mode=')) opts.mode = arg.slice(7);
    else if (arg.startsWith('--instances=')) opts.instances = Number(arg.slice(12));
    else if (arg.startsWith('--chunks=')) opts.chunks = Math.max(1, Number(arg.slice(9)));
    else if (arg.startsWith('--min-free-disk-mb=')) opts.minFreeDiskMb = Number(arg.slice(19));
    else if (arg.startsWith('--target-urls=')) {
      opts.targetUrls = arg
        .slice(14)
        .split(',')
        .map((u) => u.trim().replace(/\/+$/, ''))
        .filter(Boolean);
    } else if (arg.startsWith('--output=')) opts.output = arg.slice(9);
  }
  if (opts.recycleRiders) opts.concurrentDispatch = true;
  return opts;
}

function jitter(base, range) {
  return Number((base + (Math.random() - 0.5) * range).toFixed(6));
}

async function sleep(ms) {
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
}

function getFreeDiskMb(targetPath) {
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    const stats = fs.statfsSync(targetPath);
    return Math.floor((stats.bavail * stats.bsize) / (1024 * 1024));
  } catch {
    return null;
  }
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
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, worker));
  return results;
}

async function apiRequest(baseUrl, method, apiPath, { token, body, headers = {} } = {}) {
  const rawBody =
    body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const start = performance.now();
  const res = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers: {
      ...(rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: rawBody,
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

function spawnBackendInstance(port, extraEnv) {
  const backendDir = path.resolve(__dirname, '..');
  const proc = spawn(process.execPath, ['src/server.js'], {
    cwd: backendDir,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(port),
      PUBLIC_API_URL: `http://127.0.0.1:${port}`,
      CORS_ORIGIN: 'http://localhost:5173',
      DISPATCH_SWEEP_INTERVAL_MS: '60000',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    url: `http://127.0.0.1:${port}`,
    stop: async () => {
      if (proc.exitCode !== null) return;
      proc.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => { proc.kill('SIGKILL'); resolve(); }, 4000);
        proc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

async function waitForInstanceHealth(url, { requireRedis = false, timeoutMs = 20000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`);
      const body = await res.json();
      const pgOk = body?.dependencies?.postgres?.status === 'ok';
      const redisOk = body?.dependencies?.redis?.status === 'ok';
      if (pgOk && (!requireRedis || redisOk)) return body;
    } catch {
      // booting
    }
    await sleep(300);
  }
  throw new Error(`Timed out waiting for ${url}/health`);
}

function buildPhases(totalOrders, mode, targetRps) {
  if (mode !== 'profile') {
    return [{ name: 'burst', count: totalOrders, rps: targetRps || 0 }];
  }
  const ramp = Math.max(1, Math.round(totalOrders * 0.2));
  const peak = Math.max(1, Math.round(totalOrders * 0.5));
  const burst = Math.max(0, totalOrders - ramp - peak);
  return [
    { name: 'ramp-up', count: ramp, rps: 1.5 },
    { name: 'peak-hour', count: peak, rps: 2.78 },
    ...(burst > 0 ? [{ name: 'burst-2x', count: burst, rps: 5.56 }] : []),
  ];
}

function summarizeDbSamples(samples) {
  let count = 0;
  let maxTotal = -Infinity;
  let maxActive = -Infinity;
  let sumTotal = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    if (!s) continue;
    count += 1;
    if (s.total > maxTotal) maxTotal = s.total;
    if (s.active > maxActive) maxActive = s.active;
    sumTotal += s.total;
  }
  if (!count) return 'not-sampled';
  return {
    samples: count,
    maxTotal,
    maxActive,
    avgTotal: Number((sumTotal / count).toFixed(1)),
  };
}

function countDoubleAssignments(assignedMap) {
  let doubles = 0;
  for (const c of assignedMap.values()) {
    if (c > 1) doubles += 1;
  }
  return doubles;
}

async function samplePgConnections(db) {
  try {
    const res = await db.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE state = 'active')::int AS active
       FROM pg_stat_activity
       WHERE datname = current_database()`
    );
    return res.rows[0] || { total: 0, active: 0 };
  } catch {
    return null;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

  const usingRemoteUrls = opts.targetUrls.length > 0;
  if (usingRemoteUrls && !opts.allowRemoteStaging) {
    for (const u of opts.targetUrls) {
      const parsed = new URL(u);
      if (!['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)) {
        throw new Error(`Refusing non-local target URL without --allow-remote-staging: ${parsed.hostname}`);
      }
    }
  }
  if (!usingRemoteUrls) {
    assertSafeDatabaseUrl(process.env.DATABASE_URL);
  }
  if (opts.withRedis && !usingRemoteUrls) {
    const rUrl = new URL(process.env.REDIS_URL || 'redis://127.0.0.1:6379');
    if (!['localhost', '127.0.0.1', '::1'].includes(rUrl.hostname)) {
      throw new Error(`Refusing non-local REDIS_URL for load test: ${rUrl.hostname}`);
    }
  }

  process.env.NODE_ENV = 'test';
  process.env.REDIS_ENABLED = opts.withRedis ? 'true' : 'false';

  const db = require('../src/config/db');
  const redis = require('../src/config/redis');
  const config = require('../src/config/env');
  const { computeHmacSha256 } = require('../src/utils/crypto');
  const dispatchQueue = require('../src/queues/dispatch.queue');
  const dispatchWorker = require('../src/workers/dispatch.worker');
  const dispatchService = require('../src/services/dispatch.service');
  const socketManager = require('../src/sockets/socketManager');
  const { runMigrations } = require('../src/utils/migrate');
  const app = require('../src/app');

  const canSampleDb = !usingRemoteUrls;
  if (canSampleDb) {
    const health = await db.healthCheck();
    if (health.status !== 'ok') {
      throw new Error(`Local PostgreSQL unavailable: ${health.message}`);
    }
    await runMigrations();
  }

  let server = null;
  const childInstances = [];
  let targetUrls = [];

  if (usingRemoteUrls) {
    targetUrls = [...opts.targetUrls];
    if (opts.withRedis) {
      await redis.initRedis();
    }
  } else if (opts.instances > 0) {
    const basePort = 5610;
    for (let i = 0; i < opts.instances; i += 1) {
      const inst = spawnBackendInstance(basePort + i, {
        REDIS_ENABLED: opts.withRedis ? 'true' : 'false',
      });
      childInstances.push(inst);
      targetUrls.push(inst.url);
    }
    console.log(`[load-test] Waiting for ${childInstances.length} real backend instances...`);
    await Promise.all(
      targetUrls.map((u) => waitForInstanceHealth(u, { requireRedis: opts.withRedis }))
    );
    if (opts.withRedis) {
      await redis.initRedis();
    }
  } else {
    server = http.createServer(app);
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
    targetUrls = [`http://127.0.0.1:${server.address().port}`];
    if (opts.withRedis) {
      await redis.initRedis();
      if (redis.isRedisAvailable()) {
        dispatchWorker.startDispatchWorker();
      }
    }
  }

  let rr = 0;
  const pickUrl = () => {
    const url = targetUrls[rr % targetUrls.length];
    rr += 1;
    return url;
  };

  const runId = `lt50k_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
  const randomPass = () => crypto.randomBytes(16).toString('base64url');
  const startedAt = new Date().toISOString();
  const wallClockStart = performance.now();
  const restaurants = [];
  const riders = [];

  try {
    // 1. Seed isolated actors ONCE in Hyderabad (17.3850, 78.4867) — avoids Mumbai/Chennai/Bengaluru zones
    const seedStart = performance.now();
    console.log(
      `[load-test] Seeding ${opts.restaurants} restaurants, ${opts.customers} customers, ${opts.riders} riders (cap=${opts.capacity}, instances=${targetUrls.length}, mode=${opts.mode}, chunks=${opts.chunks}, concurrentDispatch=${opts.concurrentDispatch}, recycleRiders=${opts.recycleRiders}, mixed=${opts.includeMixedTraffic})...`
    );
    const restList = await runPool(
      Array.from({ length: opts.restaurants }, (_, i) => i),
      Math.min(opts.concurrency, opts.restaurants),
      async (i) => {
        const reg = await apiRequest(pickUrl(), 'POST', '/api/auth/register/restaurant', {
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
        const item = await apiRequest(pickUrl(), 'POST', '/api/restaurants/me/menu', {
          token,
          body: { name: `Load Meal ${i}`, priceCents: 22000, isVeg: true },
        });
        if (!item.ok) throw new Error(`Menu create failed: ${item.status}`);
        return { token, restaurantId, menuItemId: item.data.data.id };
      }
    );
    restaurants.push(...restList);

    const customers = await runPool(
      Array.from({ length: opts.customers }, (_, i) => i),
      Math.min(opts.concurrency, opts.customers),
      async (i) => {
        const reg = await apiRequest(pickUrl(), 'POST', '/api/auth/register/customer', {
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

    const riderList = await runPool(
      Array.from({ length: opts.riders }, (_, i) => i),
      opts.concurrency,
      async (i) => {
        const reg = await apiRequest(pickUrl(), 'POST', '/api/auth/register/rider', {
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
        await apiRequest(pickUrl(), 'POST', `/api/riders/${riderId}/location`, {
          token,
          body: { latitude: jitter(17.3850, 0.04), longitude: jitter(78.4867, 0.04), isAvailable: true },
        });
        return { token, riderId, capacity: opts.capacity };
      }
    );
    riders.push(...riderList);
    const seedElapsedMs = Number((performance.now() - seedStart).toFixed(2));
    console.log(`[load-test] Seeding complete in ${seedElapsedMs}ms (${restaurants.length} restaurants, ${customers.length} customers, ${riders.length} riders).`);

    const metrics = {
      createOrderMs: [],
      statusTransitionMs: [],
      acceptOfferMs: [],
      deliverOrderMs: [],
      riderGpsMs: [],
      trackingReadMs: [],
      paymentWebhookMs: [],
      totalRequests: 0,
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

    const dbSamples = [];
    let samplerTimer = null;
    if (canSampleDb) {
      dbSamples.push(await samplePgConnections(db));
      samplerTimer = setInterval(async () => {
        const s = await samplePgConnections(db);
        if (s) dbSamples.push(s);
      }, 1000);
      if (typeof samplerTimer.unref === 'function') samplerTimer.unref();
    }

    const riderById = new Map(riders.map((r) => [r.riderId, r]));
    const assigned = new Map();
    const deliveredOrders = new Set();
    const riderTotalCounts = new Map();
    const activeByRider = new Map();
    const peakActiveByRider = new Map();
    const inFlightAccept = new Set();
    const lastGpsRefreshByRider = new Map();
    const chunkReports = [];
    let totalOrdersCreated = 0;
    let totalWavesRun = 0;
    let activeProcessingMs = 0;

    async function deliverOrderForRider(rider, orderId) {
      for (const st of ['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
        metrics.totalRequests += 1;
        const dr = await apiRequest(pickUrl(), 'POST', `/api/orders/${orderId}/status`, {
          token: rider.token,
          body: { status: st },
        });
        if (st === 'DELIVERED') metrics.deliverOrderMs.push(dr.durationMs);
        if (!dr.ok) {
          recordError(`deliver:${st}`, dr.status);
          return false;
        }
      }
      deliveredOrders.add(orderId);
      const cur = Math.max(0, (activeByRider.get(rider.riderId) || 1) - 1);
      activeByRider.set(rider.riderId, cur);
      return true;
    }

    async function pollRidersOnce(validOrderIds, { recycle }) {
      let acceptedInPass = 0;
      await runPool(riders, Math.min(opts.concurrency, riders.length), async (rider) => {
        // Keep rider GPS fresh every 25s during long sustained/replay runs so offline sweep never drops them.
        if (recycle) {
          const lastPing = lastGpsRefreshByRider.get(rider.riderId) || 0;
          if (Date.now() - lastPing > 25_000) {
            lastGpsRefreshByRider.set(rider.riderId, Date.now());
            metrics.totalRequests += 1;
            const gr = await apiRequest(pickUrl(), 'POST', `/api/riders/${rider.riderId}/location`, {
              token: rider.token,
              body: { latitude: jitter(17.3850, 0.04), longitude: jitter(78.4867, 0.04), isAvailable: true },
            });
            metrics.riderGpsMs.push(gr.durationMs);
          }
        }

        metrics.totalRequests += 1;
        const offersRes = await apiRequest(pickUrl(), 'GET', `/api/riders/${rider.riderId}/offers`, {
          token: rider.token,
        });
        if (!offersRes.ok) return;
        for (const offer of offersRes.data?.offers || []) {
          if (!validOrderIds.has(offer.order_id)) continue;
          if (inFlightAccept.has(offer.order_id)) continue;
          inFlightAccept.add(offer.order_id);
          try {
            metrics.totalRequests += 1;
            const acc = await apiRequest(
              pickUrl(),
              'POST',
              `/api/riders/${rider.riderId}/offers/${offer.offer_id}/accept`,
              { token: rider.token }
            );
            metrics.acceptOfferMs.push(acc.durationMs);
            if (acc.ok) {
              acceptedInPass += 1;
              const oid = acc.data.order_id;
              const rid = acc.data.rider_id;
              assigned.set(oid, (assigned.get(oid) || 0) + 1);
              riderTotalCounts.set(rid, (riderTotalCounts.get(rid) || 0) + 1);
              const nextActive = (activeByRider.get(rid) || 0) + 1;
              activeByRider.set(rid, nextActive);
              if (nextActive > (peakActiveByRider.get(rid) || 0)) {
                peakActiveByRider.set(rid, nextActive);
              }
              if (recycle) {
                await deliverOrderForRider(rider, oid);
              }
            } else {
              recordError('acceptOffer', acc.data?.error?.code || acc.status);
            }
          } finally {
            inFlightAccept.delete(offer.order_id);
          }
        }
      });
      return acceptedInPass;
    }

    const phaseReports = [];
    for (let chunk = 1; chunk <= opts.chunks; chunk += 1) {
      if (opts.chunks > 1) {
        const freeMb = getFreeDiskMb('/');
        if (freeMb !== null && freeMb < opts.minFreeDiskMb) {
          throw new Error(`Disk space floor hit before chunk ${chunk}: ${freeMb} MB free (< ${opts.minFreeDiskMb} MB required)`);
        }
        if (usingRemoteUrls) {
          const hRes = await apiRequest(targetUrls[0], 'GET', '/health');
          if (!hRes.ok || hRes.data?.status !== 'ok') {
            throw new Error(`Health check failed before chunk ${chunk}: HTTP ${hRes.status}`);
          }
        }
        console.log(`[load-test] Chunk ${chunk}/${opts.chunks} (freeDiskMb=${freeMb ?? 'unknown'})...`);
      }

      const chunkStart = performance.now();
      const chunkOrderIds = new Set();
      const chunkValidOrders = [];

      let stopBackgroundPoll = false;
      let backgroundPollPromise = null;
      if (opts.concurrentDispatch) {
        backgroundPollPromise = (async () => {
          while (!stopBackgroundPoll) {
            await pollRidersOnce(chunkOrderIds, { recycle: opts.recycleRiders });
            await sleep(250);
          }
        })();
      }

      const phases = buildPhases(opts.orders, opts.mode, opts.targetRps);
      let globalOrderIdx = 0;

      try {
        for (const phase of phases) {
          if (opts.chunks === 1) {
            console.log(`[load-test] Phase ${phase.name}: ${phase.count} orders (targetRps=${phase.rps || 'unthrottled'})...`);
          }
          const pStart = performance.now();
          const phaseCreateMs = [];
          const phaseIndices = Array.from({ length: phase.count }, () => {
            const idx = globalOrderIdx;
            globalOrderIdx += 1;
            return idx;
          });
          const intervalMs = phase.rps > 0 ? 1000 / phase.rps : 0;

          const phaseResults = await runPool(phaseIndices, opts.concurrency, async (i) => {
            if (intervalMs > 0) {
              const targetTime = pStart + (i - phaseIndices[0]) * intervalMs;
              const waitMs = targetTime - performance.now();
              if (waitMs > 0) await sleep(waitMs);
            }

            const cust = customers[i % customers.length];
            const rest = restaurants[i % restaurants.length];
            metrics.totalRequests += 1;
            const cr = await apiRequest(pickUrl(), 'POST', '/api/orders', {
              token: cust.token,
              headers: { 'Idempotency-Key': `${runId}-c${chunk}-ord-${i}` },
              body: {
                restaurantId: rest.restaurantId,
                items: [{ menuItemId: rest.menuItemId, quantity: 1 }],
                deliveryAddress: `${100 + i} Load Street`,
                deliveryLatitude: jitter(17.3850, 0.04),
                deliveryLongitude: jitter(78.4867, 0.04),
              },
            });
            metrics.createOrderMs.push(cr.durationMs);
            phaseCreateMs.push(cr.durationMs);
            if (!cr.ok) {
              recordError('createOrder', cr.status);
              return null;
            }
            const orderId = cr.data.data.id;
            chunkOrderIds.add(orderId);

            if (opts.includeMixedTraffic) {
              const gpsRider = riders[i % riders.length];
              metrics.totalRequests += 1;
              const gr = await apiRequest(pickUrl(), 'POST', `/api/riders/${gpsRider.riderId}/location`, {
                token: gpsRider.token,
                body: { latitude: jitter(17.3850, 0.04), longitude: jitter(78.4867, 0.04), isAvailable: true },
              });
              metrics.riderGpsMs.push(gr.durationMs);
              if (!gr.ok) recordError('riderGps', gr.status);

              metrics.totalRequests += 1;
              const tr = await apiRequest(pickUrl(), 'GET', `/api/orders/${orderId}`, { token: cust.token });
              metrics.trackingReadMs.push(tr.durationMs);
              if (!tr.ok) recordError('trackingRead', tr.status);

              metrics.totalRequests += 1;
              const initRes = await apiRequest(pickUrl(), 'POST', `/api/payments/orders/${orderId}/initiate`, {
                token: cust.token,
                body: { provider: 'mock' },
              });
              if (initRes.ok) {
                const amountCents = Number(initRes.data.data.amount_cents);
                const rawWebhook = JSON.stringify({
                  eventId: `evt_${runId}_c${chunk}_${i}`,
                  eventType: 'payment.captured',
                  data: {
                    orderId,
                    providerPaymentId: initRes.data.data.provider_payment_id,
                    amountCents,
                    currency: config.payment.currency,
                  },
                });
                const sig = computeHmacSha256(config.payment.webhookSecret, rawWebhook);
                metrics.totalRequests += 1;
                const wr = await apiRequest(pickUrl(), 'POST', '/api/payments/webhook/mock', {
                  headers: { 'x-webhook-signature': sig },
                  body: rawWebhook,
                });
                metrics.paymentWebhookMs.push(wr.durationMs);
                if (!wr.ok) recordError('paymentWebhook', wr.status);
              } else {
                recordError('paymentInit', initRes.status);
              }
            }

            for (const st of ['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP']) {
              metrics.totalRequests += 1;
              const sr = await apiRequest(pickUrl(), 'POST', `/api/orders/${orderId}/status`, {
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
          });

          const pElapsedMs = Number((performance.now() - pStart).toFixed(2));
          const pValid = phaseResults.filter(Boolean);
          chunkValidOrders.push(...pValid);
          if (opts.chunks === 1) {
            phaseReports.push({
              phase: phase.name,
              targetRps: phase.rps || 'unthrottled',
              ordersCreated: pValid.length,
              elapsedMs: pElapsedMs,
              achievedOrdersPerSec: Number(((pValid.length / Math.max(1, pElapsedMs)) * 1000).toFixed(2)),
              createOrder: latencyStats(phaseCreateMs),
            });
          }
        }
      } finally {
        stopBackgroundPoll = true;
        if (backgroundPollPromise) await backgroundPollPromise;
      }

      totalOrdersCreated += chunkValidOrders.length;

      // Drain remaining unassigned orders in this chunk via accept/trigger waves
      let chunkWaves = 0;
      for (let wave = 1; wave <= 12; wave += 1) {
        chunkWaves = wave;
        totalWavesRun += 1;
        const remainingBefore = chunkValidOrders.filter((o) => !assigned.has(o.orderId));
        if (remainingBefore.length === 0) break;

        const waveAccepted = await pollRidersOnce(chunkOrderIds, { recycle: opts.recycleRiders });
        const remaining = chunkValidOrders.filter((o) => !assigned.has(o.orderId));
        if (opts.chunks === 1) {
          console.log(`[load-test] Wave ${wave}: accepted=${waveAccepted}, totalAssigned=${assigned.size}/${totalOrdersCreated}, remaining=${remaining.length}`);
        }
        if (remaining.length === 0) break;

        let triggered = 0;
        await runPool(remaining, Math.min(4, opts.concurrency), async (ord) => {
          metrics.totalRequests += 1;
          const tr = await apiRequest(pickUrl(), 'POST', `/api/dispatch/orders/${ord.orderId}/trigger`, {
            token: ord.restToken,
          });
          if (tr.ok && tr.data?.data?.status === 'OFFER_CREATED') triggered += 1;
        });
        if (waveAccepted === 0 && triggered === 0) break;
      }

      const chunkElapsedMs = Number((performance.now() - chunkStart).toFixed(2));
      activeProcessingMs += chunkElapsedMs;
      const chunkAssigned = chunkValidOrders.filter((o) => assigned.has(o.orderId)).length;
      chunkReports.push({
        chunk,
        ordersCreated: chunkValidOrders.length,
        ordersAssigned: chunkAssigned,
        waves: chunkWaves,
        elapsedMs: chunkElapsedMs,
      });
      if (opts.chunks > 1) {
        console.log(`[load-test] Chunk ${chunk}/${opts.chunks} done: assigned=${chunkAssigned}/${chunkValidOrders.length} in ${chunkElapsedMs}ms`);
      }
    }

    if (samplerTimer) clearInterval(samplerTimer);
    if (canSampleDb) dbSamples.push(await samplePgConnections(db));

    const wallClockMs = Number((performance.now() - wallClockStart).toFixed(2));
    activeProcessingMs = Number(activeProcessingMs.toFixed(2));
    const ordersPerSecActive = Number(((totalOrdersCreated / Math.max(1, activeProcessingMs)) * 1000).toFixed(2));
    const ordersPerSecWallClock = Number(((totalOrdersCreated / Math.max(1, wallClockMs)) * 1000).toFixed(2));
    const expectedTotalOrders = opts.orders * opts.chunks;
    const errorRatePct = Number(
      ((metrics.errorCount / Math.max(1, metrics.totalRequests)) * 100).toFixed(3)
    );

    const queueAfter = opts.withRedis && redis.isRedisAvailable()
      ? await dispatchQueue.getQueueStats()
      : null;

    const dbConnections = summarizeDbSamples(dbSamples);

    const doubleAssignments = countDoubleAssignments(assigned);
    let capacityViolations = 0;
    const countsToCheck = opts.recycleRiders ? peakActiveByRider : riderTotalCounts;
    for (const [rid, cnt] of countsToCheck.entries()) {
      if (cnt > (riderById.get(rid)?.capacity ?? opts.capacity)) capacityViolations += 1;
    }

    const benchmarkType =
      opts.chunks > 1
        ? 'burst-chunked-ingestion (NOT sustained 24-hour production capacity)'
        : opts.mode === 'profile'
          ? 'staged-ramp-peak-burst'
          : opts.targetRps > 0
            ? 'paced-target-rps'
            : 'unthrottled-burst';

    const report = {
      runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      environment: usingRemoteUrls
        ? 'remote-staging'
        : targetUrls.length > 1
          ? `local-multi-instance-${targetUrls.length}`
          : 'local-single-node',
      benchmarkType,
      instances: targetUrls.length,
      mode: opts.mode,
      chunks: opts.chunks,
      concurrentDispatch: opts.concurrentDispatch,
      recycleRiders: opts.recycleRiders,
      includeMixedTraffic: opts.includeMixedTraffic,
      redisEnabled: Boolean(opts.withRedis && (usingRemoteUrls || redis.isRedisAvailable())),
      config: opts,
      benchmarks: {
        target50kDailyAvgRps: 0.58,
        target50kPeakHourRps: 2.78,
        target50kBurst2xRps: 5.56,
        achievedOrdersPerSec: ordersPerSecActive,
        achievedOrdersPerSecWallClock: ordersPerSecWallClock,
        projectedOrdersPerDay: Math.round(ordersPerSecWallClock * 86400),
      },
      phases: phaseReports,
      chunkSummary: opts.chunks > 1 ? chunkReports : undefined,
      outcomes: {
        ordersCreated: totalOrdersCreated,
        expectedOrders: expectedTotalOrders,
        ordersAssigned: assigned.size,
        ordersDelivered: deliveredOrders.size,
        unassignedOrders: expectedTotalOrders - assigned.size,
        wavesRun: totalWavesRun,
        totalRequests: metrics.totalRequests,
        errorCount: metrics.errorCount,
        errorRatePct,
        errorBreakdown: metrics.errors,
        doubleAssignments,
        capacityViolations,
        capacityCheckBasis: opts.recycleRiders ? 'peakConcurrentActivePerRider' : 'totalAssignedPerRider',
      },
      latency: {
        seedElapsedMs,
        activeProcessingMs,
        wallClockMs,
        elapsedMs: activeProcessingMs,
        createOrder: latencyStats(metrics.createOrderMs),
        statusTransition: latencyStats(metrics.statusTransitionMs),
        acceptOffer: latencyStats(metrics.acceptOfferMs),
        ...(opts.recycleRiders ? { deliverOrder: latencyStats(metrics.deliverOrderMs) } : {}),
        ...(opts.includeMixedTraffic
          ? {
              riderGps: latencyStats(metrics.riderGpsMs),
              trackingRead: latencyStats(metrics.trackingReadMs),
              paymentWebhook: latencyStats(metrics.paymentWebhookMs),
            }
          : {}),
      },
      dbConnections,
      queueLag: queueAfter
        ? { before: queueBefore?.counts || null, after: queueAfter?.counts || null }
        : 'redis-disabled',
      correctnessPassed:
        doubleAssignments === 0 && capacityViolations === 0 && assigned.size === totalOrdersCreated,
      disclaimer:
        opts.chunks > 1
          ? 'Chunked burst ingestion reuses seeded actors and validates cumulative order handling and invariants. It is NOT sustained 24-hour production capacity.'
          : 'Local single-node or single-VM staging benchmarks validate correctness, concurrency, and latency only. They do NOT certify distributed multi-AZ production capacity for 50,000 orders/day.',
    };

    if (opts.output) {
      const outPath = path.resolve(opts.output);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
    }

    console.log('\n=== Tomato Live 50k/day Load Test Report ===');
    console.log(`Type / Env:          ${benchmarkType} | ${report.environment} | Redis: ${report.redisEnabled}`);
    console.log(`Orders:              ${totalOrdersCreated}/${expectedTotalOrders} created | ${assigned.size} assigned | ${deliveredOrders.size} delivered | ${report.outcomes.unassignedOrders} unassigned`);
    console.log(`Requests / Errors:   ${metrics.totalRequests} reqs | ${metrics.errorCount} errs (${errorRatePct}%) ${JSON.stringify(metrics.errors)}`);
    console.log(`Throughput:          active=${ordersPerSecActive} rps | wallClock=${ordersPerSecWallClock} rps (seed=${seedElapsedMs}ms, active=${activeProcessingMs}ms, wall=${wallClockMs}ms)`);
    console.log(`Double assignments:  ${doubleAssignments} | Capacity violations: ${capacityViolations} (${report.outcomes.capacityCheckBasis})`);
    console.log(`Correctness passed:  ${report.correctnessPassed}`);
    console.log(`Disclaimer:          ${report.disclaimer}\n`);

    if (doubleAssignments > 0 || capacityViolations > 0) {
      process.exitCode = 1;
    }
  } finally {
    console.log('[load-test] Cleaning up resources...');
    if (canSampleDb && riders.length) {
      await db
        .query('UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = ANY($1::uuid[])', [
          riders.map((r) => r.riderId),
        ])
        .catch(() => {});
    }
    if (canSampleDb && restaurants.length) {
      await db
        .query('UPDATE restaurants SET is_open = FALSE WHERE id = ANY($1::uuid[])', [
          restaurants.map((r) => r.restaurantId),
        ])
        .catch(() => {});
    }
    for (const inst of childInstances) {
      await inst.stop();
    }
    await dispatchWorker.stopDispatchWorker();
    await dispatchQueue.closeDispatchQueue();
    await socketManager.closeSocketServer();
    await redis.closeRedis();
    if (server) {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await db.closePool();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Load test failed:', err.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, buildPhases, summarizeDbSamples, countDoubleAssignments };
