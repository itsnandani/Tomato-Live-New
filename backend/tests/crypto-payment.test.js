const {
  computeHmacSha256,
  verifyWebhookSignature,
  generateOrderNumber,
} = require('../src/utils/crypto');
const { sanitizeMetadata } = require('../src/validators/payment.validator');
const { canTransitionPayment } = require('../src/services/payment.service');

describe('Webhook Crypto & Payment Safety', () => {
  const secret = 'super_test_webhook_secret';
  const payload = JSON.stringify({ eventId: 'evt_1', eventType: 'payment.captured' });
  const rawBody = Buffer.from(payload, 'utf8');

  test('verifies raw hex HMAC-SHA256 signature', () => {
    const sig = computeHmacSha256(secret, rawBody);
    expect(verifyWebhookSignature(rawBody, sig, secret)).toBe(true);
  });

  test('verifies sha256= prefixed signature', () => {
    const sig = `sha256=${computeHmacSha256(secret, rawBody)}`;
    expect(verifyWebhookSignature(rawBody, sig, secret)).toBe(true);
  });

  test('verifies timestamped t=...,v1=... signature', () => {
    const ts = '1700000000';
    const sig = computeHmacSha256(secret, `${ts}.${payload}`);
    expect(verifyWebhookSignature(rawBody, `t=${ts},v1=${sig}`, secret)).toBe(true);
  });

  test('rejects tampered payload or wrong secret or missing header', () => {
    const sig = computeHmacSha256(secret, rawBody);
    const tampered = Buffer.from(payload.replace('captured', 'refunded'), 'utf8');
    expect(verifyWebhookSignature(tampered, sig, secret)).toBe(false);
    expect(verifyWebhookSignature(rawBody, sig, 'wrong_secret')).toBe(false);
    expect(verifyWebhookSignature(rawBody, '', secret)).toBe(false);
    expect(verifyWebhookSignature(rawBody, 'not-a-hex-signature', secret)).toBe(false);
  });

  test('strips forbidden card fields from payment metadata', () => {
    const clean = sanitizeMetadata({
      orderNumber: 'TML-123-ABC',
      cardNumber: '4111111111111111',
      cvv: '123',
      expiry: '12/28',
      nested: {
        pan: '5555555555554444',
        note: 'safe',
      },
    });
    expect(clean.orderNumber).toBe('TML-123-ABC');
    expect(clean.cardNumber).toBeUndefined();
    expect(clean.cvv).toBeUndefined();
    expect(clean.expiry).toBeUndefined();
    expect(clean.nested.pan).toBeUndefined();
    expect(clean.nested.note).toBe('safe');
  });

  test('validates safe payment state transitions', () => {
    expect(canTransitionPayment('PENDING', 'CAPTURED')).toBe(true);
    expect(canTransitionPayment('AUTHORIZED', 'CAPTURED')).toBe(true);
    expect(canTransitionPayment('CAPTURED', 'REFUNDED')).toBe(true);
    expect(canTransitionPayment('REFUNDED', 'CAPTURED')).toBe(false);
    expect(canTransitionPayment('CAPTURED', 'PENDING')).toBe(false);
    expect(canTransitionPayment('CAPTURED', 'CAPTURED')).toBe(false);
  });

  test('generates unique TML-prefixed order numbers', () => {
    const a = generateOrderNumber();
    const b = generateOrderNumber();
    expect(a).toMatch(/^TML-[A-Z0-9]+-[A-Z0-9]+$/);
    expect(a).not.toBe(b);
  });
});
