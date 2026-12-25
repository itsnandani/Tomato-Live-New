const {
  computeHmacSha256,
  verifyWebhookSignature,
  verifyWebhookSignatureDetailed,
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

  test('verifies fresh timestamped t=...,v1=... signature within ±300s window', () => {
    const now = Math.floor(Date.now() / 1000);
    const sig = computeHmacSha256(secret, `${now}.${payload}`);
    expect(verifyWebhookSignature(rawBody, `t=${now},v1=${sig}`, secret)).toBe(true);

    const atPastBoundary = now - 300;
    const pastSig = computeHmacSha256(secret, `${atPastBoundary}.${payload}`);
    expect(
      verifyWebhookSignatureDetailed(rawBody, `t=${atPastBoundary},v1=${pastSig}`, secret, {
        requireTimestamp: true,
        nowSeconds: now,
      }).valid
    ).toBe(true);

    const atFutureBoundary = now + 300;
    const futureSig = computeHmacSha256(secret, `${atFutureBoundary}.${payload}`);
    expect(
      verifyWebhookSignatureDetailed(rawBody, `t=${atFutureBoundary},v1=${futureSig}`, secret, {
        requireTimestamp: true,
        nowSeconds: now,
      }).valid
    ).toBe(true);
  });

  test('rejects stale and future timestamps outside ±300s window', () => {
    const now = 1760000000;
    const staleTs = now - 301;
    const staleSig = computeHmacSha256(secret, `${staleTs}.${payload}`);
    expect(
      verifyWebhookSignatureDetailed(rawBody, `t=${staleTs},v1=${staleSig}`, secret, {
        requireTimestamp: true,
        nowSeconds: now,
      })
    ).toMatchObject({ valid: false, reason: 'TIMESTAMP_EXPIRED' });

    const futureTs = now + 301;
    const futureSig = computeHmacSha256(secret, `${futureTs}.${payload}`);
    expect(
      verifyWebhookSignatureDetailed(rawBody, `t=${futureTs},v1=${futureSig}`, secret, {
        requireTimestamp: true,
        nowSeconds: now,
      })
    ).toMatchObject({ valid: false, reason: 'TIMESTAMP_IN_FUTURE' });
  });

  test('rejects malformed timestamped headers and raw hex when requireTimestamp is true', () => {
    const now = 1760000000;
    const validSig = computeHmacSha256(secret, `${now}.${payload}`);
    const rawHex = computeHmacSha256(secret, rawBody);

    const malformedHeaders = [
      '',
      '   ',
      null,
      undefined,
      rawHex,
      `sha256=${rawHex}`,
      `t=${now}`,
      `v1=${validSig}`,
      `t=abc,v1=${validSig}`,
      `t=${now}.5,v1=${validSig}`,
      `t=-${now},v1=${validSig}`,
      `t=${now},v1=not-hex`,
      `t=${now},v1=${validSig.slice(0, 32)}`,
      `t=${now},t=${now},v1=${validSig}`,
      `t=${now},v1=${validSig},v1=${validSig}`,
      `t=${now},v1=${validSig},extra=1`,
      `t=${now},v1=${validSig},`,
      'not-a-hex-signature',
    ];

    for (const header of malformedHeaders) {
      expect(
        verifyWebhookSignatureDetailed(rawBody, header, secret, {
          requireTimestamp: true,
          nowSeconds: now,
        }).valid
      ).toBe(false);
    }
  });

  test('supports Stripe-style v0 and multiple rotated v1 signatures without weakening strict mode', () => {
    const now = 1760000000;
    const validV1 = computeHmacSha256(secret, `${now}.${payload}`);
    const oldV1 = computeHmacSha256('rotated_old_secret', `${now}.${payload}`);
    const legacyV0 = 'c'.repeat(64);
    const stripeHeader = `t=${now},v0=${legacyV0},v1=${oldV1},v1=${validV1}`;

    // Stripe profile accepts v0 + rotated multi-v1 when at least one v1 matches
    expect(
      verifyWebhookSignatureDetailed(rawBody, stripeHeader, secret, {
        requireTimestamp: true,
        strictKeys: false,
        allowMultipleV1: true,
        nowSeconds: now,
      })
    ).toMatchObject({ valid: true, scheme: 'timestamped', timestamp: now });

    // Rejects when NO v1 matches
    const wrongStripeHeader = `t=${now},v0=${legacyV0},v1=${oldV1},v1=${'d'.repeat(64)}`;
    expect(
      verifyWebhookSignatureDetailed(rawBody, wrongStripeHeader, secret, {
        requireTimestamp: true,
        strictKeys: false,
        allowMultipleV1: true,
        nowSeconds: now,
      })
    ).toMatchObject({ valid: false, reason: 'SIGNATURE_MISMATCH' });

    // Rejects malformed v1 hex even when another v1 is valid
    const badHexStripeHeader = `t=${now},v1=not-hex,v1=${validV1}`;
    expect(
      verifyWebhookSignatureDetailed(rawBody, badHexStripeHeader, secret, {
        requireTimestamp: true,
        strictKeys: false,
        allowMultipleV1: true,
        nowSeconds: now,
      })
    ).toMatchObject({ valid: false, reason: 'MALFORMED_SIGNATURE_HEADER' });

    // Rejects stale timestamp even with valid rotated v1
    expect(
      verifyWebhookSignatureDetailed(rawBody, stripeHeader, secret, {
        requireTimestamp: true,
        strictKeys: false,
        allowMultipleV1: true,
        nowSeconds: now + 301,
      })
    ).toMatchObject({ valid: false, reason: 'TIMESTAMP_EXPIRED' });

    // Strict evaluator X-Signature mode MUST STILL reject v0 and multi-v1
    expect(
      verifyWebhookSignatureDetailed(rawBody, stripeHeader, secret, {
        requireTimestamp: true,
        strictKeys: true,
        allowMultipleV1: false,
        nowSeconds: now,
      })
    ).toMatchObject({ valid: false, reason: 'MALFORMED_SIGNATURE_HEADER' });
  });

  test('rejects tampered payload or wrong secret or missing header', () => {
    const sig = computeHmacSha256(secret, rawBody);
    const tampered = Buffer.from(payload.replace('captured', 'refunded'), 'utf8');
    expect(verifyWebhookSignature(tampered, sig, secret)).toBe(false);
    expect(verifyWebhookSignature(rawBody, sig, 'wrong_secret')).toBe(false);
    expect(verifyWebhookSignature(rawBody, '', secret)).toBe(false);
    expect(verifyWebhookSignature(rawBody, 'not-a-hex-signature', secret)).toBe(false);
  });

  test('strips forbidden card and generic credential fields across mixed casing, hyphens, underscores, nested objects, arrays, and enforces depth limit', () => {
    // Build a deeply nested object exceeding MAX_METADATA_DEPTH (10)
    let deep = { secret: 'must-drop', safeLeaf: 'truncated' };
    for (let i = 0; i < 15; i += 1) {
      deep = { layer: deep };
    }

    const clean = sanitizeMetadata({
      orderNumber: 'TML-123-ABC',
      cardNumber: '4111111111111111',
      'card-number': '4222222222222222',
      'Card_Number': '4333333333333333',
      cvv: '123',
      expiry: '12/28',
      'EXP-MONTH': '12',
      'exp-year': '28',
      'account-number': '000111222',
      'routing-number': '999888777',
      password: 'plain-password',
      token: 'jwt-or-session-token',
      'access-token': 'acc-tok',
      'Refresh-Token': 'ref-tok',
      secret: 'top-secret',
      'client-secret': 'cli-sec',
      'webhook-secret': 'wh-sec',
      'Private-Key': 'pem-key',
      authorization: 'Bearer abc',
      api_key: 'sk_live_123',
      apiKey: 'sk_test_456',
      'X-API-Key': 'header-key',
      tags: ['alpha', 'beta'],
      entries: [
        {
          label: 'safe-item',
          'client_secret': 'drop-in-array',
          nestedList: [{ note: 'keep', 'Access-Token': 'drop-deep' }],
        },
        'plain-string',
        42,
      ],
      nested: {
        pan: '5555555555554444',
        access_token: 'nested-token',
        privateKey: 'pem-key',
        note: 'safe',
      },
      deep,
    });

    expect(clean.orderNumber).toBe('TML-123-ABC');
    expect(clean.cardNumber).toBeUndefined();
    expect(clean['card-number']).toBeUndefined();
    expect(clean.Card_Number).toBeUndefined();
    expect(clean.cvv).toBeUndefined();
    expect(clean.expiry).toBeUndefined();
    expect(clean['EXP-MONTH']).toBeUndefined();
    expect(clean['exp-year']).toBeUndefined();
    expect(clean['account-number']).toBeUndefined();
    expect(clean['routing-number']).toBeUndefined();
    expect(clean.password).toBeUndefined();
    expect(clean.token).toBeUndefined();
    expect(clean['access-token']).toBeUndefined();
    expect(clean['Refresh-Token']).toBeUndefined();
    expect(clean.secret).toBeUndefined();
    expect(clean['client-secret']).toBeUndefined();
    expect(clean['webhook-secret']).toBeUndefined();
    expect(clean['Private-Key']).toBeUndefined();
    expect(clean.authorization).toBeUndefined();
    expect(clean.api_key).toBeUndefined();
    expect(clean.apiKey).toBeUndefined();
    expect(clean['X-API-Key']).toBeUndefined();

    // Preserves array structure and safe values while stripping sensitive nested keys
    expect(clean.tags).toEqual(['alpha', 'beta']);
    expect(clean.entries).toEqual([
      { label: 'safe-item', nestedList: [{ note: 'keep' }] },
      'plain-string',
      42,
    ]);

    expect(clean.nested.pan).toBeUndefined();
    expect(clean.nested.access_token).toBeUndefined();
    expect(clean.nested.privateKey).toBeUndefined();
    expect(clean.nested.note).toBe('safe');

    // Deeply nested input is safely capped at MAX_METADATA_DEPTH without throwing
    let cursor = clean.deep;
    let depth = 0;
    while (cursor && typeof cursor === 'object' && 'layer' in cursor) {
      cursor = cursor.layer;
      depth += 1;
    }
    expect(depth).toBeLessThanOrEqual(10);
    expect(cursor).toEqual({});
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
