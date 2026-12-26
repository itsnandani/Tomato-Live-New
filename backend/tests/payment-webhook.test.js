/**
 * Phase 2 Task 2 — Payment Webhook Contract & Security Integration Tests
 * Verifies strict X-Signature over exact raw bytes, ±300s freshness, canonical minor-unit
 * amount cross-checks, provider allowlist & binding, Stripe/Razorpay/legacy compatibility,
 * concurrent idempotency, failure audit persistence, and real PostgreSQL transaction rollback.
 */
const request = require('supertest');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';

const app = require('../src/app');
const db = require('../src/config/db');
const config = require('../src/config/env');
const { computeHmacSha256 } = require('../src/utils/crypto');
const logger = require('../src/utils/logger');
const paymentService = require('../src/services/payment.service');
const { runMigrations } = require('../src/utils/migrate');

let dbAvailable = false;
const ctx = {};
const unique = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

function signEvaluatorHeader(
  rawBodyStr,
  timestamp = Math.floor(Date.now() / 1000),
  secret = config.payment.webhookSecret
) {
  const sig = computeHmacSha256(secret, `${timestamp}.${rawBodyStr}`);
  return `t=${timestamp},v1=${sig}`;
}

async function createOrder(idSuffix) {
  const orderRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${ctx.customerToken}`)
    .send({
      restaurantId: ctx.restaurantId,
      items: [{ menuItemId: ctx.menuItemId, quantity: 1 }],
      deliveryAddress: `10 Webhook Way ${idSuffix}, Bengaluru`,
      deliveryLatitude: 12.9716,
      deliveryLongitude: 77.6412,
    });
  expect(orderRes.status).toBe(201);
  return orderRes.body.data;
}

async function createOrderWithPayment(idSuffix, provider = 'mock') {
  const order = await createOrder(idSuffix);
  const initRes = await request(app)
    .post(`/api/payments/orders/${order.id}/initiate`)
    .set('Authorization', `Bearer ${ctx.customerToken}`)
    .send({ provider });
  expect(initRes.status).toBe(200);

  return {
    orderId: order.id,
    payment: initRes.body.data,
    amountCents: Number(initRes.body.data.amount_cents),
  };
}

beforeAll(async () => {
  const health = await db.healthCheck();
  if (health.status !== 'ok') {
    console.warn(`PostgreSQL unavailable (${health.message}) — skipping payment webhook DB tests.`);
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
  await db.closePool();
});

const itDb = (name, fn) =>
  test(name, async () => {
    if (!dbAvailable) return;
    await fn();
  });

function majorFromCents(cents) {
  return Number((cents / 100).toFixed(2));
}

function majorRawLiteral(cents) {
  return (cents / 100).toFixed(1);
}

async function createOrderWithExactTotal(totalCents, idSuffix, provider = 'mock') {
  const order = await createOrder(idSuffix);
  const initRes = await request(app)
    .post(`/api/payments/orders/${order.id}/initiate`)
    .set('Authorization', `Bearer ${ctx.customerToken}`)
    .send({ provider });
  expect(initRes.status).toBe(200);

  if (Number(initRes.body.data.amount_cents) !== totalCents) {
    await db.query('UPDATE orders SET total_cents = $1 WHERE id = $2', [totalCents, order.id]);
    await db.query('UPDATE payments SET amount_cents = $1 WHERE order_id = $2', [totalCents, order.id]);
  }
  const refreshed = await db.query('SELECT * FROM payments WHERE order_id = $1', [order.id]);
  return {
    orderId: order.id,
    payment: refreshed.rows[0],
    amountCents: Number(refreshed.rows[0].amount_cents),
  };
}

describe('Phase 2 Task 2 — Payment Webhook Contract & Security', () => {
  test('Swagger /docs.json documents signature headers, provider route, INR major-unit data.amount, and error codes', async () => {
    const res = await request(app).get('/docs.json');
    expect(res.status).toBe(200);

    const webhookOp = res.body.paths['/api/payments/webhook']?.post;
    expect(webhookOp).toBeTruthy();
    const headerNames = (webhookOp.parameters || []).map((p) => p.name);
    expect(headerNames).toContain('X-Signature');
    expect(headerNames).toContain('x-webhook-signature');
    expect(headerNames).toContain('x-razorpay-signature');
    expect(headerNames).toContain('stripe-signature');
    expect(headerNames).toContain('X-Payment-Provider');
    expect(webhookOp.responses['200']).toBeTruthy();
    expect(webhookOp.responses['400']).toBeTruthy();
    expect(webhookOp.responses['401']).toBeTruthy();
    expect(webhookOp.responses['404']).toBeTruthy();
    expect(webhookOp.responses['409']).toBeTruthy();
    expect(webhookOp.description).toContain('at least one of `amount`, `amountCents`, or `amount_cents`');
    expect(res.body.paths['/api/payments/webhook/{provider}']?.post).toBeTruthy();
  });

  itDb('sets up isolated customer, restaurant, and menu item', async () => {
    const id = unique();
    const cust = await request(app).post('/api/auth/register/customer').send({
      email: `p2_wh_cust_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'WH Customer',
    });
    expect(cust.status).toBe(201);
    ctx.customerToken = cust.body.data.token;

    const rest = await request(app).post('/api/auth/register/restaurant').send({
      email: `p2_wh_rest_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'WH Owner',
      restaurantName: `WH Kitchen ${id}`,
      cuisineType: 'Indian',
      address: '100 CMH Road, Bengaluru',
      latitude: 12.9784,
      longitude: 77.6408,
    });
    expect(rest.status).toBe(201);
    ctx.restaurantToken = rest.body.data.token;
    ctx.restaurantId = rest.body.data.restaurant.id;

    // 40000 item + 4000 delivery + 2000 tax = 46000 paise (INR 460.00)
    const item = await request(app)
      .post('/api/restaurants/me/menu')
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ name: 'WH Biryani', priceCents: 40000, isVeg: false });
    expect(item.status).toBe(201);
    ctx.menuItemId = item.body.data.id;
  });

  itDb('accepts valid X-Signature over exact raw bytes with whitespace and INR major-unit data.amount', async () => {
    const { orderId, amountCents } = await createOrderWithPayment(unique());
    expect(amountCents % 100).toBe(0);
    const eventId = `evt_eval_valid_${unique()}`;
    const rawBody = `{\n  "id": "${eventId}",\n  "type": "payment.succeeded",\n  "data": {  "order_id": "${orderId}",  "amount": ${majorRawLiteral(amountCents)} }\n}`;

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(rawBody))
      .send(rawBody);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.processed).toBe(true);
    expect(res.body.data.duplicate).toBe(false);
    expect(res.body.data.orderId).toBe(orderId);
    expect(res.body.data.orderPaymentStatus).toBe('PAID');
    expect(res.body.data.payment.status).toBe('CAPTURED');
  });

  itDb('enforces exact evaluator INR major-unit contract for 25000 paise orders (250.0, 250, 2.50, amountCents, precision)', async () => {
    // 1. 25000 paise + data.amount: 250.0 -> success
    const o1 = await createOrderWithExactTotal(25000, unique());
    const r1Body = `{"id":"evt_250_dec_${unique()}","type":"payment.succeeded","data":{"order_id":"${o1.orderId}","amount":250.0}}`;
    const r1 = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(r1Body))
      .send(r1Body);
    expect(r1.status).toBe(200);
    expect(r1.body.data.processed).toBe(true);

    // 2. 25000 paise + data.amount: 250 -> success
    const o2 = await createOrderWithExactTotal(25000, unique());
    const r2Body = JSON.stringify({
      id: `evt_250_int_${unique()}`,
      type: 'payment.succeeded',
      data: { order_id: o2.orderId, amount: 250 },
    });
    const r2 = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(r2Body))
      .send(r2Body);
    expect(r2.status).toBe(200);
    expect(r2.body.data.processed).toBe(true);

    // 3. 25000 paise + data.amount: 2.50 (100x underpayment) -> reject
    const o3 = await createOrderWithExactTotal(25000, unique());
    const r3Body = `{"id":"evt_250_under_${unique()}","type":"payment.succeeded","data":{"order_id":"${o3.orderId}","amount":2.50}}`;
    const r3 = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(r3Body))
      .send(r3Body);
    expect(r3.status).toBe(400);
    expect(r3.body.error.code).toBe('AMOUNT_MISMATCH');

    // 4. 25000 paise + data.amount: 25000 (minor sent in major field — no dual-unit!) -> reject
    const r3bBody = JSON.stringify({
      id: `evt_250_dual_${unique()}`,
      type: 'payment.succeeded',
      data: { order_id: o3.orderId, amount: 25000 },
    });
    const r3b = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(r3bBody))
      .send(r3bBody);
    expect(r3b.status).toBe(400);
    expect(r3b.body.error.code).toBe('AMOUNT_MISMATCH');

    // 5. 25000 paise + data.amountCents: 25000 -> success
    const o4 = await createOrderWithExactTotal(25000, unique());
    const r4Body = JSON.stringify({
      id: `evt_250_cents_${unique()}`,
      type: 'payment.succeeded',
      data: { order_id: o4.orderId, amountCents: 25000 },
    });
    const r4 = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(r4Body))
      .send(r4Body);
    expect(r4.status).toBe(200);
    expect(r4.body.data.processed).toBe(true);

    // 6. data.amount: 250 + data.amountCents: 250 -> reject (conflict)
    const r5Body = JSON.stringify({
      id: `evt_250_conflict_${unique()}`,
      type: 'payment.succeeded',
      data: { order_id: o3.orderId, amount: 250, amountCents: 250 },
    });
    const r5 = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(r5Body))
      .send(r5Body);
    expect(r5.status).toBe(400);
    expect(r5.body.error.code).toBe('AMOUNT_MISMATCH');

    // 7. Excessive decimal precision (250.123, 250.005) -> reject
    for (const badPrec of [250.123, 250.005, 0]) {
      const rpBody = JSON.stringify({
        id: `evt_250_prec_${unique()}`,
        type: 'payment.succeeded',
        data: { order_id: o3.orderId, amount: badPrec },
      });
      const rp = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signEvaluatorHeader(rpBody))
        .send(rpBody);
      expect(rp.status).toBe(400);
      expect(rp.body.error.code).toBe('AMOUNT_MISMATCH');
    }

    // Order o3 must still be PENDING after all rejections
    const o3Check = await db.query('SELECT payment_status FROM orders WHERE id = $1', [o3.orderId]);
    expect(o3Check.rows[0].payment_status).toBe('PENDING');

    // 8. data.amount: 250 + data.amountCents: 25000 -> success
    const r6Body = JSON.stringify({
      id: `evt_250_agree_${unique()}`,
      type: 'payment.succeeded',
      data: { order_id: o3.orderId, amount: 250, amountCents: 25000 },
    });
    const r6 = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(r6Body))
      .send(r6Body);
    expect(r6.status).toBe(200);
    expect(r6.body.data.processed).toBe(true);
  });

  itDb('rejects 100x underpayment, missing amount on payment.succeeded, and conflicting amount fields', async () => {
    const { orderId, amountCents } = await createOrderWithPayment(unique());
    const underpaymentMajor = majorFromCents(Math.floor(amountCents / 100));

    const cases = [
      {
        label: '100x underpayment in major units',
        data: { order_id: orderId, amount: underpaymentMajor },
        code: 'AMOUNT_MISMATCH',
      },
      {
        label: 'missing amount on payment.succeeded',
        data: { order_id: orderId },
        code: 'AMOUNT_REQUIRED',
      },
      {
        label: 'excessive precision amount (3 decimals)',
        data: { order_id: orderId, amount: majorFromCents(amountCents) + 0.005 },
        code: 'AMOUNT_MISMATCH',
      },
      {
        label: 'negative amount',
        data: { order_id: orderId, amount: -majorFromCents(amountCents) },
        code: 'AMOUNT_MISMATCH',
      },
      {
        label: 'zero amount on non-zero payment',
        data: { order_id: orderId, amount: 0 },
        code: 'AMOUNT_MISMATCH',
      },
      {
        label: 'string amount',
        data: { order_id: orderId, amount: String(majorFromCents(amountCents)) },
        code: 'AMOUNT_MISMATCH',
      },
      {
        label: 'conflicting amount and amountCents',
        data: { order_id: orderId, amount: 1, amountCents },
        code: 'AMOUNT_MISMATCH',
      },
      {
        label: 'conflicting amountCents and amount_cents',
        data: { order_id: orderId, amountCents, amount_cents: amountCents - 1 },
        code: 'AMOUNT_MISMATCH',
      },
      {
        label: 'conflicting amount and amount_cents',
        data: { order_id: orderId, amount: majorFromCents(amountCents), amount_cents: 1 },
        code: 'AMOUNT_MISMATCH',
      },
      {
        label: 'mismatched currency',
        data: { order_id: orderId, amount: majorFromCents(amountCents), currency: 'USD' },
        code: 'CURRENCY_MISMATCH',
      },
    ];

    for (const tc of cases) {
      const eventId = `evt_amt_${unique()}`;
      const rawBody = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: tc.data });
      const res = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signEvaluatorHeader(rawBody))
        .send(rawBody);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(tc.code);

      // Persistent failed: audit row recorded without locking the real event_id
      const auditRes = await db.query(
        `SELECT status, signature_valid, error_message FROM webhook_events
         WHERE provider = 'mock' AND event_id LIKE $1`,
        [`failed:${eventId}:%`]
      );
      expect(auditRes.rowCount).toBe(1);
      expect(auditRes.rows[0].status).toBe('FAILED');
      expect(auditRes.rows[0].signature_valid).toBe(true);
    }

    // Order must still be PENDING
    const payCheck = await request(app)
      .get(`/api/payments/orders/${orderId}`)
      .set('Authorization', `Bearer ${ctx.customerToken}`);
    expect(payCheck.body.data.status).toBe('PENDING');

    // When all three fields agree after explicit conversion, payment succeeds
    const validRaw = JSON.stringify({
      id: `evt_amt_ok_${unique()}`,
      type: 'payment.succeeded',
      data: {
        order_id: orderId,
        amount: majorFromCents(amountCents),
        amountCents,
        amount_cents: amountCents,
        currency: 'INR',
      },
    });
    const okRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(validRaw))
      .send(validRaw);
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.processed).toBe(true);
  });

  itDb('rejects invalid signature, stale/future/millisecond timestamps, malformed X-Signature, and non-JSON rawBody bypass', async () => {
    const { orderId, amountCents } = await createOrderWithPayment(unique());
    const now = Math.floor(Date.now() / 1000);
    const makeBody = (eventId) =>
      JSON.stringify({
        id: eventId,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: majorFromCents(amountCents) },
      });

    // Wrong signature
    const b1 = makeBody(`evt_bad_sig_${unique()}`);
    const badSig = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${now},v1=${'a'.repeat(64)}`)
      .send(b1);
    expect(badSig.status).toBe(401);
    expect(badSig.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    // Wrong secret
    const wrongSecret = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(b1, now, 'wrong_secret'))
      .send(b1);
    expect(wrongSecret.status).toBe(401);

    // Stale (-301), future (+301), and millisecond timestamp (Date.now())
    for (const badTs of [now - 301, now + 301, Date.now()]) {
      const bTs = makeBody(`evt_ts_${unique()}`);
      const tsRes = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signEvaluatorHeader(bTs, badTs))
        .send(bTs);
      expect(tsRes.status).toBe(401);
      expect(tsRes.body.error.code).toBe('WEBHOOK_TIMESTAMP_OUT_OF_RANGE');
    }

    // Malformed X-Signature headers (including bare hex, v0, and multi-v1)
    const rawHex = computeHmacSha256(config.payment.webhookSecret, b1);
    const validV1 = computeHmacSha256(config.payment.webhookSecret, `${now}.${b1}`);
    for (const badHeader of [
      rawHex,
      `sha256=${rawHex}`,
      `t=notanumber,v1=${'0'.repeat(64)}`,
      `t=${now}`,
      `t=${now},v1=short`,
      `t=${now},v0=${'c'.repeat(64)},v1=${validV1}`,
      `t=${now},v1=${validV1},v1=${validV1}`,
    ]) {
      const malRes = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', badHeader)
        .send(b1);
      expect(malRes.status).toBe(401);
      expect(malRes.body.error.code).toBe('MALFORMED_WEBHOOK_SIGNATURE');
    }

    // Missing header
    const missingRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(b1);
    expect(missingRes.status).toBe(401);
    expect(missingRes.body.error.code).toBe('MISSING_WEBHOOK_SIGNATURE');

    // Non-JSON Content-Type cannot bypass raw-body verification
    const nonJsonRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'text/plain')
      .set('X-Signature', signEvaluatorHeader(b1))
      .send(b1);
    expect(nonJsonRes.status).toBe(400);
    expect(nonJsonRes.body.error.code).toBe('MISSING_RAW_BODY');

    // Response never leaks webhook secret
    const serialized = JSON.stringify([badSig.body, wrongSecret.body, missingRes.body, nonJsonRes.body]);
    expect(serialized).not.toContain(config.payment.webhookSecret);

    // Order must still be PENDING
    const payCheck = await request(app)
      .get(`/api/payments/orders/${orderId}`)
      .set('Authorization', `Bearer ${ctx.customerToken}`);
    expect(payCheck.body.data.status).toBe('PENDING');
  });

  itDb('persists invalid-signature audit row without poisoning legitimate delivery', async () => {
    const { orderId, amountCents } = await createOrderWithPayment(unique());
    const eventId = `evt_no_poison_${unique()}`;
    const rawBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: majorFromCents(amountCents) },
    });

    const forged = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=${'f'.repeat(64)}`)
      .send(rawBody);
    expect(forged.status).toBe(401);

    // Verify invalid-signature audit row actually exists in PostgreSQL
    const auditRes = await db.query(
      `SELECT provider, event_id, signature_valid, status, error_message
       FROM webhook_events WHERE provider = 'mock' AND event_id LIKE $1`,
      [`invalid:${eventId}:%`]
    );
    expect(auditRes.rowCount).toBe(1);
    expect(auditRes.rows[0].signature_valid).toBe(false);
    expect(auditRes.rows[0].status).toBe('FAILED');
    expect(auditRes.rows[0].error_message).toContain('SIGNATURE_MISMATCH');

    // Legitimate delivery succeeds
    const real = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(rawBody))
      .send(rawBody);
    expect(real.status).toBe(200);
    expect(real.body.data.processed).toBe(true);
  });

  itDb('validates provider allowlist, rejects oversized provider (>40 chars), and blocks cross-provider replay', async () => {
    const { orderId, amountCents } = await createOrderWithPayment(unique(), 'mock');
    const eventId = `evt_prov_bind_${unique()}`;
    const rawBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: majorFromCents(amountCents) },
    });
    const header = signEvaluatorHeader(rawBody);

    // Unsupported provider rejected with 400
    const badProv = await request(app)
      .post('/api/payments/webhook/evilpay')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(rawBody);
    expect(badProv.status).toBe(400);
    expect(badProv.body.error.code).toBe('UNSUPPORTED_PAYMENT_PROVIDER');

    // Oversized provider (> 40 chars) rejected cleanly with 400, NOT 500
    const longProv = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Payment-Provider', 'p'.repeat(60))
      .set('X-Signature', header)
      .send(rawBody);
    expect(longProv.status).toBe(400);
    expect(longProv.body.error.code).toBe('UNSUPPORTED_PAYMENT_PROVIDER');

    // Route param vs X-Payment-Provider header mismatch rejected with 400
    const conflictProv = await request(app)
      .post('/api/payments/webhook/mock')
      .set('Content-Type', 'application/json')
      .set('X-Payment-Provider', 'stripe')
      .set('X-Signature', header)
      .send(rawBody);
    expect(conflictProv.status).toBe(400);
    expect(conflictProv.body.error.code).toBe('PAYMENT_PROVIDER_MISMATCH');

    // Provider/payment mismatch BEFORE payment is captured (mock payment via stripe route)
    const mismatchBefore = await request(app)
      .post('/api/payments/webhook/stripe')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(rawBody);
    expect(mismatchBefore.status).toBe(400);
    expect(mismatchBefore.body.error.code).toBe('PAYMENT_PROVIDER_MISMATCH');

    // Order must still be PENDING
    const stillPending = await db.query('SELECT payment_status, version FROM orders WHERE id = $1', [orderId]);
    expect(stillPending.rows[0].payment_status).toBe('PENDING');

    // Legitimate mock delivery succeeds
    const okMock = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(rawBody);
    expect(okMock.status).toBe(200);
    expect(okMock.body.data.processed).toBe(true);

    const afterPaid = await db.query('SELECT payment_status, version FROM orders WHERE id = $1', [orderId]);
    expect(afterPaid.rows[0].payment_status).toBe('PAID');

    // Cross-provider replay via unsigned X-Payment-Provider header is blocked
    const replayHeader = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Payment-Provider', 'stripe')
      .set('X-Signature', header)
      .send(rawBody);
    expect(replayHeader.status).toBe(400);
    expect(replayHeader.body.error.code).toBe('PAYMENT_PROVIDER_MISMATCH');

    // Cross-provider replay did NOT insert a stripe row for the real event_id or mutate order version
    const stripeRow = await db.query(
      `SELECT id FROM webhook_events WHERE provider = 'stripe' AND event_id = $1`,
      [eventId]
    );
    expect(stripeRow.rowCount).toBe(0);

    const afterReplay = await db.query('SELECT version FROM orders WHERE id = $1', [orderId]);
    expect(afterReplay.rows[0].version).toBe(afterPaid.rows[0].version);
  });

  itDb('supports /api/payments/webhook/:provider with Stripe v0/multi-v1 and Razorpay headers', async () => {
    // Stripe payment + Stripe signature with v0 and rotated v1 keys
    const stripeOrder = await createOrderWithPayment(unique(), 'stripe');
    const now = Math.floor(Date.now() / 1000);
    const stripeRaw = JSON.stringify({
      id: `evt_stripe_${unique()}`,
      type: 'payment.succeeded',
      data: { order_id: stripeOrder.orderId, amount: majorFromCents(stripeOrder.amountCents) },
    });
    const oldV1 = computeHmacSha256('old_rotated_secret', `${now}.${stripeRaw}`);
    const validV1 = computeHmacSha256(config.payment.webhookSecret, `${now}.${stripeRaw}`);
    const stripeRes = await request(app)
      .post('/api/payments/webhook/stripe')
      .set('Content-Type', 'application/json')
      .set('stripe-signature', `t=${now},v0=${'b'.repeat(64)},v1=${oldV1},v1=${validV1}`)
      .send(stripeRaw);
    expect(stripeRes.status).toBe(200);
    expect(stripeRes.body.data.processed).toBe(true);
    expect(stripeRes.body.data.orderPaymentStatus).toBe('PAID');

    // Razorpay payment + x-razorpay-signature (insert payment row directly because
    // initiating a real Razorpay order now strictly requires RAZORPAY_KEY_ID/SECRET)
    const rzpBaseOrder = await createOrder(unique());
    const rzpPayRes = await db.query(
      `INSERT INTO payments (order_id, provider, provider_payment_id, amount_cents, currency, status, metadata)
       VALUES ($1, 'razorpay', $2, $3, $4, 'PENDING', $5::jsonb)
       RETURNING *`,
      [
        rzpBaseOrder.id,
        `order_rzp_test_${unique()}`,
        rzpBaseOrder.total_cents,
        config.payment.currency,
        JSON.stringify({ orderNumber: rzpBaseOrder.order_number, mode: 'razorpay' }),
      ]
    );
    const rzpOrder = {
      orderId: rzpBaseOrder.id,
      amountCents: Number(rzpPayRes.rows[0].amount_cents),
    };
    const rzpRaw = JSON.stringify({
      id: `evt_rzp_${unique()}`,
      type: 'payment.captured',
      data: { order_id: rzpOrder.orderId, amount: majorFromCents(rzpOrder.amountCents) },
    });
    const rzpSig = computeHmacSha256(config.payment.webhookSecret, rzpRaw);
    const rzpRes = await request(app)
      .post('/api/payments/webhook/razorpay')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', rzpSig)
      .send(rzpRaw);
    expect(rzpRes.status).toBe(200);
    expect(rzpRes.body.data.processed).toBe(true);
    expect(rzpRes.body.data.orderPaymentStatus).toBe('PAID');
  });

  itDb('ignores unsupported event types and handles missing payment 404 with retry after initiation', async () => {
    // Unsupported event type
    const { orderId } = await createOrderWithPayment(unique());
    const unknownRaw = JSON.stringify({
      id: `evt_unknown_${unique()}`,
      type: 'payment.unknown_custom',
      data: { order_id: orderId },
    });
    const unknownRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(unknownRaw))
      .send(unknownRaw);
    expect(unknownRes.status).toBe(200);
    expect(unknownRes.body.data.ignored).toBe(true);
    expect(unknownRes.body.data.processed).toBe(false);

    const ordAfterUnknown = await db.query('SELECT payment_status FROM orders WHERE id = $1', [orderId]);
    expect(ordAfterUnknown.rows[0].payment_status).toBe('PENDING');

    // Missing payment returns 404, records failed: audit row, and retry succeeds after /initiate
    const uninitOrder = await createOrder(unique());
    const retryEventId = `evt_retry_after_init_${unique()}`;
    const retryRaw = JSON.stringify({
      id: retryEventId,
      type: 'payment.succeeded',
      data: { order_id: uninitOrder.id, amount: majorFromCents(Number(uninitOrder.total_cents)) },
    });
    const header = signEvaluatorHeader(retryRaw);

    const missingPayRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(retryRaw);
    expect(missingPayRes.status).toBe(404);
    expect(missingPayRes.body.error.code).toBe('PAYMENT_NOT_FOUND');

    const failAudit = await db.query(
      `SELECT status, signature_valid, error_message FROM webhook_events
       WHERE provider = 'mock' AND event_id LIKE $1`,
      [`failed:${retryEventId}:%`]
    );
    expect(failAudit.rowCount).toBe(1);
    expect(failAudit.rows[0].status).toBe('FAILED');
    expect(failAudit.rows[0].error_message).toContain('PAYMENT_NOT_FOUND');

    // Initiate payment now and replay the exact same signed event
    const initRes = await request(app)
      .post(`/api/payments/orders/${uninitOrder.id}/initiate`)
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({ provider: 'mock' });
    expect(initRes.status).toBe(200);

    const retryOk = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(retryRaw);
    expect(retryOk.status).toBe(200);
    expect(retryOk.body.data.processed).toBe(true);
    expect(retryOk.body.data.orderPaymentStatus).toBe('PAID');
  });

  itDb('rejects mismatched order_id/providerPaymentId and invalid UUID', async () => {
    const { orderId, payment, amountCents } = await createOrderWithPayment(unique());
    const other = await createOrderWithPayment(unique());

    const mismatchRaw = JSON.stringify({
      id: `evt_ord_mismatch_${unique()}`,
      type: 'payment.succeeded',
      data: {
        order_id: other.orderId,
        providerPaymentId: payment.provider_payment_id,
        amount: majorFromCents(amountCents),
      },
    });
    const mismatchRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(mismatchRaw))
      .send(mismatchRaw);
    expect(mismatchRes.status).toBe(400);
    expect(mismatchRes.body.error.code).toBe('PAYMENT_ORDER_MISMATCH');

    const badUuidRaw = JSON.stringify({
      id: `evt_uuid_${unique()}`,
      type: 'payment.succeeded',
      data: { order_id: 'not-a-uuid', amount: majorFromCents(amountCents) },
    });
    const badUuidRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(badUuidRaw))
      .send(badUuidRaw);
    expect(badUuidRes.status).toBe(400);
    expect(badUuidRes.body.error.code).toBe('INVALID_WEBHOOK_PAYLOAD');

    const payCheck = await db.query('SELECT status FROM payments WHERE order_id = $1', [orderId]);
    expect(payCheck.rows[0].status).toBe('PENDING');
  });

  itDb('handles duplicate and concurrent duplicate deliveries atomically (exactly-once processing)', async () => {
    const { orderId, amountCents } = await createOrderWithPayment(unique());
    const eventId = `evt_concurrent_${unique()}`;
    const rawBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: majorFromCents(amountCents) },
    });
    const header = signEvaluatorHeader(rawBody);

    const beforeOrder = await db.query('SELECT version, payment_status FROM orders WHERE id = $1', [orderId]);
    expect(beforeOrder.rows[0].payment_status).toBe('PENDING');

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', header)
          .send(rawBody)
      )
    );

    for (const r of responses) {
      expect(r.status).toBe(200);
      expect(r.body.success).toBe(true);
    }

    expect(responses.filter((r) => r.body.data.processed === true)).toHaveLength(1);
    expect(responses.filter((r) => r.body.data.duplicate === true)).toHaveLength(4);

    const afterOrder = await db.query('SELECT version, payment_status FROM orders WHERE id = $1', [orderId]);
    expect(afterOrder.rows[0].payment_status).toBe('PAID');
    expect(afterOrder.rows[0].version).toBe(beforeOrder.rows[0].version + 1);

    const replay = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(rawBody);
    expect(replay.status).toBe(200);
    expect(replay.body.data.duplicate).toBe(true);
    expect(replay.body.data.processed).toBe(false);

    // Same event_id with DIFFERENT payload hash must return 409 without mutating order/payment state
    const otherOrder = await createOrderWithPayment(unique());
    const tamperedBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: otherOrder.orderId, amount: majorFromCents(otherOrder.amountCents) },
    });
    const conflictRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signEvaluatorHeader(tamperedBody))
      .send(tamperedBody);
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe('WEBHOOK_EVENT_CONFLICT');

    // Original event row hash unchanged; target otherOrder stays PENDING
    const otherCheck = await db.query('SELECT payment_status FROM orders WHERE id = $1', [
      otherOrder.orderId,
    ]);
    expect(otherCheck.rows[0].payment_status).toBe('PENDING');
  });

  itDb('strips generic credential fields from persisted webhook audit metadata and logs audit write failures safely', async () => {
    const { orderId, amountCents } = await createOrderWithPayment(unique());
    const eventId = `evt_sanitize_audit_${unique()}`;
    const sensitiveBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: {
        order_id: orderId,
        amount: majorFromCents(amountCents),
        password: 'super_secret_password',
        token: 'tok_secret_value',
        secret: 'wh_secret_value',
        authorization: 'Bearer sensitive_jwt',
        api_key: 'sk_live_sensitive',
        apiKey: 'sk_test_sensitive',
        'x-api-key': 'x_header_sensitive',
        note: 'keep-this-safe',
      },
    });

    // Invalid signature persists sanitized audit row
    const badRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=${'e'.repeat(64)}`)
      .send(sensitiveBody);
    expect(badRes.status).toBe(401);

    const auditRes = await db.query(
      `SELECT payload FROM webhook_events WHERE provider = 'mock' AND event_id LIKE $1`,
      [`invalid:${eventId}:%`]
    );
    expect(auditRes.rowCount).toBe(1);
    const storedData = auditRes.rows[0].payload.data;
    expect(storedData.note).toBe('keep-this-safe');
    expect(storedData.password).toBeUndefined();
    expect(storedData.token).toBeUndefined();
    expect(storedData.secret).toBeUndefined();
    expect(storedData.authorization).toBeUndefined();
    expect(storedData.api_key).toBeUndefined();
    expect(storedData.apiKey).toBeUndefined();
    expect(storedData['x-api-key']).toBeUndefined();

    // Simulate audit DB insert failure: logs sanitized warning without leaking internals or returning 500
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const pool = db.getPool();
    const origQuery = pool.query.bind(pool);
    const querySpy = jest.spyOn(pool, 'query').mockImplementation((sql, params) => {
      if (typeof sql === 'string' && sql.includes('INSERT INTO webhook_events')) {
        const err = new Error('Simulated audit disk full containing secret_token_xyz');
        err.code = '53100';
        return Promise.reject(err);
      }
      return origQuery(sql, params);
    });

    try {
      const failAuditRes = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=${'d'.repeat(64)}`)
        .send(sensitiveBody);
      expect(failAuditRes.status).toBe(401);
      expect(failAuditRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');
      expect(JSON.stringify(failAuditRes.body)).not.toContain('secret_token_xyz');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const [msg, meta] = warnSpy.mock.calls[0];
      expect(msg).toMatch(/audit/i);
      expect(meta).toMatchObject({ provider: 'mock', prefix: 'invalid', errorCode: '53100' });
      expect(JSON.stringify(meta)).not.toContain('secret_token_xyz');
      expect(JSON.stringify(meta)).not.toContain('super_secret_password');
      expect(JSON.stringify(meta)).not.toContain(config.payment.webhookSecret);

      // Even if logger.warn itself throws, webhook response stays 401 with zero leakage
      warnSpy.mockImplementation(() => {
        throw new Error('logger_sink_down_secret_leak');
      });
      const loggerFailRes = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=${'c'.repeat(64)}`)
        .send(sensitiveBody);
      expect(loggerFailRes.status).toBe(401);
      expect(loggerFailRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');
      expect(JSON.stringify(loggerFailRes.body)).not.toContain('logger_sink_down_secret_leak');
    } finally {
      querySpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  itDb('preserves legacy x-webhook-signature (raw hex and sha256=) compatibility', async () => {
    const order1 = await createOrderWithPayment(unique());
    const raw1 = JSON.stringify({
      eventId: `evt_legacy_raw_${unique()}`,
      eventType: 'payment.captured',
      data: { orderId: order1.orderId, providerPaymentId: order1.payment.provider_payment_id },
    });
    const res1 = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-webhook-signature', computeHmacSha256(config.payment.webhookSecret, raw1))
      .send(raw1);
    expect(res1.status).toBe(200);
    expect(res1.body.data.processed).toBe(true);

    const order2 = await createOrderWithPayment(unique());
    const raw2 = JSON.stringify({
      eventId: `evt_legacy_sha_${unique()}`,
      eventType: 'payment.captured',
      data: { orderId: order2.orderId, providerPaymentId: order2.payment.provider_payment_id },
    });
    const res2 = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-webhook-signature', `sha256=${computeHmacSha256(config.payment.webhookSecret, raw2)}`)
      .send(raw2);
    expect(res2.status).toBe(200);
    expect(res2.body.data.processed).toBe(true);
  });

  itDb('rolls back webhook_events, payments, and orders atomically on DB failure inside transaction', async () => {
    const { orderId, amountCents } = await createOrderWithPayment(unique());
    const eventId = `evt_rollback_${unique()}`;
    const payload = {
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: majorFromCents(amountCents) },
    };
    const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
    const signatureHeader = signEvaluatorHeader(rawBody.toString('utf8'));

    const pool = db.getPool();
    const origConnect = pool.connect.bind(pool);
    const spy = jest.spyOn(pool, 'connect').mockImplementation(async () => {
      const client = await origConnect();
      const origQuery = client.query.bind(client);
      client.query = async (sql, params) => {
        if (typeof sql === 'string' && sql.includes('UPDATE orders SET payment_status')) {
          client.query = origQuery;
          throw new Error('Injected DB failure on order payment_status update');
        }
        return origQuery(sql, params);
      };
      return client;
    });

    try {
      await expect(
        paymentService.processPaymentWebhook({
          provider: 'mock',
          rawBody,
          signatureHeader,
          payload,
          requireTimestamp: true,
        })
      ).rejects.toThrow('Injected DB failure');
    } finally {
      spy.mockRestore();
    }

    const whCheck = await db.query(
      'SELECT id FROM webhook_events WHERE provider = $1 AND event_id = $2',
      ['mock', eventId]
    );
    expect(whCheck.rowCount).toBe(0);

    const payCheck = await db.query('SELECT status FROM payments WHERE order_id = $1', [orderId]);
    expect(payCheck.rows[0].status).toBe('PENDING');

    const ordCheck = await db.query('SELECT payment_status FROM orders WHERE id = $1', [orderId]);
    expect(ordCheck.rows[0].payment_status).toBe('PENDING');

    const retryRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signatureHeader)
      .send(rawBody.toString('utf8'));
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.data.processed).toBe(true);
    expect(retryRes.body.data.orderPaymentStatus).toBe('PAID');
  });
});
