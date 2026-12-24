const { z } = require('zod');

const initiatePaymentSchema = z.object({
  provider: z.enum(['mock', 'stripe', 'razorpay', 'custom']).optional(),
});

const simulatePaymentSchema = z.object({
  outcome: z.enum(['captured', 'failed', 'authorized', 'refunded']).optional().default('captured'),
});

const FORBIDDEN_METADATA_KEYS = new Set([
  'card',
  'cardnumber',
  'card_number',
  'pan',
  'cvv',
  'cvc',
  'expiry',
  'exp_month',
  'exp_year',
  'pin',
  'accountnumber',
  'routingnumber',
]);

function sanitizeMetadata(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const clean = {};
  for (const [key, value] of Object.entries(meta)) {
    if (FORBIDDEN_METADATA_KEYS.has(key.toLowerCase())) continue;
    if (value !== null && typeof value === 'object') {
      clean[key] = sanitizeMetadata(value);
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

module.exports = {
  initiatePaymentSchema,
  simulatePaymentSchema,
  sanitizeMetadata,
};
