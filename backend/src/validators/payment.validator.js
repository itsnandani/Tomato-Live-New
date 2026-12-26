const { z } = require('zod');

const ALLOWED_PAYMENT_PROVIDERS = Object.freeze(['mock', 'stripe', 'razorpay', 'custom']);
const MAX_PROVIDER_LENGTH = 40;

const initiatePaymentSchema = z.object({
  provider: z.enum(ALLOWED_PAYMENT_PROVIDERS).optional(),
});

const simulatePaymentSchema = z.object({
  outcome: z.enum(['captured', 'failed', 'authorized', 'refunded']).optional().default('captured'),
});

const verifyRazorpayPaymentSchema = z.object({
  razorpay_order_id: z.string().trim().min(1).max(128),
  razorpay_payment_id: z.string().trim().min(1).max(128),
  razorpay_signature: z.string().trim().min(1).max(256),
});

const MAX_METADATA_DEPTH = 10;

const FORBIDDEN_METADATA_KEYS = new Set([
  'card',
  'cardnumber',
  'pan',
  'cvv',
  'cvc',
  'expiry',
  'expmonth',
  'expyear',
  'pin',
  'accountnumber',
  'routingnumber',
  'password',
  'passphrase',
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'clientsecret',
  'webhooksecret',
  'authorization',
  'apikey',
  'xapikey',
  'privatekey',
]);

function normalizeMetadataKey(key) {
  return String(key).toLowerCase().replace(/[-_]/g, '');
}

function sanitizeMetadataValue(value, depth) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_METADATA_DEPTH) {
    return Array.isArray(value) ? [] : {};
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMetadataValue(item, depth + 1));
  }
  const clean = {};
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_METADATA_KEYS.has(normalizeMetadataKey(key))) continue;
    clean[key] = sanitizeMetadataValue(entry, depth + 1);
  }
  return clean;
}

function sanitizeMetadata(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  return sanitizeMetadataValue(meta, 0);
}

module.exports = {
  ALLOWED_PAYMENT_PROVIDERS,
  MAX_PROVIDER_LENGTH,
  initiatePaymentSchema,
  simulatePaymentSchema,
  verifyRazorpayPaymentSchema,
  sanitizeMetadata,
};
