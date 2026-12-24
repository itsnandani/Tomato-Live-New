const config = require('../config/env');
const { query, withTransaction } = require('../config/db');
const {
  sha256Hex,
  computeHmacSha256,
  verifyWebhookSignature,
  generateProviderId,
} = require('../utils/crypto');
const { badRequest, notFound, unauthorized, forbidden } = require('../utils/errors');
const { sanitizeMetadata } = require('../validators/payment.validator');

const PAYMENT_TRANSITIONS = Object.freeze({
  PENDING: ['AUTHORIZED', 'CAPTURED', 'FAILED'],
  AUTHORIZED: ['CAPTURED', 'FAILED', 'REFUNDED'],
  CAPTURED: ['REFUNDED'],
  FAILED: ['PENDING', 'AUTHORIZED', 'CAPTURED'],
  REFUNDED: [],
});

const EVENT_TYPE_TO_STATUS = Object.freeze({
  'payment.authorized': 'AUTHORIZED',
  'payment.captured': 'CAPTURED',
  'payment.succeeded': 'CAPTURED',
  'payment.failed': 'FAILED',
  'payment.refunded': 'REFUNDED',
});

const PAYMENT_TO_ORDER_STATUS = Object.freeze({
  PENDING: 'PENDING',
  AUTHORIZED: 'PENDING',
  CAPTURED: 'PAID',
  FAILED: 'FAILED',
  REFUNDED: 'REFUNDED',
});

function canTransitionPayment(from, to) {
  if (from === to) return false;
  return (PAYMENT_TRANSITIONS[from] || []).includes(to);
}

/**
 * Create or fetch a payment intent/record for an order.
 * NEVER accepts or stores card numbers, CVVs, expiry, or PANs.
 */
async function initiatePayment(orderId, user, requestedProvider) {
  const orderRes = await query(
    'SELECT id, order_number, customer_id, total_cents, payment_status, status FROM orders WHERE id = $1',
    [orderId]
  );
  if (orderRes.rowCount === 0) {
    throw notFound('Order not found');
  }
  const order = orderRes.rows[0];
  if (user.role !== 'customer' || order.customer_id !== user.customerId) {
    throw forbidden('Only the customer who placed this order can initiate payment');
  }
  if (order.status === 'CANCELLED') {
    throw badRequest('Cannot initiate payment for a cancelled order');
  }

  const provider = requestedProvider || config.payment.provider;

  const existing = await query('SELECT * FROM payments WHERE order_id = $1', [orderId]);
  if (existing.rowCount > 0) {
    return existing.rows[0];
  }

  const providerPaymentId = generateProviderId(provider === 'stripe' ? 'pi' : provider === 'razorpay' ? 'pay' : 'tlpay');
  const res = await query(
    `INSERT INTO payments (order_id, provider, provider_payment_id, amount_cents, currency, status, metadata)
     VALUES ($1, $2, $3, $4, $5, 'PENDING', $6::jsonb)
     RETURNING *`,
    [
      orderId,
      provider,
      providerPaymentId,
      order.total_cents,
      config.payment.currency,
      JSON.stringify({ orderNumber: order.order_number, mode: provider }),
    ]
  );

  return res.rows[0];
}

async function getPaymentForOrder(orderId, user) {
  const orderRes = await query(
    'SELECT id, customer_id, restaurant_id, rider_id FROM orders WHERE id = $1',
    [orderId]
  );
  if (orderRes.rowCount === 0) {
    throw notFound('Order not found');
  }
  const order = orderRes.rows[0];
  const allowed =
    (user.role === 'customer' && order.customer_id === user.customerId) ||
    (user.role === 'restaurant' && order.restaurant_id === user.restaurantId) ||
    (user.role === 'rider' && order.rider_id === user.riderId);

  if (!allowed) {
    throw forbidden('You do not have access to this order payment');
  }

  const payRes = await query('SELECT * FROM payments WHERE order_id = $1', [orderId]);
  return payRes.rows[0] || null;
}

/**
 * Verify webhook HMAC signature, ensure strict idempotency on (provider, event_id),
 * and atomically apply safe payment & order payment_status transitions.
 */
async function processPaymentWebhook({ provider, rawBody, signatureHeader, payload }) {
  const normalizedProvider = String(provider || config.payment.provider).toLowerCase();
  const bodyBuffer = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(JSON.stringify(payload || {}), 'utf8');

  const signatureValid = verifyWebhookSignature(
    bodyBuffer,
    signatureHeader,
    config.payment.webhookSecret
  );

  const eventId = payload?.eventId || payload?.id;
  const eventType = payload?.eventType || payload?.type;
  const payloadHash = sha256Hex(bodyBuffer);

  if (!signatureValid) {
    // Log audit event safely using a namespaced event_id so an unauthenticated forged
    // request can NEVER poison the idempotency slot of a real signed provider webhook.
    if (eventId) {
      const auditEventId = `invalid:${String(eventId)}:${payloadHash.slice(0, 12)}`;
      await query(
        `INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload_hash, payload, status, error_message)
         VALUES ($1, $2, $3, FALSE, $4, $5::jsonb, 'FAILED', 'Invalid webhook signature')
         ON CONFLICT (provider, event_id) DO NOTHING`,
        [
          normalizedProvider,
          auditEventId.slice(0, 128),
          String(eventType || 'unknown'),
          payloadHash,
          JSON.stringify(sanitizeMetadata(payload)),
        ]
      ).catch(() => {});
    }
    throw unauthorized('Invalid webhook signature', 'INVALID_WEBHOOK_SIGNATURE');
  }

  if (!eventId || !eventType) {
    throw badRequest('Webhook payload must include eventId and eventType', null, 'INVALID_WEBHOOK_PAYLOAD');
  }

  const sanitizedPayload = sanitizeMetadata(payload);

  return withTransaction(async (client) => {
    // Atomic idempotency gate using UNIQUE (provider, event_id)
    const insertEvent = await client.query(
      `INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload_hash, payload, status)
       VALUES ($1, $2, $3, TRUE, $4, $5::jsonb, 'RECEIVED')
       ON CONFLICT (provider, event_id) DO NOTHING
       RETURNING id`,
      [normalizedProvider, String(eventId), String(eventType), payloadHash, JSON.stringify(sanitizedPayload)]
    );

    if (insertEvent.rowCount === 0) {
      return {
        duplicate: true,
        processed: false,
        provider: normalizedProvider,
        eventId: String(eventId),
      };
    }

    const webhookEventRowId = insertEvent.rows[0].id;
    const nextPaymentStatus = EVENT_TYPE_TO_STATUS[eventType];

    if (!nextPaymentStatus) {
      await client.query(
        `UPDATE webhook_events SET status = 'IGNORED', processed_at = NOW(), error_message = $1 WHERE id = $2`,
        [`Unhandled event type: ${eventType}`, webhookEventRowId]
      );
      return {
        duplicate: false,
        processed: false,
        ignored: true,
        reason: `Unhandled event type: ${eventType}`,
      };
    }

    const orderId = payload?.data?.orderId || payload?.orderId;
    const providerPaymentId = payload?.data?.providerPaymentId || payload?.providerPaymentId;

    if (!orderId && !providerPaymentId) {
      await client.query(
        `UPDATE webhook_events SET status = 'FAILED', processed_at = NOW(), error_message = 'Missing orderId or providerPaymentId' WHERE id = $1`,
        [webhookEventRowId]
      );
      throw badRequest('Webhook data must reference orderId or providerPaymentId');
    }

    const paymentRes = providerPaymentId
      ? await client.query('SELECT * FROM payments WHERE provider_payment_id = $1 FOR UPDATE', [providerPaymentId])
      : await client.query('SELECT * FROM payments WHERE order_id = $1 FOR UPDATE', [orderId]);

    if (paymentRes.rowCount === 0) {
      await client.query(
        `UPDATE webhook_events SET status = 'FAILED', processed_at = NOW(), error_message = 'Payment record not found' WHERE id = $1`,
        [webhookEventRowId]
      );
      throw notFound('Referenced payment record not found');
    }

    const payment = paymentRes.rows[0];
    const transitionAllowed = canTransitionPayment(payment.status, nextPaymentStatus);

    let updatedPayment = payment;
    let orderPaymentStatus = PAYMENT_TO_ORDER_STATUS[payment.status] || 'PENDING';

    if (transitionAllowed) {
      const mergedMeta = sanitizeMetadata({
        ...(payment.metadata || {}),
        ...(payload?.data?.metadata || {}),
        lastEventId: String(eventId),
        lastEventType: String(eventType),
      });

      const updPayRes = await client.query(
        `UPDATE payments SET status = $1, metadata = $2::jsonb WHERE id = $3 RETURNING *`,
        [nextPaymentStatus, JSON.stringify(mergedMeta), payment.id]
      );
      updatedPayment = updPayRes.rows[0];
      orderPaymentStatus = PAYMENT_TO_ORDER_STATUS[nextPaymentStatus] || 'PENDING';

      await client.query(
        `UPDATE orders SET payment_status = $1, version = version + 1 WHERE id = $2`,
        [orderPaymentStatus, payment.order_id]
      );
    }

    await client.query(
      `UPDATE webhook_events SET status = $1, processed_at = NOW() WHERE id = $2`,
      [transitionAllowed ? 'PROCESSED' : 'IGNORED', webhookEventRowId]
    );

    return {
      duplicate: false,
      processed: transitionAllowed,
      ignored: !transitionAllowed,
      orderId: payment.order_id,
      payment: updatedPayment,
      orderPaymentStatus,
    };
  });
}

/**
 * Dev/mock helper that signs and feeds a simulated payment event through the EXACT same webhook pipeline.
 */
async function simulateMockWebhook(orderId, user, outcome = 'captured') {
  if (!config.payment.allowMockSimulation) {
    throw forbidden('Mock payment simulation is disabled in this environment');
  }

  const payment = await initiatePayment(orderId, user, 'mock');
  const payload = {
    eventId: `evt_mock_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    eventType: `payment.${outcome}`,
    data: {
      orderId,
      providerPaymentId: payment.provider_payment_id,
      amountCents: payment.amount_cents,
      currency: payment.currency,
      metadata: { simulated: true },
    },
  };
  const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
  const signature = computeHmacSha256(config.payment.webhookSecret, rawBody);

  return processPaymentWebhook({
    provider: 'mock',
    rawBody,
    signatureHeader: signature,
    payload,
  });
}

module.exports = {
  initiatePayment,
  getPaymentForOrder,
  processPaymentWebhook,
  simulateMockWebhook,
  canTransitionPayment,
};
