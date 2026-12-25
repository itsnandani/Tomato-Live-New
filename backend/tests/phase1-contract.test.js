/**
 * Phase 1 API Contract Alignment Integration Tests
 * Verifies all 6 exact competition endpoints plus preservation of existing frontend routes.
 */
const request = require('supertest');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';

const app = require('../src/app');
const db = require('../src/config/db');
const { runMigrations } = require('../src/utils/migrate');

let dbAvailable = false;
const ctx = {};
const unique = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

beforeAll(async () => {
  const health = await db.healthCheck();
  if (health.status !== 'ok') {
    console.warn(`PostgreSQL unavailable (${health.message}) — skipping Phase 1 DB tests.`);
    return;
  }
  dbAvailable = true;
  await runMigrations();
});

afterAll(async () => {
  if (dbAvailable && ctx.restaurantToken) {
    await request(app)
      .patch('/api/restaurants/me/status')
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ isOpen: false })
      .catch(() => {});
  }
  if (dbAvailable && ctx.riderAToken) {
    await request(app)
      .patch('/api/riders/availability')
      .set('Authorization', `Bearer ${ctx.riderAToken}`)
      .send({ isAvailable: false })
      .catch(() => {});
  }
  if (dbAvailable && ctx.riderBToken) {
    await request(app)
      .patch('/api/riders/availability')
      .set('Authorization', `Bearer ${ctx.riderBToken}`)
      .send({ isAvailable: false })
      .catch(() => {});
  }
  await db.closePool();
});

const itDb = (name, fn) =>
  test(name, async () => {
    if (!dbAvailable) return;
    await fn();
  });

describe('Phase 1 — Competition API Contract Endpoints', () => {
  test('GET /docs and GET /api-docs serve OpenAPI UI & JSON with all new paths', async () => {
    const docsUi = await request(app).get('/docs/');
    expect(docsUi.status).toBe(200);
    expect(docsUi.text).toMatch(/Swagger UI|Tomato Live API Docs/i);

    const apiDocsUi = await request(app).get('/api-docs/');
    expect(apiDocsUi.status).toBe(200);

    const docsJson = await request(app).get('/docs.json');
    expect(docsJson.status).toBe(200);
    expect(docsJson.body.paths['/api/orders/{id}/status']?.post).toBeTruthy();
    expect(docsJson.body.paths['/api/orders/{id}/status']?.patch).toBeTruthy();
    expect(docsJson.body.paths['/api/riders/{id}/location']?.post).toBeTruthy();
    expect(docsJson.body.paths['/api/riders/{id}/offers']?.get).toBeTruthy();
    expect(docsJson.body.paths['/api/riders/{id}/offers/{offerId}/accept']?.post).toBeTruthy();
    expect(docsJson.body.paths['/api/support/ask']?.post).toBeTruthy();
    expect(docsJson.body.paths['/api/support/chat']?.post).toBeTruthy();
  });

  itDb('sets up isolated customer, other customer, restaurant, menu, and 2 riders', async () => {
    const id = unique();

    const cust = await request(app).post('/api/auth/register/customer').send({
      email: `p1_cust_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'P1 Customer',
    });
    expect(cust.status).toBe(201);
    ctx.customerToken = cust.body.data.token;

    const otherCust = await request(app).post('/api/auth/register/customer').send({
      email: `p1_other_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'P1 Other Customer',
    });
    expect(otherCust.status).toBe(201);
    ctx.otherCustomerToken = otherCust.body.data.token;

    const rest = await request(app).post('/api/auth/register/restaurant').send({
      email: `p1_rest_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'P1 Owner',
      restaurantName: `P1 Kitchen ${id}`,
      cuisineType: 'Indian',
      address: '100 CMH Road, Bengaluru',
      latitude: 12.9784,
      longitude: 77.6408,
    });
    expect(rest.status).toBe(201);
    ctx.restaurantToken = rest.body.data.token;
    ctx.restaurantId = rest.body.data.restaurant.id;

    const item = await request(app)
      .post('/api/restaurants/me/menu')
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ name: 'P1 Masala Dosa', priceCents: 15000, isVeg: true });
    expect(item.status).toBe(201);
    ctx.menuItemId = item.body.data.id;

    const riderA = await request(app).post('/api/auth/register/rider').send({
      email: `p1_rA_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'P1 Rider A',
    });
    expect(riderA.status).toBe(201);
    ctx.riderAToken = riderA.body.data.token;
    ctx.riderAId = riderA.body.data.rider.id;

    const riderB = await request(app).post('/api/auth/register/rider').send({
      email: `p1_rB_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'P1 Rider B',
    });
    expect(riderB.status).toBe(201);
    ctx.riderBToken = riderB.body.data.token;
    ctx.riderBId = riderB.body.data.rider.id;

    const order = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({
        restaurantId: ctx.restaurantId,
        items: [{ menuItemId: ctx.menuItemId, quantity: 1 }],
        deliveryAddress: '100 MG Road, Bengaluru',
        deliveryLatitude: 12.9716,
        deliveryLongitude: 77.6412,
      });
    expect(order.status).toBe(201);
    ctx.orderId = order.body.data.id;
    ctx.orderNumber = order.body.data.order_number;
  });

  itDb('POST /api/riders/:id/location enforces auth, ownership, and input validation', async () => {
    // Unauthenticated -> 401
    const unauth = await request(app)
      .post(`/api/riders/${ctx.riderAId}/location`)
      .send({ latitude: 12.9784, longitude: 77.6408 });
    expect(unauth.status).toBe(401);

    // Wrong role (customer) -> 403
    const wrongRole = await request(app)
      .post(`/api/riders/${ctx.riderAId}/location`)
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({ latitude: 12.9784, longitude: 77.6408 });
    expect(wrongRole.status).toBe(403);

    // Another rider tries updating rider A -> 403
    const crossRider = await request(app)
      .post(`/api/riders/${ctx.riderAId}/location`)
      .set('Authorization', `Bearer ${ctx.riderBToken}`)
      .send({ latitude: 12.9784, longitude: 77.6408 });
    expect(crossRider.status).toBe(403);

    // Invalid UUID -> 400
    const badId = await request(app)
      .post('/api/riders/not-a-uuid/location')
      .set('Authorization', `Bearer ${ctx.riderAToken}`)
      .send({ latitude: 12.9784, longitude: 77.6408 });
    expect(badId.status).toBe(400);

    // Invalid coordinates -> 400
    const badCoords = await request(app)
      .post(`/api/riders/${ctx.riderAId}/location`)
      .set('Authorization', `Bearer ${ctx.riderAToken}`)
      .send({ latitude: 999, longitude: 77.6408 });
    expect(badCoords.status).toBe(400);

    // Valid update on exact competition endpoint -> 200 (flat contract shape)
    const ok = await request(app)
      .post(`/api/riders/${ctx.riderAId}/location`)
      .set('Authorization', `Bearer ${ctx.riderAToken}`)
      .send({ latitude: 12.9784, longitude: 77.6408, isAvailable: true });
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(ok.body.rider_id).toBe(ctx.riderAId);
    expect(typeof ok.body.latitude).toBe('number');
    expect(typeof ok.body.longitude).toBe('number');
    expect(ok.body.latitude).toBeCloseTo(12.9784, 4);
    expect(ok.body.longitude).toBeCloseTo(77.6408, 4);
    expect(ok.body.status).toBe('online');
    expect(typeof ok.body.is_online).toBe('boolean');
    expect(Array.isArray(ok.body.active_order_ids)).toBe(true);
    expect(ok.body.success).toBeUndefined();

    // Preserved legacy endpoint still returns { success, data } -> 200
    const legacy = await request(app)
      .post('/api/riders/location')
      .set('Authorization', `Bearer ${ctx.riderAToken}`)
      .send({ latitude: 12.9784, longitude: 77.6408, isAvailable: true });
    expect(legacy.status).toBe(200);
    expect(legacy.body.success).toBe(true);
    expect(legacy.body.data.rider.id).toBe(ctx.riderAId);
  });

  itDb('POST /api/orders/:id/status works and enforces auth/validation (PATCH preserved)', async () => {
    // Unauthenticated -> 401
    const unauth = await request(app)
      .post(`/api/orders/${ctx.orderId}/status`)
      .send({ status: 'CONFIRMED' });
    expect(unauth.status).toBe(401);

    // Invalid status enum -> 400
    const badStatus = await request(app)
      .post(`/api/orders/${ctx.orderId}/status`)
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ status: 'BOGUS_STATUS' });
    expect(badStatus.status).toBe(400);

    // Customer cannot confirm order -> 403
    const forbiddenCust = await request(app)
      .post(`/api/orders/${ctx.orderId}/status`)
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({ status: 'CONFIRMED' });
    expect(forbiddenCust.status).toBe(403);

    // Valid POST transition PLACED -> CONFIRMED -> 200 (flat contract shape)
    const confirm = await request(app)
      .post(`/api/orders/${ctx.orderId}/status`)
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ status: 'CONFIRMED' });
    expect(confirm.status).toBe(200);
    expect(confirm.body.id).toBe(ctx.orderId);
    expect(confirm.body.status).toBe('CONFIRMED');
    expect(typeof confirm.body.order_number).toBe('string');
    expect(confirm.body.order.id).toBe(ctx.orderId);
    expect(confirm.body.success).toBeUndefined();

    // Preserved PATCH transition CONFIRMED -> PREPARING -> 200 ({ success, data })
    const prep = await request(app)
      .patch(`/api/orders/${ctx.orderId}/status`)
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ status: 'PREPARING' });
    expect(prep.status).toBe(200);
    expect(prep.body.success).toBe(true);
    expect(prep.body.data.status).toBe('PREPARING');

    // Valid POST transition PREPARING -> READY_FOR_PICKUP triggers dispatch
    const ready = await request(app)
      .post(`/api/orders/${ctx.orderId}/status`)
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ status: 'READY_FOR_PICKUP' });
    expect(ready.status).toBe(200);
    expect(ready.body.id).toBe(ctx.orderId);
    expect(ready.body.status).toBe('READY_FOR_PICKUP');
  });

  itDb('GET /api/riders/:id/offers and POST /api/riders/:id/offers/:offerId/accept enforce ownership', async () => {
    // Unauthenticated -> 401
    expect((await request(app).get(`/api/riders/${ctx.riderAId}/offers`)).status).toBe(401);

    // Other rider denied -> 403
    const crossList = await request(app)
      .get(`/api/riders/${ctx.riderAId}/offers`)
      .set('Authorization', `Bearer ${ctx.riderBToken}`);
    expect(crossList.status).toBe(403);

    // Invalid UUID -> 400
    const badListId = await request(app)
      .get('/api/riders/bad-uuid/offers')
      .set('Authorization', `Bearer ${ctx.riderAToken}`);
    expect(badListId.status).toBe(400);

    // Valid GET offers returns top-level { offers: [{ offer_id, order_id, ... }] }
    const offersRes = await request(app)
      .get(`/api/riders/${ctx.riderAId}/offers`)
      .set('Authorization', `Bearer ${ctx.riderAToken}`);
    expect(offersRes.status).toBe(200);
    expect(Array.isArray(offersRes.body.offers)).toBe(true);
    expect(offersRes.body.success).toBeUndefined();
    const offer = offersRes.body.offers.find((o) => o.order_id === ctx.orderId);
    expect(offer).toBeTruthy();
    expect(typeof offer.offer_id).toBe('string');
    expect(typeof offer.order_id).toBe('string');
    expect(typeof offer.distance_km).toBe('number');
    expect(offer.status).toBe('PENDING');
    ctx.offerId = offer.offer_id;

    // Preserved legacy dispatch endpoint still returns { success, data }
    const legacyOffers = await request(app)
      .get('/api/dispatch/offers/pending')
      .set('Authorization', `Bearer ${ctx.riderAToken}`);
    expect(legacyOffers.status).toBe(200);
    expect(legacyOffers.body.success).toBe(true);
    expect(legacyOffers.body.data.some((o) => o.id === ctx.offerId)).toBe(true);

    // Unauthenticated accept -> 401
    expect(
      (await request(app).post(`/api/riders/${ctx.riderAId}/offers/${ctx.offerId}/accept`)).status
    ).toBe(401);

    // Rider B tries accepting Rider A's offer under Rider A's path -> 403
    const crossAccept = await request(app)
      .post(`/api/riders/${ctx.riderAId}/offers/${ctx.offerId}/accept`)
      .set('Authorization', `Bearer ${ctx.riderBToken}`);
    expect(crossAccept.status).toBe(403);

    // Rider B tries accepting Rider A's offer under Rider B's own path -> 403 (service check)
    const crossOfferAccept = await request(app)
      .post(`/api/riders/${ctx.riderBId}/offers/${ctx.offerId}/accept`)
      .set('Authorization', `Bearer ${ctx.riderBToken}`);
    expect(crossOfferAccept.status).toBe(403);

    // Invalid offerId UUID -> 400
    const badOfferId = await request(app)
      .post(`/api/riders/${ctx.riderAId}/offers/invalid-offer-id/accept`)
      .set('Authorization', `Bearer ${ctx.riderAToken}`);
    expect(badOfferId.status).toBe(400);

    // Valid accept -> 200 (flat contract shape) and order ASSIGNED
    const acceptOk = await request(app)
      .post(`/api/riders/${ctx.riderAId}/offers/${ctx.offerId}/accept`)
      .set('Authorization', `Bearer ${ctx.riderAToken}`);
    expect(acceptOk.status).toBe(200);
    expect(acceptOk.body.offer_id).toBe(ctx.offerId);
    expect(acceptOk.body.order_id).toBe(ctx.orderId);
    expect(acceptOk.body.rider_id).toBe(ctx.riderAId);
    expect(acceptOk.body.status).toBe('ASSIGNED');
    expect(acceptOk.body.order.status).toBe('ASSIGNED');
    expect(acceptOk.body.success).toBeUndefined();

    // Duplicate accept -> 409
    const dupAccept = await request(app)
      .post(`/api/riders/${ctx.riderAId}/offers/${ctx.offerId}/accept`)
      .set('Authorization', `Bearer ${ctx.riderAToken}`);
    expect(dupAccept.status).toBe(409);
  });

  itDb('POST /api/support/ask accepts question or message and enforces isolation (chat preserved)', async () => {
    // Unauthenticated -> 401
    expect(
      (await request(app).post('/api/support/ask').send({ question: 'Where is my order?' })).status
    ).toBe(401);

    // Missing both question & message -> 400
    const badBody = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({});
    expect(badBody.status).toBe(400);

    // Valid ask using `question` (flat contract shape with answer & reply)
    const askQ = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({ question: `Where is my order ${ctx.orderNumber}?` });
    expect(askQ.status).toBe(200);
    expect(typeof askQ.body.answer).toBe('string');
    expect(askQ.body.answer).toBe(askQ.body.reply);
    expect(askQ.body.answer).toContain(ctx.orderNumber);
    expect(askQ.body.order_context.orderNumber).toBe(ctx.orderNumber);
    expect(typeof askQ.body.intent).toBe('string');
    expect(typeof askQ.body.source).toBe('string');
    expect(askQ.body.success).toBeUndefined();

    // Valid ask using `message`
    const askM = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({ message: `Delay check for ${ctx.orderNumber}` });
    expect(askM.status).toBe(200);
    expect(askM.body.intent).toBe('DELAY_INQUIRY');
    expect(typeof askM.body.answer).toBe('string');

    // Cross-customer isolation: other customer cannot inspect ctx.orderNumber
    const leak = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${ctx.otherCustomerToken}`)
      .send({ question: `Status of ${ctx.orderNumber}` });
    expect(leak.status).toBe(200);
    expect(leak.body.order_context).toBeNull();

    // Preserved legacy endpoint still returns { success, data } -> 200
    const legacy = await request(app)
      .post('/api/support/chat')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({ message: `Where is my order ${ctx.orderNumber}?` });
    expect(legacy.status).toBe(200);
    expect(legacy.body.success).toBe(true);
    expect(legacy.body.data.orderContext.orderNumber).toBe(ctx.orderNumber);
  });
});
