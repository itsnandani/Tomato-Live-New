#!/usr/bin/env node
/**
 * Tomato Live — Standalone Reproducible Dispatch Simulator (G2)
 * Default scale: 200 orders / 100 riders using the real Express APIs and PostgreSQL.
 *
 * SAFETY:
 *   - Refuses to target non-local hosts unless SIM_ALLOW_NON_LOCAL=true is explicitly set.
 *   - Refuses production Render/Vercel/Neon targets automatically.
 *   - Never prints credentials, tokens, or connection strings.
 *   - NOTE: A 200-order / 100-rider functional simulation does NOT certify 50,000 orders/day
 *     production throughput. Separate sustained load testing is required for capacity claims.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

function parseArgs(argv) {
  const opts = {
    orders: 200,
    riders: 100,
    restaurants: 5,
    customers: 20,
    capacity: 2,
    concurrency: 10,
    baseUrl: process.env.SIM_BASE_URL || 'http://127.0.0.1:5001',
    inProcess: false,
    output: null,
  };
  for (const arg of argv) {
    if (arg === '--in-process') opts.inProcess = true;
    else if (arg.startsWith('--orders=')) opts.orders = Number(arg.slice(9));
    else if (arg.startsWith('--riders=')) opts.riders = Number(arg.slice(9));
    else if (arg.startsWith('--restaurants=')) opts.restaurants = Number(arg.slice(14));
    else if (arg.startsWith('--customers=')) opts.customers = Number(arg.slice(12));
    else if (arg.startsWith('--capacity=')) opts.capacity = Number(arg.slice(11));
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Number(arg.slice(14));
    else if (arg.startsWith('--base-url=')) opts.baseUrl = arg.slice(11).replace(/\/+$/, '');
    else if (arg.startsWith('--output=')) opts.output = arg.slice(9);
  }
  return opts;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const PROD_HOST_RE = /(^|\.)(neon\.tech|onrender\.com|vercel\.app)$/i;
const PROD_TEXT_RE = /neon\.tech|onrender\.com|vercel\.app/i;

function normalizeHostname(hostname) {
  return String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
}

function assertSafeTarget(baseUrl) {
  if (PROD_TEXT_RE.test(String(baseUrl || ''))) {
    throw new Error('SAFETY ABORT: Refusing to run simulator against a production host.');
  }
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid --base-url: ${baseUrl}`);
  }
  const hostname = normalizeHostname(parsed.hostname);
  if (PROD_HOST_RE.test(hostname)) {
    throw new Error('SAFETY ABORT: Refusing to run simulator against a production host.');
  }
  if (!LOCAL_HOSTS.has(hostname) && process.env.SIM_ALLOW_NON_LOCAL !== 'true') {
    throw new Error(
      `SAFETY ABORT: Non-local host '${hostname}' requires SIM_ALLOW_NON_LOCAL=true.`
    );
  }
}

function assertSafeDatabaseUrl(rawDatabaseUrl) {
  if (typeof rawDatabaseUrl !== 'string' || rawDatabaseUrl.trim().length === 0) {
    throw new Error(
      'SAFETY ABORT: DATABASE_URL is missing or empty. Refusing to start --in-process simulator.'
    );
  }

  let value = rawDatabaseUrl.trim();
  if (
    (value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith('"') && value.endsWith('"'))
  ) {
    value = value.slice(1, -1).trim();
  }

  if (value.length === 0) {
    throw new Error(
      'SAFETY ABORT: DATABASE_URL is missing or empty. Refusing to start --in-process simulator.'
    );
  }

  // Reject production hosts unconditionally, even if URL is malformed or SIM_ALLOW_NON_LOCAL=true
  if (PROD_TEXT_RE.test(value)) {
    throw new Error(
      'SAFETY ABORT: Refusing to run --in-process simulator against a production database host.'
    );
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(
      'SAFETY ABORT: DATABASE_URL is malformed or cannot be parsed. Refusing to start --in-process simulator.'
    );
  }

  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error(
      `SAFETY ABORT: DATABASE_URL must use postgres:// or postgresql:// protocol (got ${parsed.protocol}).`
    );
  }

  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname || hostname === 'base') {
    throw new Error(
      'SAFETY ABORT: DATABASE_URL has a missing or invalid hostname. Refusing to start --in-process simulator.'
    );
  }

  const hostsToCheck = [hostname];
  for (const param of ['host', 'hostaddr']) {
    const override = parsed.searchParams.get(param);
    if (override !== null) {
      hostsToCheck.push(normalizeHostname(override));
    }
  }

  for (const host of hostsToCheck) {
    if (!host || host === 'base') {
      throw new Error(
        'SAFETY ABORT: DATABASE_URL contains an empty or invalid host override. Refusing to start --in-process simulator.'
      );
    }
    if (PROD_HOST_RE.test(host)) {
      throw new Error(
        'SAFETY ABORT: Refusing to run --in-process simulator against a production database host.'
      );
    }
    if (!LOCAL_HOSTS.has(host) && process.env.SIM_ALLOW_NON_LOCAL !== 'true') {
      throw new Error(
        `SAFETY ABORT: Non-local database host '${host}' is not permitted for --in-process simulator (allowed: localhost, 127.0.0.1, ::1).`
      );
    }
  }
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[Math.max(0, idx)].toFixed(2));
}

function latencyStats(samples) {
  if (!samples.length) return { count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  let sum = 0;
  let max = -Infinity;
  for (let i = 0; i < samples.length; i += 1) {
    const val = samples[i];
    sum += val;
    if (val > max) max = val;
  }
  return {
    count: samples.length,
    avgMs: Number((sum / samples.length).toFixed(2)),
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    p99Ms: percentile(samples, 99),
    maxMs: Number(max.toFixed(2)),
  };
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
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, worker);
  await Promise.all(workers);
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
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data, durationMs };
}

function jitter(base, range) {
  return Number((base + (Math.random() - 0.5) * range).toFixed(6));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const runId = `${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const randomPass = () => crypto.randomBytes(16).toString('base64url');

  let server = null;
  let db = null;
  let baseUrl = opts.baseUrl;

  if (opts.inProcess) {
    require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
    assertSafeDatabaseUrl(process.env.DATABASE_URL);
    process.env.NODE_ENV = 'test';
    process.env.REDIS_ENABLED = 'false';
    const app = require('../src/app');
    db = require('../src/config/db');
    const health = await db.healthCheck();
    if (health.status !== 'ok') {
      throw new Error(`Local PostgreSQL unavailable: ${health.message}`);
    }
    const { runMigrations } = require('../src/utils/migrate');
    await runMigrations();
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  } else {
    assertSafeTarget(baseUrl);
  }

  const startedAt = new Date().toISOString();
  const overallStart = performance.now();

  const metrics = {
    createOrderMs: [],
    statusTransitionMs: [],
    riderLocationMs: [],
    acceptOfferMs: [],
    failures: [],
  };
  let restaurantsCreated = [];
  let ridersCreated = [];

  try {
    // 1. Provision restaurants + menu items
    const restaurants = await runPool(
      Array.from({ length: opts.restaurants }, (_, i) => i),
      Math.min(opts.concurrency, opts.restaurants),
      async (i) => {
        const reg = await apiRequest(baseUrl, 'POST', '/api/auth/register/restaurant', {
          body: {
            email: `sim_rest_${runId}_${i}@sim.local`,
            password: randomPass(),
            fullName: `Sim Owner ${i}`,
            restaurantName: `Sim Kitchen ${runId} #${i}`,
            cuisineType: 'North Indian',
            address: `${10 + i} Sim Road, Bengaluru`,
            latitude: jitter(12.9716, 0.03),
            longitude: jitter(77.6412, 0.03),
            prepTimeMinutes: 15,
          },
        });
        if (!reg.ok) throw new Error(`Restaurant register failed: ${reg.status}`);
        const token = reg.data.data.token;
        const restaurantId = reg.data.data.restaurant.id;
        const item = await apiRequest(baseUrl, 'POST', '/api/restaurants/me/menu', {
          token,
          body: { name: `Sim Combo ${i}`, priceCents: 20000, isVeg: true },
        });
        if (!item.ok) throw new Error(`Menu create failed: ${item.status}`);
        return { token, restaurantId, menuItemId: item.data.data.id };
      }
    );
    restaurantsCreated = restaurants;

    // 2. Provision customers
    const customers = await runPool(
      Array.from({ length: opts.customers }, (_, i) => i),
      Math.min(opts.concurrency, opts.customers),
      async (i) => {
        const reg = await apiRequest(baseUrl, 'POST', '/api/auth/register/customer', {
          body: {
            email: `sim_cust_${runId}_${i}@sim.local`,
            password: randomPass(),
            fullName: `Sim Customer ${i}`,
          },
        });
        if (!reg.ok) throw new Error(`Customer register failed: ${reg.status}`);
        return { token: reg.data.data.token, customerId: reg.data.data.user.customerId };
      }
    );

    // 3. Provision riders & send fresh GPS pings
    const riders = await runPool(
      Array.from({ length: opts.riders }, (_, i) => i),
      opts.concurrency,
      async (i) => {
        const reg = await apiRequest(baseUrl, 'POST', '/api/auth/register/rider', {
          body: {
            email: `sim_rider_${runId}_${i}@sim.local`,
            password: randomPass(),
            fullName: `Sim Rider ${i}`,
            maxActiveOrders: opts.capacity,
          },
        });
        if (!reg.ok) throw new Error(`Rider register failed: ${reg.status}`);
        const token = reg.data.data.token;
        const riderId = reg.data.data.rider.id;
        const loc = await apiRequest(baseUrl, 'POST', `/api/riders/${riderId}/location`, {
          token,
          body: {
            latitude: jitter(12.9716, 0.04),
            longitude: jitter(77.6412, 0.04),
            isAvailable: true,
          },
        });
        metrics.riderLocationMs.push(loc.durationMs);
        if (!loc.ok) throw new Error(`Rider location failed: ${loc.status}`);
        return { token, riderId, capacity: opts.capacity };
      }
    );
    ridersCreated = riders;

    const riderById = new Map(riders.map((r) => [r.riderId, r]));

    // 4. Create orders & transition to READY_FOR_PICKUP (triggers nearest-rider dispatch)
    const dispatchStart = performance.now();
    const orderResults = await runPool(
      Array.from({ length: opts.orders }, (_, i) => i),
      opts.concurrency,
      async (i) => {
        const customer = customers[i % customers.length];
        const restaurant = restaurants[i % restaurants.length];
        const createRes = await apiRequest(baseUrl, 'POST', '/api/orders', {
          token: customer.token,
          headers: { 'Idempotency-Key': `sim-${runId}-${i}` },
          body: {
            restaurantId: restaurant.restaurantId,
            items: [{ menuItemId: restaurant.menuItemId, quantity: 1 }],
            deliveryAddress: `${100 + i} Sim Lane, Bengaluru`,
            deliveryLatitude: jitter(12.9716, 0.04),
            deliveryLongitude: jitter(77.6412, 0.04),
          },
        });
        metrics.createOrderMs.push(createRes.durationMs);
        if (!createRes.ok) {
          metrics.failures.push({ step: 'createOrder', status: createRes.status });
          return null;
        }
        const orderId = createRes.data.data.id;

        for (const status of ['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP']) {
          const stRes = await apiRequest(baseUrl, 'POST', `/api/orders/${orderId}/status`, {
            token: restaurant.token,
            body: { status },
          });
          metrics.statusTransitionMs.push(stRes.durationMs);
          if (!stRes.ok) {
            metrics.failures.push({ step: `status:${status}`, status: stRes.status });
            return null;
          }
          if (status === 'READY_FOR_PICKUP') {
            return {
              orderId,
              restaurantToken: restaurant.token,
              dispatched: stRes.data.dispatch?.status === 'OFFER_CREATED',
              assigned: false,
            };
          }
        }
        return null;
      }
    );

    // 5. Realistic accept & re-dispatch waves so capacity-rejected or SKIP LOCKED orders retry
    const assignedOrders = new Map();
    const riderAssignedCount = new Map();
    let acceptedCount = 0;
    let totalOffersCreated = orderResults.filter((o) => o && o.dispatched).length;
    const validOrders = orderResults.filter(Boolean);
    const maxWaves = Math.max(1, Number(process.env.SIM_MAX_WAVES || 10));
    let wavesRun = 0;

    for (let wave = 1; wave <= maxWaves; wave += 1) {
      wavesRun = wave;
      let waveAccepted = 0;

      await runPool(riders, opts.concurrency, async (rider) => {
        const offersRes = await apiRequest(baseUrl, 'GET', `/api/riders/${rider.riderId}/offers`, {
          token: rider.token,
        });
        if (!offersRes.ok) return;
        for (const offer of offersRes.data?.offers || []) {
          const acc = await apiRequest(
            baseUrl,
            'POST',
            `/api/riders/${rider.riderId}/offers/${offer.offer_id}/accept`,
            { token: rider.token }
          );
          metrics.acceptOfferMs.push(acc.durationMs);
          if (acc.ok) {
            acceptedCount += 1;
            waveAccepted += 1;
            const oid = acc.data.order_id;
            const rid = acc.data.rider_id;
            assignedOrders.set(oid, (assignedOrders.get(oid) || 0) + 1);
            riderAssignedCount.set(rid, (riderAssignedCount.get(rid) || 0) + 1);
          } else {
            metrics.failures.push({
              step: 'acceptOffer',
              status: acc.status,
              code: acc.data?.error?.code || 'UNKNOWN',
            });
          }
        }
      });

      const remaining = validOrders.filter((o) => !assignedOrders.has(o.orderId));
      if (remaining.length === 0) break;

      // Refresh GPS heartbeats only if needed? Check within 60s window (run takes ~12-20s).
      let waveOffers = 0;
      await runPool(remaining, 1, async (ord) => {
        const trig = await apiRequest(
          baseUrl,
          'POST',
          `/api/dispatch/orders/${ord.orderId}/trigger`,
          { token: ord.restaurantToken }
        );
        if (trig.ok && trig.data?.data?.status === 'OFFER_CREATED') {
          totalOffersCreated += 1;
          waveOffers += 1;
        }
      });

      if (waveAccepted === 0 && waveOffers === 0) break;
    }

    const dispatchElapsedMs = Number((performance.now() - dispatchStart).toFixed(2));
    const totalElapsedMs = Number((performance.now() - overallStart).toFixed(2));

    const doubleAssignments = [...assignedOrders.values()].filter((cnt) => cnt > 1).length;
    let capacityViolations = 0;
    for (const [rid, cnt] of riderAssignedCount.entries()) {
      const cap = riderById.get(rid)?.capacity ?? opts.capacity;
      if (cnt > cap) capacityViolations += 1;
    }

    const failureBreakdown = {};
    for (const f of metrics.failures) {
      const key = `${f.step}:${f.code || f.status}`;
      failureBreakdown[key] = (failureBreakdown[key] || 0) + 1;
    }

    const summary = {
      runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      mode: opts.inProcess ? 'in-process' : 'http',
      config: {
        orders: opts.orders,
        riders: opts.riders,
        restaurants: opts.restaurants,
        customers: opts.customers,
        riderCapacity: opts.capacity,
        concurrency: opts.concurrency,
        maxWaves,
      },
      outcomes: {
        ordersCreated: validOrders.length,
        offersCreated: totalOffersCreated,
        ordersAssigned: acceptedCount,
        unassignedOrders: opts.orders - acceptedCount,
        wavesRun,
        doubleAssignments,
        capacityViolations,
        failureCount: metrics.failures.length,
        failureBreakdown,
      },
      timing: {
        totalElapsedMs,
        dispatchPhaseMs: dispatchElapsedMs,
        createOrder: latencyStats(metrics.createOrderMs),
        statusTransition: latencyStats(metrics.statusTransitionMs),
        riderLocation: latencyStats(metrics.riderLocationMs),
        acceptOffer: latencyStats(metrics.acceptOfferMs),
      },
      invariantsPassed:
        doubleAssignments === 0 && capacityViolations === 0 && acceptedCount === opts.orders,
      disclaimer:
        'This 200-order / 100-rider simulation validates correctness and local latency only. ' +
        'It does NOT certify 50,000 orders/day production capacity.',
    };

    if (opts.output) {
      const outPath = path.resolve(opts.output);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(summary, null, 2), 'utf8');
    }

    console.log('\n=== Tomato Live Dispatch Simulator Report ===');
    console.log(`Run ID:             ${summary.runId}`);
    console.log(`Config:             ${opts.orders} orders | ${opts.riders} riders (cap ${opts.capacity}) | concurrency ${opts.concurrency}`);
    console.log(`Orders created:     ${summary.outcomes.ordersCreated}/${opts.orders}`);
    console.log(`Offers created:     ${summary.outcomes.offersCreated}`);
    console.log(`Orders assigned:    ${summary.outcomes.ordersAssigned}`);
    console.log(`Double assignments: ${summary.outcomes.doubleAssignments}`);
    console.log(`Capacity violations:${summary.outcomes.capacityViolations}`);
    console.log(`Failures:           ${summary.outcomes.failureCount}`);
    console.log(`Dispatch phase ms:  ${summary.timing.dispatchPhaseMs}`);
    console.log(`Total elapsed ms:   ${summary.timing.totalElapsedMs}`);
    console.log(`Create order p95:   ${summary.timing.createOrder.p95Ms} ms`);
    console.log(`Accept offer p95:   ${summary.timing.acceptOffer.p95Ms} ms`);
    console.log(`Invariants passed:  ${summary.invariantsPassed}`);
    console.log(`Note:               ${summary.disclaimer}\n`);
    if (opts.output) {
      console.log(`JSON summary saved: ${path.resolve(opts.output)}`);
    }

    if (doubleAssignments > 0 || capacityViolations > 0) {
      process.exitCode = 1;
    }
  } finally {
    // Non-destructively deactivate this run's synthetic riders/restaurants so they
    // never interfere with subsequent local tests or dispatches (zero DELETE statements).
    if (ridersCreated.length) {
      await runPool(ridersCreated, Math.min(opts.concurrency, ridersCreated.length), async (rider) => {
        await apiRequest(baseUrl, 'PATCH', '/api/riders/availability', {
          token: rider.token,
          body: { isAvailable: false },
        }).catch(() => {});
      });
      if (db) {
        await db
          .query(
            `UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = ANY($1::uuid[])`,
            [ridersCreated.map((r) => r.riderId)]
          )
          .catch(() => {});
      }
    }
    if (restaurantsCreated.length) {
      await runPool(
        restaurantsCreated,
        Math.min(opts.concurrency, restaurantsCreated.length),
        async (rest) => {
          await apiRequest(baseUrl, 'PATCH', '/api/restaurants/me/status', {
            token: rest.token,
            body: { isOpen: false },
          }).catch(() => {});
        }
      );
    }
    if (server) await new Promise((resolve) => server.close(resolve));
    if (db) await db.closePool();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Simulator failed:', err.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, assertSafeTarget, assertSafeDatabaseUrl, latencyStats };
