const config = require('../config/env');
const { query } = require('../config/db');
const logger = require('../utils/logger');
const { calculateOrderEta } = require('./eta.service');

const ORDER_NUMBER_REGEX = /\b(TML-[A-Z0-9]+-[A-Z0-9]+)\b/i;
const UUID_REGEX = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

const CURRENCY_SYMBOLS = Object.freeze({
  INR: '₹',
  USD: '$',
  EUR: '€',
  GBP: '£',
});

function resolveCurrencyCode(currency) {
  const code = String(currency || config.payment.currency || 'INR')
    .trim()
    .toUpperCase();
  return code || 'INR';
}

function formatMoney(amountCents, currency) {
  const code = resolveCurrencyCode(currency);
  const symbol = CURRENCY_SYMBOLS[code] || `${code} `;
  const cents = Number(amountCents);
  const major = Number.isFinite(cents) ? (cents / 100).toFixed(2) : '0.00';
  return `${symbol}${major}`;
}

function sanitizeLlmCurrency(text, currency) {
  if (!text || typeof text !== 'string') return text;
  const code = resolveCurrencyCode(currency);
  if (code === 'USD') return text;
  const symbol = CURRENCY_SYMBOLS[code] || `${code} `;
  // Never allow hallucinated USD symbols or "USD" prefix for non-USD orders (e.g. INR $197.50 -> ₹197.50)
  return text
    .replace(/\$\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/g, `${symbol}$1`)
    .replace(/\bUSD\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/gi, `${code} $1`);
}

function hasContradictoryDelayClaim(text, delayClassification) {
  if (!text || !delayClassification || delayClassification.level === 'NOT_APPLICABLE') {
    return false;
  }
  const expected = delayClassification.minutesOverdue;
  const patterns = [
    /\b(\d+)\s*(?:min(?:ute)?s?)\s*(?:overdue|behind schedule|late|delayed)\b/gi,
    /\b(?:overdue|behind schedule|delayed)\s*(?:by\s*)?(?:~|about|approximately|around)?\s*(\d+)\s*(?:min(?:ute)?s?)\b/gi,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(text)) !== null) {
      const claimed = Number(match[1]);
      if (Number.isFinite(claimed) && claimed !== expected) {
        return true;
      }
    }
  }
  return false;
}

function classifyDelay(order, eta, nowMs = Date.now()) {
  if (!order) {
    return {
      level: 'NOT_APPLICABLE',
      minutesOverdue: 0,
      elapsedMinutes: 0,
      expectedTotalMinutes: 0,
      summary: 'No order selected',
    };
  }
  if (['DELIVERED', 'CANCELLED'].includes(order.status)) {
    return {
      level: 'NOT_APPLICABLE',
      minutesOverdue: 0,
      elapsedMinutes: 0,
      expectedTotalMinutes: 0,
      summary: `Order is already ${order.status.toLowerCase()}.`,
    };
  }

  const createdMs = order.created_at ? new Date(order.created_at).getTime() : NaN;
  const expectedTotalMin = Number(order.prep_time_minutes || 25) + 20;
  if (!Number.isFinite(createdMs)) {
    return {
      level: 'NOT_APPLICABLE',
      minutesOverdue: 0,
      elapsedMinutes: 0,
      expectedTotalMinutes: expectedTotalMin,
      summary: 'Order timestamp unavailable for delay calculation.',
    };
  }

  const elapsedMin = Math.max(0, Math.floor((nowMs - createdMs) / 60000));
  const overdue = Math.max(0, elapsedMin - expectedTotalMin);
  const etaNote = eta && eta.etaMinutes > 0 ? ` (ETA ~${eta.etaMinutes} min)` : '';

  if (overdue <= 0) {
    return {
      level: 'ON_TIME',
      minutesOverdue: 0,
      elapsedMinutes: elapsedMin,
      expectedTotalMinutes: expectedTotalMin,
      summary: `Your order is on schedule${etaNote}.`,
    };
  }
  if (overdue <= 10) {
    return {
      level: 'SLIGHT_DELAY',
      minutesOverdue: overdue,
      elapsedMinutes: elapsedMin,
      expectedTotalMinutes: expectedTotalMin,
      summary: `Slightly behind schedule by ~${overdue} min.`,
    };
  }
  if (overdue <= 25) {
    return {
      level: 'MODERATE_DELAY',
      minutesOverdue: overdue,
      elapsedMinutes: elapsedMin,
      expectedTotalMinutes: expectedTotalMin,
      summary: `Moderately delayed by ~${overdue} min.`,
    };
  }
  return {
    level: 'SEVERE_DELAY',
    minutesOverdue: overdue,
    elapsedMinutes: elapsedMin,
    expectedTotalMinutes: expectedTotalMin,
    summary: `Significantly delayed by ~${overdue} min — escalated support recommended.`,
  };
}

function detectIntent(message) {
  const m = message.toLowerCase();
  if (/delay|late|taking so long|slow|overdue/.test(m)) return 'DELAY_INQUIRY';
  if (/pay|refund|charge|billed|invoice|payment/.test(m)) return 'PAYMENT_INQUIRY';
  if (/cancel/.test(m)) return 'CANCEL_INQUIRY';
  if (/where|status|track|eta|rider|deliver|order/.test(m)) return 'ORDER_STATUS';
  return 'GENERAL_SUPPORT';
}

async function lookupCustomerOrder(user, { orderId, orderNumber, message }) {
  const extractedOrderNumber = orderNumber || message.match(ORDER_NUMBER_REGEX)?.[1]?.toUpperCase();
  const extractedUuid = orderId || message.match(UUID_REGEX)?.[1];

  const baseSelect = `
    SELECT o.id, o.order_number, o.status, o.payment_status, o.total_cents,
           o.delivery_address, o.delivery_latitude, o.delivery_longitude,
           o.created_at, o.updated_at, o.cancelled_reason,
           r.name AS restaurant_name, r.latitude AS restaurant_latitude,
           r.longitude AS restaurant_longitude, r.prep_time_minutes,
           ru.full_name AS rider_name,
           rd.current_latitude AS rider_latitude, rd.current_longitude AS rider_longitude,
           p.currency AS payment_currency, p.amount_cents AS payment_amount_cents
    FROM orders o
    JOIN restaurants r ON r.id = o.restaurant_id
    LEFT JOIN riders rd ON rd.id = o.rider_id
    LEFT JOIN users ru ON ru.id = rd.user_id
    LEFT JOIN payments p ON p.order_id = o.id
  `;

  if (extractedUuid) {
    const res = await query(`${baseSelect} WHERE o.id = $1 AND o.customer_id = $2`, [
      extractedUuid,
      user.customerId,
    ]);
    return res.rows[0] || null;
  }

  if (extractedOrderNumber) {
    const res = await query(`${baseSelect} WHERE UPPER(o.order_number) = $1 AND o.customer_id = $2`, [
      extractedOrderNumber,
      user.customerId,
    ]);
    return res.rows[0] || null;
  }

  // Fallback: most recent order owned by this customer
  const res = await query(
    `${baseSelect} WHERE o.customer_id = $1 ORDER BY o.created_at DESC LIMIT 1`,
    [user.customerId]
  );
  return res.rows[0] || null;
}

function buildGroundedFallbackReply({ intent, order, eta, delayClassification }) {
  if (!order) {
    return (
      "I couldn't find a matching order on your account. Please share your order number (e.g., TML-XXXXX-XXXXXX) " +
      'or place an order first so I can check live status, ETA, or payment details for you.'
    );
  }

  const currency = resolveCurrencyCode(order.payment_currency);
  const amountCents =
    order.payment_amount_cents != null ? order.payment_amount_cents : order.total_cents;
  const totalFormatted = formatMoney(amountCents, currency);
  const statusLabel = order.status.replace(/_/g, ' ');
  const riderText = order.rider_name
    ? `Your rider is ${order.rider_name}.`
    : 'A rider has not been assigned yet.';

  if (intent === 'PAYMENT_INQUIRY') {
    return `For order ${order.order_number} from ${order.restaurant_name}, the payment status is ${order.payment_status} for ${totalFormatted}. If a payment appears stuck or failed, you can retry checkout or contact billing support with your order number.`;
  }

  if (intent === 'CANCEL_INQUIRY') {
    if (['PLACED', 'CONFIRMED'].includes(order.status)) {
      return `Order ${order.order_number} is currently ${statusLabel}, so you can still cancel it directly from your Order Tracking screen.`;
    }
    if (order.status === 'CANCELLED') {
      return `Order ${order.order_number} is already cancelled${order.cancelled_reason ? ` (reason: ${order.cancelled_reason})` : ''}. Payment status: ${order.payment_status}.`;
    }
    return `Order ${order.order_number} is already ${statusLabel} and can no longer be self-cancelled. If there is an urgent issue, please keep your order number handy for escalated support.`;
  }

  if (intent === 'DELAY_INQUIRY') {
    return `Delay check for ${order.order_number} (${order.restaurant_name}): ${delayClassification.level.replace(/_/g, ' ')} — ${delayClassification.summary} Current status: ${statusLabel}. ${riderText}`;
  }

  const etaSnippet =
    eta && eta.etaMinutes > 0
      ? ` Estimated delivery is in ~${eta.etaMinutes} minutes.`
      : '';

  return `Order ${order.order_number} from ${order.restaurant_name} is currently ${statusLabel}.${etaSnippet} ${riderText} Payment status: ${order.payment_status} (${totalFormatted}).`;
}

async function callExternalLLM({ message, contextSummary }) {
  if (!config.ai.apiKey) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.ai.timeoutMs);

  try {
    const response = await fetch(`${config.ai.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.ai.apiKey}`,
      },
      body: JSON.stringify({
        model: config.ai.model,
        temperature: 0.2,
        max_tokens: 260,
        messages: [
          {
            role: 'system',
            content:
              'You are Tomato Live Customer Support. Answer ONLY using the verified database facts provided in VERIFIED_ORDER_CONTEXT. ' +
              'ALWAYS copy orderNumber, status, riderName, etaMinutes, paymentStatus, delayLevel, minutesOverdue, currency, and totalFormatted verbatim. ' +
              'NEVER convert currencies, NEVER use $ or USD when currency is INR (use ₹ / INR exactly as given in totalFormatted), and NEVER recalculate or invent delay minutes, ETAs, refunds, credits, or order details. ' +
              'Be concise, polite, and clear.',
          },
          {
            role: 'system',
            content: `VERIFIED_ORDER_CONTEXT: ${JSON.stringify(contextSummary)}`,
          },
          { role: 'user', content: message },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      logger.warn('AI provider returned non-OK status', { status: response.status });
      return null;
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content?.trim();
    return content || null;
  } catch (err) {
    logger.warn('AI provider request failed; falling back to grounded response', {
      error: err.message,
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function handleSupportChat(user, { message, orderId, orderNumber }) {
  const nowMs = Date.now();
  const intent = detectIntent(message);
  const order =
    user.role === 'customer'
      ? await lookupCustomerOrder(user, { orderId, orderNumber, message })
      : null;

  const eta = order
    ? calculateOrderEta(
        order,
        {
          latitude: order.restaurant_latitude,
          longitude: order.restaurant_longitude,
          prep_time_minutes: order.prep_time_minutes,
        },
        order.rider_latitude != null
          ? { current_latitude: order.rider_latitude, current_longitude: order.rider_longitude }
          : null
      )
    : null;

  const delayClassification = classifyDelay(order, eta, nowMs);
  const currency = resolveCurrencyCode(order?.payment_currency);
  const authoritativeAmountCents =
    order && order.payment_amount_cents != null
      ? Number(order.payment_amount_cents)
      : order
        ? Number(order.total_cents)
        : null;

  const orderContext = order
    ? {
        orderId: order.id,
        orderNumber: order.order_number,
        restaurantName: order.restaurant_name,
        status: order.status,
        paymentStatus: order.payment_status,
        currency,
        currencySymbol: CURRENCY_SYMBOLS[currency] || `${currency} `,
        totalCents: authoritativeAmountCents,
        totalFormatted: formatMoney(authoritativeAmountCents, currency),
        riderName: order.rider_name || null,
        etaMinutes: eta?.etaMinutes ?? null,
        createdAt: order.created_at,
        elapsedMinutes: delayClassification.elapsedMinutes,
        expectedTotalMinutes: delayClassification.expectedTotalMinutes,
        delayLevel: delayClassification.level,
        minutesOverdue: delayClassification.minutesOverdue,
      }
    : null;

  const rawLlmReply = await callExternalLLM({
    message,
    contextSummary: { intent, orderContext, delayClassification },
  });

  const sanitizedLlmReply = rawLlmReply ? sanitizeLlmCurrency(rawLlmReply, currency) : null;
  const rejectedForMismatch = Boolean(
    sanitizedLlmReply && hasContradictoryDelayClaim(sanitizedLlmReply, delayClassification)
  );
  if (rejectedForMismatch) {
    logger.warn('AI support reply contradicted grounded delay calculation; using fallback', {
      orderNumber: order?.order_number,
      expectedMinutesOverdue: delayClassification.minutesOverdue,
    });
  }

  const useLlm = Boolean(sanitizedLlmReply && !rejectedForMismatch);
  const reply = useLlm
    ? sanitizedLlmReply
    : buildGroundedFallbackReply({ intent, order, eta, delayClassification });

  return {
    reply,
    intent,
    delayClassification,
    orderContext,
    source: useLlm ? 'llm' : 'grounded-fallback',
    disclaimer: useLlm
      ? 'AI response grounded in live order data.'
      : 'Response generated directly from verified live order data (no external AI key required).',
  };
}

module.exports = {
  handleSupportChat,
  classifyDelay,
  detectIntent,
  formatMoney,
  sanitizeLlmCurrency,
  hasContradictoryDelayClaim,
};
