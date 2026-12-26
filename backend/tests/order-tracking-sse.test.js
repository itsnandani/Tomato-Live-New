/**
 * Phase 2 (M5) — Authenticated SSE Order Tracking Integration Tests
 * Verifies GET /api/orders/:id/track headers, auth, ownership, live event delivery
 * (snapshot, status, rider location, ETA), disconnect cleanup, and OpenAPI docs.
 */
const http = require('http');
const request = require('supertest');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';

const app = require('../src/app');
const db = require('../src/config/db');
const orderStream = require('../src/sockets/orderStream');
const { runMigrations } = require('../src/utils/migrate');

let dbAvailable = false;
let httpServer;
let baseUrl;
const ctx = {};
const unique = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

function openSse(url, token) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      url,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' } },
      (res) => {
        const events = [];
        let buffer = '';

        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() || '';
          for (const block of blocks) {
            if (!block.trim() || block.startsWith(':')) continue;
            const lines = block.split('\n');
            let event = 'message';
            let dataRaw = '';
            for (const line of lines) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              if (line.startsWith('data:')) dataRaw += line.slice(5).trim();
            }
            if (dataRaw) {
              events.push({ event, data: JSON.parse(dataRaw) });
            }
          }
        });

        const waitForEvent = (eventName, timeoutMs = 4000) =>
          new Promise((resWait, rejWait) => {
            const started = Date.now();
            const timer = setInterval(() => {
              const found = events.find((e) => e.event === eventName);
              if (found) {
                clearInterval(timer);
                resWait(found.data);
              } else if (Date.now() - started > timeoutMs) {
                clearInterval(timer);
                rejWait(new Error(`Timed out waiting for SSE event '${eventName}'`));
              }
            }, 25);
          });

        resolve({ req, res, events, waitForEvent, close: () => req.destroy() });
      }
    );
    req.on('error', reject);
  });
}

beforeAll(async () => {
  const health = await db.healthCheck();
  if (health.status !== 'ok') {
    console.warn(`PostgreSQL unavailable (${health.message}) — skipping SSE tests.`);
    return;
  }
  dbAvailable = true;
  await runMigrations();

  httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
});

afterAll(async () => {
  orderStream.closeAllStreams();
  if (dbAvailable && ctx.riderId) {
    await db
      .query(`UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = $1`, [
        ctx.riderId,
      ])
      .catch(() => {});
  }
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
  }
  await db.closePool();
});

const itDb = (name, fn) =>
  test(name, async () => {
    if (!dbAvailable) return;
    await fn();
  });

describe('Phase 2 (M5) — SSE Order Tracking Endpoint', () => {
  test('OpenAPI /docs.json documents GET /api/orders/{id}/track as text/event-stream', async () => {
    const res = await request(app).get('/docs.json');
    expect(res.status).toBe(200);
    const trackOp = res.body.paths['/api/orders/{id}/track']?.get;
    expect(trackOp).toBeTruthy();
    expect(trackOp.responses['200'].content['text/event-stream']).toBeTruthy();
    expect(trackOp.responses['401']).toBeTruthy();
    expect(trackOp.responses['403']).toBeTruthy();
    expect(trackOp.responses['404']).toBeTruthy();
  });

  itDb('enforces authentication and ownership, streams snapshot/status/location/ETA, and cleans up on disconnect', async () => {
    const id = unique();

    const cust = await request(app).post('/api/auth/register/customer').send({
      email: `sse_cust_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'SSE Customer',
    });
    const otherCust = await request(app).post('/api/auth/register/customer').send({
      email: `sse_other_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'SSE Other',
    });
    const rest = await request(app).post('/api/auth/register/restaurant').send({
      email: `sse_rest_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'SSE Owner',
      restaurantName: `SSE Kitchen ${id}`,
      cuisineType: 'South Indian',
      address: '10 Indiranagar, Bengaluru',
      latitude: 12.9784,
      longitude: 77.6408,
    });
    const rider = await request(app).post('/api/auth/register/rider').send({
      email: `sse_rider_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'SSE Rider',
      maxActiveOrders: 2,
    });

    ctx.customerToken = cust.body.data.token;
    ctx.otherToken = otherCust.body.data.token;
    ctx.restaurantToken = rest.body.data.token;
    ctx.riderToken = rider.body.data.token;
    ctx.riderId = rider.body.data.rider.id;

    const item = await request(app)
      .post('/api/restaurants/me/menu')
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ name: 'SSE Dosa', priceCents: 12000, isVeg: true });

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({
        restaurantId: rest.body.data.restaurant.id,
        items: [{ menuItemId: item.body.data.id, quantity: 1 }],
        deliveryAddress: '42 Indiranagar, Bengaluru',
        deliveryLatitude: 12.9716,
        deliveryLongitude: 77.6412,
      });
    const orderId = orderRes.body.data.id;

    // 1. Unauthenticated -> 401
    const unauth = await request(app).get(`/api/orders/${orderId}/track`);
    expect(unauth.status).toBe(401);

    // 2. Unauthorized other customer -> 403
    const forbiddenCust = await request(app)
      .get(`/api/orders/${orderId}/track`)
      .set('Authorization', `Bearer ${ctx.otherToken}`);
    expect(forbiddenCust.status).toBe(403);

    // 3. Unassigned rider -> 403
    const forbiddenRider = await request(app)
      .get(`/api/orders/${orderId}/track`)
      .set('Authorization', `Bearer ${ctx.riderToken}`);
    expect(forbiddenRider.status).toBe(403);

    // 4. Customer opens live SSE stream
    const stream = await openSse(`${baseUrl}/api/orders/${orderId}/track`, ctx.customerToken);
    expect(stream.res.statusCode).toBe(200);
    expect(stream.res.headers['content-type']).toMatch(/text\/event-stream/i);
    expect(stream.res.headers['cache-control']).toMatch(/no-cache/i);
    expect(stream.res.headers['x-accel-buffering']).toBe('no');

    const snapshot = await stream.waitForEvent('snapshot');
    expect(snapshot.orderId).toBe(orderId);
    expect(snapshot.status).toBe('PLACED');
    expect(orderStream.getSubscriberCount(orderId)).toBe(1);

    // 5. Status transition streams order:status_updated
    const statusRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ status: 'CONFIRMED' });
    expect(statusRes.status).toBe(200);

    const statusEvent = await stream.waitForEvent('order:status_updated');
    expect(statusEvent.orderId).toBe(orderId);
    expect(statusEvent.status).toBe('CONFIRMED');

    // 6. Rider GPS ping on assigned order streams order:rider_location & order:eta_updated
    await db.query(`UPDATE orders SET rider_id = $1, status = 'ASSIGNED' WHERE id = $2`, [
      ctx.riderId,
      orderId,
    ]);
    await request(app)
      .post(`/api/riders/${ctx.riderId}/location`)
      .set('Authorization', `Bearer ${ctx.riderToken}`)
      .send({ latitude: 12.9742, longitude: 77.6409, isAvailable: true });

    const locEvent = await stream.waitForEvent('order:rider_location');
    expect(locEvent.orderId).toBe(orderId);
    expect(locEvent.latitude).toBeCloseTo(12.9742, 4);

    const etaEvent = await stream.waitForEvent('order:eta_updated');
    expect(etaEvent.orderId).toBe(orderId);
    expect(etaEvent.eta).toBeTruthy();

    // 7. Disconnect cleans up subscriber registry
    stream.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(orderStream.getSubscriberCount(orderId)).toBe(0);
  });
});
