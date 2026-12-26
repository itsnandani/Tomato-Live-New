const config = require('../config/env');
const { query, withTransaction } = require('../config/db');
const {
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  sha256Hex,
  computeHmacSha256,
  verifyWebhookSignatureDetailed,
  generateProviderId,
} = require('../utils/crypto');
const { AppError, badRequest, notFound, unauthorized, forbidden, conflict } = require('../utils/errors');
const logger = require('../utils/logger');
const {
  ALLOWED_PAYMENT_PROVIDERS,
  MAX_PROVIDER_LENGTH,
  sanitizeMetadata,
} = require('../validators/payment.validator');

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

function isRazorpayConfigured() {
  return Boolean(config.payment.razorpay.keyId && config.payment.razorpay.keySecret);
}

/**
 * Return safe public payment configuration for frontend checkout UI.
 * NEVER exposes RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET, or PAYMENT_WEBHOOK_SECRET.
 */
function getPublicPaymentConfig() {
  const rzpReady = isRazorpayConfigured();
  return {
    provider: config.payment.provider,
    currency: config.payment.currency,
    allowMockSimulation: config.payment.allowMockSimulation,
    razorpayConfigured: rzpReady,
    razorpayKeyId: rzpReady ? config.payment.razorpay.keyId : null,
  };
}

/**
 * Timing-safe verification of Razorpay Checkout callback signature:
 * HMAC-SHA256(razorpay_order_id + "|" + razorpay_payment_id, RAZORPAY_KEY_SECRET).
 */
function verifyRazorpayCheckoutSignature(orderId, paymentId, signatureHex, secret) {
  if (!orderId || !paymentId || !signatureHex || !secret) return false;
  if (typeof signatureHex !== 'string' || !/^[a-fA-F0-9]{64}$/.test(signatureHex.trim())) {
    return false;
  }
  const crypto = require('crypto');
  const expected = computeHmacSha256(secret, `${orderId}|${paymentId}`);
  return crypto.timingSafeEqual(
    Buffer.from(signatureHex.trim(), 'hex'),
    Buffer.from(expected, 'hex')
  );
}

/**
 * Verify a Razorpay Checkout.js payment callback safely and idempotently.
 * Records checkout verification and transitions PENDING/FAILED -> AUTHORIZED,
 * reserving final CAPTURED/PAID settlement for the signed Razorpay webhook
 * (while preserving CAPTURED/PAID cleanly if the webhook arrived first).
 */
async function verifyRazorpayPayment(orderId, user, payload) {
  if (!isRazorpayConfigured()) {
    throw new AppError(
      'Razorpay credentials are not configured (set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET)',
      503,
      'RAZORPAY_NOT_CONFIGURED'
    );
  }

  const orderRes = await query(
    'SELECT id, customer_id, status, payment_status FROM orders WHERE id = $1',
    [orderId]
  );
  if (orderRes.rowCount === 0) {
    throw notFound('Order not found');
  }
  const order = orderRes.rows[0];
  if (user.role !== 'customer' || order.customer_id !== user.customerId) {
    throw forbidden('Only the customer who placed this order can verify payment');
  }

  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = payload;

  return withTransaction(async (client) => {
    const payRes = await client.query('SELECT * FROM payments WHERE order_id = $1 FOR UPDATE', [
      orderId,
    ]);
    if (payRes.rowCount === 0) {
      throw notFound('Payment record not found for this order', 'PAYMENT_NOT_FOUND');
    }
    const payment = payRes.rows[0];
    if (String(payment.provider).toLowerCase() !== 'razorpay') {
      throw badRequest(
        'Order payment provider is not Razorpay',
        null,
        'PAYMENT_PROVIDER_MISMATCH'
      );
    }
    if (payment.provider_payment_id !== razorpay_order_id) {
      throw badRequest(
        'Razorpay order ID does not match this order payment',
        null,
        'PAYMENT_ORDER_MISMATCH'
      );
    }

    const valid = verifyRazorpayCheckoutSignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      config.payment.razorpay.keySecret
    );
    if (!valid) {
      throw unauthorized('Invalid Razorpay payment signature', 'INVALID_PAYMENT_SIGNATURE');
    }

    if (payment.status === 'CAPTURED' || payment.status === 'REFUNDED') {
      return {
        verified: true,
        duplicate: true,
        orderId,
        payment,
        orderPaymentStatus: PAYMENT_TO_ORDER_STATUS[payment.status] || order.payment_status,
      };
    }

    const nextStatus = canTransitionPayment(payment.status, 'AUTHORIZED')
      ? 'AUTHORIZED'
      : payment.status;
    const mergedMeta = sanitizeMetadata({
      ...(payment.metadata || {}),
      razorpayPaymentId: razorpay_payment_id,
      razorpayOrderId: razorpay_order_id,
      checkoutVerified: true,
      checkoutVerifiedAt: new Date().toISOString(),
    });

    const upd = await client.query(
      `UPDATE payments SET status = $1, metadata = $2::jsonb WHERE id = $3 RETURNING *`,
      [nextStatus, JSON.stringify(mergedMeta), payment.id]
    );

    return {
      verified: true,
      duplicate: false,
      orderId,
      payment: upd.rows[0],
      orderPaymentStatus: PAYMENT_TO_ORDER_STATUS[nextStatus] || 'PENDING',
    };
  });
}

/**
 * Create a Razorpay order via the official REST API using Basic Auth.
 * Uses native fetch with timeout — no extra SDK dependency required.
 * Never logs or returns RAZORPAY_KEY_SECRET.
 */
async function createRazorpayOrder({ amountCents, currency, receipt, notes, fetchFn = fetch }) {
  const { keyId, keySecret, apiBaseUrl, timeoutMs } = config.payment.razorpay;
  if (!keyId || !keySecret) {
    throw new AppError(
      'Razorpay credentials are not configured (set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET)',
      503,
      'RAZORPAY_NOT_CONFIGURED'
    );
  }

  const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetchFn(`${apiBaseUrl}/orders`, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: Number(amountCents),
        currency: String(currency || config.payment.currency).toUpperCase(),
        receipt: String(receipt || '').slice(0, 40),
        notes: sanitizeMetadata(notes || {}),
      }),
      signal: controller.signal,
    });
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    throw new AppError(
      isAbort ? 'Razorpay order creation timed out' : 'Failed to reach Razorpay API',
      502,
      'RAZORPAY_API_ERROR'
    );
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok || !data?.id) {
    const gatewayDesc = data?.error?.description || `HTTP ${response.status}`;
    throw new AppError(`Razorpay order creation failed: ${gatewayDesc}`, 502, 'RAZORPAY_API_ERROR');
  }

  return data;
}

const RAZORPAY_EVENT_MAP = Object.freeze({
  'order.paid': 'payment.captured',
  'payment.authorized': 'payment.authorized',
  'payment.captured': 'payment.captured',
  'payment.failed': 'payment.failed',
  'refund.processed': 'payment.refunded',
});

/**
 * Normalize native Razorpay webhook payloads into Tomato Live's canonical webhook envelope
 * while leaving generic/Stripe/mock payloads untouched.
 * Signature verification and payloadHash ALWAYS run against the exact raw request bytes.
 */
function normalizeIncomingWebhookPayload(provider, payload, razorpayEventId) {
  if (
    provider !== 'razorpay' ||
    !payload ||
    typeof payload !== 'object' ||
    (!payload.event && !payload.payload?.payment?.entity && !payload.payload?.refund?.entity)
  ) {
    return payload;
  }

  const paymentEntity = payload.payload?.payment?.entity || null;
  const refundEntity = payload.payload?.refund?.entity || null;
  const entity = paymentEntity || refundEntity || {};
  const rawEvent = typeof payload.event === 'string' ? payload.event.trim() : '';
  const mappedEventType = RAZORPAY_EVENT_MAP[rawEvent] || rawEvent;
  const headerEventId = typeof razorpayEventId === 'string' ? razorpayEventId.trim() : '';
  const eventId =
    headerEventId ||
    (typeof payload.eventId === 'string' ? payload.eventId.trim() : '') ||
    (typeof payload.id === 'string' ? payload.id.trim() : '') ||
    (rawEvent && entity.id ? `${rawEvent}:${entity.id}` : '');

  const providerPaymentId = paymentEntity
    ? paymentEntity.order_id || paymentEntity.id
    : refundEntity
      ? refundEntity.order_id ||
        (refundEntity.notes?.orderId || refundEntity.notes?.order_id
          ? undefined
          : refundEntity.payment_id)
      : entity.order_id || entity.id;

  return {
    eventId,
    eventType: mappedEventType,
    data: {
      orderId: entity.notes?.orderId || entity.notes?.order_id,
      providerPaymentId,
      amountCents: typeof entity.amount === 'number' ? entity.amount : undefined,
      currency: entity.currency,
      metadata: {
        razorpayEvent: rawEvent,
        ...(paymentEntity?.id ? { razorpayPaymentId: paymentEntity.id } : {}),
        ...(paymentEntity?.order_id ? { razorpayOrderId: paymentEntity.order_id } : {}),
        ...(refundEntity?.id ? { razorpayRefundId: refundEntity.id } : {}),
      },
    },
  };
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

  const provider = normalizeAndValidateProvider(requestedProvider);

  const existing = await query('SELECT * FROM payments WHERE order_id = $1', [orderId]);
  if (existing.rowCount > 0) {
    const existingPayment = existing.rows[0];
    if (String(existingPayment.provider).toLowerCase() !== provider) {
      throw conflict(
        `Payment for this order was already initiated with provider '${existingPayment.provider}'`,
        'PAYMENT_PROVIDER_MISMATCH'
      );
    }
    return existingPayment;
  }

  let providerPaymentId;
  let metadata = { orderNumber: order.order_number, mode: provider };

  if (provider === 'razorpay') {
    const rzpOrder = await createRazorpayOrder({
      amountCents: order.total_cents,
      currency: config.payment.currency,
      receipt: order.order_number,
      notes: { orderId: order.id, orderNumber: order.order_number },
    });
    providerPaymentId = rzpOrder.id;
    metadata = {
      ...metadata,
      razorpayOrderId: rzpOrder.id,
      razorpayKeyId: config.payment.razorpay.keyId,
      razorpayStatus: rzpOrder.status || 'created',
    };
  } else {
    providerPaymentId = generateProviderId(provider === 'stripe' ? 'pi' : 'tlpay');
  }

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
      JSON.stringify(metadata),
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
    user.role === 'admin' ||
    (user.role === 'customer' && order.customer_id === user.customerId) ||
    (user.role === 'restaurant' && order.restaurant_id === user.restaurantId) ||
    (user.role === 'rider' && order.rider_id === user.riderId);

  if (!allowed) {
    throw forbidden('You do not have access to this order payment');
  }

  const payRes = await query('SELECT * FROM payments WHERE order_id = $1', [orderId]);
  return payRes.rows[0] || null;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_PROVIDER_SET = new Set(ALLOWED_PAYMENT_PROVIDERS);

function normalizeAndValidateProvider(provider) {
  const raw = provider === undefined ? config.payment.provider : provider;
  if (typeof raw !== 'string') {
    throw badRequest('Unsupported payment provider', null, 'UNSUPPORTED_PAYMENT_PROVIDER');
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized.length === 0 ||
    normalized.length > MAX_PROVIDER_LENGTH ||
    !ALLOWED_PROVIDER_SET.has(normalized)
  ) {
    throw badRequest(
      `Unsupported payment provider. Allowed providers: ${ALLOWED_PAYMENT_PROVIDERS.join(', ')}`,
      null,
      'UNSUPPORTED_PAYMENT_PROVIDER'
    );
  }
  return normalized;
}

const MAJOR_AMOUNT_REGEX = /^\d+(?:\.\d{1,2})?$/;

/**
 * Convert a major-unit numeric amount (e.g. INR 250.5) to exact integer minor units (paise 25050)
 * using decimal string arithmetic — never unchecked floating-point multiplication/rounding.
 * Rejects negative, non-finite, scientific notation, and >2 decimal place precision.
 */
function convertMajorUnitsToMinorUnits(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  const str = String(value);
  if (!MAJOR_AMOUNT_REGEX.test(str)) {
    return null;
  }
  const [wholePart, fracPart = ''] = str.split('.');
  const minorBigInt = BigInt(wholePart) * 100n + BigInt(fracPart.padEnd(2, '0'));
  if (minorBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(minorBigInt);
}

/**
 * Validate webhook currency and amount fields against payments.amount_cents.
 * - `data.amount` is strictly INR major units (max 2 decimal places), converted exactly to paise.
 * - `data.amountCents` and `data.amount_cents` are strictly integer minor units (paise/cents).
 * NEVER accepts major and minor units interchangeably.
 * If multiple amount fields are present, ALL supplied fields must match payments.amount_cents
 * after their explicit unit conversion.
 */
function validateWebhookAmountAndCurrency(payload, payment, eventType) {
  const data = payload?.data || {};

  if (data.currency !== undefined && data.currency !== null) {
    if (
      typeof data.currency !== 'string' ||
      data.currency.trim().length === 0 ||
      data.currency.trim().toUpperCase() !== String(payment.currency).toUpperCase()
    ) {
      throw badRequest(
        'Webhook currency does not match payment currency',
        null,
        'CURRENCY_MISMATCH'
      );
    }
  }

  const expectedCents = Number(payment.amount_cents);
  const suppliedFields = [
    ['amount', data.amount, 'major'],
    ['amountCents', data.amountCents, 'minor'],
    ['amount_cents', data.amount_cents, 'minor'],
  ].filter(([, value]) => value !== undefined);

  // Challenge contract requires data.amount on payment.succeeded.
  // Legacy events (e.g., payment.captured) omit amount in existing integrations.
  if (suppliedFields.length === 0) {
    if (eventType === 'payment.succeeded') {
      throw badRequest(
        'Webhook payload for payment.succeeded must include data.amount in major currency units (e.g., 250.00 for INR 250)',
        null,
        'AMOUNT_REQUIRED'
      );
    }
    return;
  }

  for (const [fieldName, value, unit] of suppliedFields) {
    let normalizedMinorUnits = null;

    if (unit === 'major') {
      normalizedMinorUnits = convertMajorUnitsToMinorUnits(value);
      if (normalizedMinorUnits === null) {
        throw badRequest(
          `Webhook ${fieldName} must be a non-negative number in major currency units with at most 2 decimal places`,
          null,
          'AMOUNT_MISMATCH'
        );
      }
    } else {
      if (
        value === null ||
        typeof value !== 'number' ||
        !Number.isSafeInteger(value) ||
        value < 0
      ) {
        throw badRequest(
          `Webhook ${fieldName} must be a non-negative integer in minor units (cents/paise)`,
          null,
          'AMOUNT_MISMATCH'
        );
      }
      normalizedMinorUnits = value;
    }

    if (normalizedMinorUnits === 0 && expectedCents > 0) {
      throw badRequest(
        `Webhook ${fieldName} cannot be zero for a non-zero payment`,
        null,
        'AMOUNT_MISMATCH'
      );
    }

    if (normalizedMinorUnits !== expectedCents) {
      throw badRequest(
        `Webhook ${fieldName} does not match expected payment amount_cents`,
        null,
        'AMOUNT_MISMATCH'
      );
    }
  }
}

async function recordWebhookFailureAudit({
  provider,
  eventId,
  eventType,
  signatureValid,
  payloadHash,
  payload,
  prefix,
  errorMessage,
}) {
  if (!eventId) return;
  const auditEventId = `${prefix}:${eventId}:${payloadHash.slice(0, 12)}`.slice(0, 128);
  await query(
    `INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload_hash, payload, status, error_message)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'FAILED', $7)
     ON CONFLICT (provider, event_id) DO NOTHING`,
    [
      provider.slice(0, MAX_PROVIDER_LENGTH),
      auditEventId,
      (eventType || 'unknown').slice(0, 80),
      signatureValid,
      payloadHash,
      JSON.stringify(sanitizeMetadata(payload)),
      String(errorMessage || 'Rejected').slice(0, 500),
    ]
  ).catch((auditErr) => {
    try {
      logger.warn('Failed to persist webhook failure audit record', {
        provider: provider.slice(0, MAX_PROVIDER_LENGTH),
        prefix,
        eventType: (eventType || 'unknown').slice(0, 80),
        errorCode: auditErr?.code || 'AUDIT_INSERT_FAILED',
      });
    } catch {
      // Never allow logger failures to alter webhook responses or leak internal errors.
    }
  });
}

/**
 * Verify webhook HMAC signature (against exact raw request bytes), enforce ±300s timestamp
 * freshness when timestamped, validate provider binding and canonical minor-unit amounts,
 * ensure strict idempotency on (provider, event_id), and atomically apply payment/order updates.
 */
async function processPaymentWebhook({
  provider,
  rawBody,
  signatureHeader,
  payload: rawPayload,
  razorpayEventId,
  requireTimestamp = false,
  strictKeys = requireTimestamp,
  allowMultipleV1 = false,
  toleranceSeconds = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  nowSeconds,
}) {
  const normalizedProvider = normalizeAndValidateProvider(provider);
  const payload = normalizeIncomingWebhookPayload(normalizedProvider, rawPayload, razorpayEventId);

  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
    throw badRequest(
      'Raw request body is required for webhook signature verification',
      null,
      'MISSING_RAW_BODY'
    );
  }

  const bodyBuffer = rawBody;
  if (
    normalizedProvider === 'razorpay' &&
    config.isProduction &&
    !config.payment.razorpay.webhookSecret
  ) {
    throw new AppError(
      'Razorpay webhook secret is not configured (set RAZORPAY_WEBHOOK_SECRET)',
      503,
      'RAZORPAY_WEBHOOK_NOT_CONFIGURED'
    );
  }
  const webhookSecret =
    normalizedProvider === 'razorpay' && config.payment.razorpay.webhookSecret
      ? config.payment.razorpay.webhookSecret
      : config.payment.webhookSecret;
  const verification = verifyWebhookSignatureDetailed(
    bodyBuffer,
    signatureHeader,
    webhookSecret,
    {
      toleranceSeconds,
      requireTimestamp,
      strictKeys,
      allowMultipleV1,
      ...(nowSeconds !== undefined ? { nowSeconds } : {}),
    }
  );

  const rawEventId = payload?.eventId ?? payload?.id;
  const rawEventType = payload?.eventType ?? payload?.type;
  const eventId = typeof rawEventId === 'string' ? rawEventId.trim() : '';
  const eventType = typeof rawEventType === 'string' ? rawEventType.trim() : '';
  const payloadHash = sha256Hex(bodyBuffer);

  if (!verification.valid) {
    // Audit invalid signatures under a namespaced event_id so forged requests
    // can NEVER poison the idempotency slot of a real signed provider webhook.
    await recordWebhookFailureAudit({
      provider: normalizedProvider,
      eventId,
      eventType,
      signatureValid: false,
      payloadHash,
      payload,
      prefix: 'invalid',
      errorMessage: `Rejected: ${verification.reason}`,
    });

    if (
      verification.reason === 'TIMESTAMP_EXPIRED' ||
      verification.reason === 'TIMESTAMP_IN_FUTURE'
    ) {
      throw unauthorized(
        `Webhook timestamp outside the allowed ${toleranceSeconds}-second window`,
        'WEBHOOK_TIMESTAMP_OUT_OF_RANGE'
      );
    }
    if (verification.reason === 'MALFORMED_SIGNATURE_HEADER') {
      throw unauthorized('Malformed webhook signature header', 'MALFORMED_WEBHOOK_SIGNATURE');
    }
    if (verification.reason === 'MISSING_SIGNATURE_HEADER') {
      throw unauthorized('Missing webhook signature header', 'MISSING_WEBHOOK_SIGNATURE');
    }
    throw unauthorized('Invalid webhook signature', 'INVALID_WEBHOOK_SIGNATURE');
  }

  if (!eventId || !eventType || eventId.length > 128 || eventType.length > 80) {
    await recordWebhookFailureAudit({
      provider: normalizedProvider,
      eventId: eventId || `missing_${payloadHash.slice(0, 12)}`,
      eventType: eventType || 'unknown',
      signatureValid: true,
      payloadHash,
      payload,
      prefix: 'failed',
      errorMessage: 'INVALID_WEBHOOK_PAYLOAD: missing or invalid id/type',
    });
    throw badRequest(
      'Webhook payload must include valid string eventId/id (<=128 chars) and eventType/type (<=80 chars)',
      null,
      'INVALID_WEBHOOK_PAYLOAD'
    );
  }

  const sanitizedPayload = sanitizeMetadata(payload);

  try {
    return await withTransaction(async (client) => {
      // Atomic idempotency gate using UNIQUE (provider, event_id)
      const insertEvent = await client.query(
        `INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload_hash, payload, status)
         VALUES ($1, $2, $3, TRUE, $4, $5::jsonb, 'RECEIVED')
         ON CONFLICT (provider, event_id) DO NOTHING
         RETURNING id`,
        [normalizedProvider, eventId, eventType, payloadHash, JSON.stringify(sanitizedPayload)]
      );

      if (insertEvent.rowCount === 0) {
        const existingRes = await client.query(
          `SELECT payload_hash FROM webhook_events WHERE provider = $1 AND event_id = $2`,
          [normalizedProvider, eventId]
        );
        const storedHash = existingRes.rows[0]?.payload_hash;
        if (storedHash && storedHash !== payloadHash) {
          throw conflict(
            'Webhook event_id was already received with a different payload',
            'WEBHOOK_EVENT_CONFLICT'
          );
        }
        return {
          duplicate: true,
          processed: false,
          provider: normalizedProvider,
          eventId,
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

      const orderIdRaw =
        payload?.data?.orderId ??
        payload?.data?.order_id ??
        payload?.orderId ??
        payload?.order_id;
      const providerPaymentIdRaw =
        payload?.data?.providerPaymentId ??
        payload?.data?.provider_payment_id ??
        payload?.providerPaymentId ??
        payload?.provider_payment_id;

      const orderId = typeof orderIdRaw === 'string' ? orderIdRaw.trim() : '';
      const providerPaymentId =
        typeof providerPaymentIdRaw === 'string' ? providerPaymentIdRaw.trim() : '';

      if (!orderId && !providerPaymentId) {
        throw badRequest(
          'Webhook data must reference order_id/orderId or providerPaymentId',
          null,
          'INVALID_WEBHOOK_PAYLOAD'
        );
      }

      if (orderId && !UUID_REGEX.test(orderId)) {
        throw badRequest('Webhook order_id must be a valid UUID', null, 'INVALID_WEBHOOK_PAYLOAD');
      }

      const paymentRes = providerPaymentId
        ? await client.query('SELECT * FROM payments WHERE provider_payment_id = $1 FOR UPDATE', [providerPaymentId])
        : await client.query('SELECT * FROM payments WHERE order_id = $1 FOR UPDATE', [orderId]);

      if (paymentRes.rowCount === 0) {
        throw notFound('Referenced payment record not found', 'PAYMENT_NOT_FOUND');
      }

      const payment = paymentRes.rows[0];

      // Bind webhook provider strictly to the payment's stored provider.
      // Prevents cross-provider replay via unsigned X-Payment-Provider / :provider tampering.
      if (String(payment.provider).toLowerCase() !== normalizedProvider) {
        throw badRequest(
          'Webhook provider does not match stored payment provider',
          null,
          'PAYMENT_PROVIDER_MISMATCH'
        );
      }

      if (orderId && payment.order_id !== orderId) {
        throw badRequest(
          'Webhook order_id does not match referenced payment',
          null,
          'PAYMENT_ORDER_MISMATCH'
        );
      }

      validateWebhookAmountAndCurrency(payload, payment, eventType);

      const transitionAllowed = canTransitionPayment(payment.status, nextPaymentStatus);

      let updatedPayment = payment;
      let orderPaymentStatus = PAYMENT_TO_ORDER_STATUS[payment.status] || 'PENDING';

      if (transitionAllowed) {
        const mergedMeta = sanitizeMetadata({
          ...(payment.metadata || {}),
          ...(payload?.data?.metadata || {}),
          lastEventId: eventId,
          lastEventType: eventType,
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
  } catch (err) {
    // Persist valid-signature validation/domain failures outside the rolled-back transaction
    // using a namespaced event_id so the real event_id remains retryable (e.g. after /initiate).
    if (err.isOperational && err.statusCode < 500) {
      await recordWebhookFailureAudit({
        provider: normalizedProvider,
        eventId,
        eventType,
        signatureValid: true,
        payloadHash,
        payload,
        prefix: 'failed',
        errorMessage: `${err.code}: ${err.message}`,
      });
    }
    throw err;
  }
}

/**
 * Dev/mock helper that signs and feeds a simulated payment event through the EXACT same webhook pipeline.
 */
async function simulateMockWebhook(orderId, user, outcome = 'captured') {
  if (config.isProduction && String(config.payment.provider).toLowerCase() === 'razorpay') {
    throw forbidden(
      'Mock payment simulation is disabled when PAYMENT_PROVIDER=razorpay in production'
    );
  }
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
  isRazorpayConfigured,
  getPublicPaymentConfig,
  verifyRazorpayCheckoutSignature,
  verifyRazorpayPayment,
  createRazorpayOrder,
  normalizeIncomingWebhookPayload,
};
