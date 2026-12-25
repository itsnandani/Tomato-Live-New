const crypto = require('crypto');

function sha256Hex(input) {
  const data = typeof input === 'string' || Buffer.isBuffer(input) ? input : JSON.stringify(input);
  return crypto.createHash('sha256').update(data).digest('hex');
}

function computeHmacSha256(secret, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
const HEX_SHA256_REGEX = /^[a-fA-F0-9]{64}$/;
const UNIX_SECONDS_REGEX = /^\d+$/;

function timingSafeHexEqual(candidateHex, expectedHex) {
  if (!HEX_SHA256_REGEX.test(candidateHex) || !HEX_SHA256_REGEX.test(expectedHex)) {
    return false;
  }
  const candidateBuf = Buffer.from(candidateHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (candidateBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

function parseTimestampedSignature(
  header,
  { strictKeys = false, allowMultipleV1 = false } = {}
) {
  const segments = header.split(',');
  if (segments.length < 2) {
    return { error: 'MALFORMED_SIGNATURE_HEADER' };
  }

  let timestampRaw = null;
  const signaturesHex = [];

  for (const rawSegment of segments) {
    const segment = rawSegment.trim();
    if (!segment) {
      return { error: 'MALFORMED_SIGNATURE_HEADER' };
    }
    const idx = segment.indexOf('=');
    if (idx <= 0) {
      return { error: 'MALFORMED_SIGNATURE_HEADER' };
    }
    const key = segment.slice(0, idx).trim();
    const val = segment.slice(idx + 1).trim();
    if (!key || !val) {
      return { error: 'MALFORMED_SIGNATURE_HEADER' };
    }

    if (key === 't') {
      if (timestampRaw !== null) return { error: 'MALFORMED_SIGNATURE_HEADER' };
      timestampRaw = val;
    } else if (key === 'v1') {
      if (!allowMultipleV1 && signaturesHex.length > 0) {
        return { error: 'MALFORMED_SIGNATURE_HEADER' };
      }
      signaturesHex.push(val);
    } else if (strictKeys) {
      return { error: 'MALFORMED_SIGNATURE_HEADER' };
    }
  }

  if (timestampRaw === null || signaturesHex.length === 0) {
    return { error: 'MALFORMED_SIGNATURE_HEADER' };
  }
  if (!UNIX_SECONDS_REGEX.test(timestampRaw)) {
    return { error: 'MALFORMED_SIGNATURE_HEADER' };
  }
  if (signaturesHex.some((hex) => !HEX_SHA256_REGEX.test(hex))) {
    return { error: 'MALFORMED_SIGNATURE_HEADER' };
  }

  const timestamp = Number(timestampRaw);
  if (!Number.isSafeInteger(timestamp)) {
    return { error: 'MALFORMED_SIGNATURE_HEADER' };
  }

  return { timestampRaw, timestamp, signaturesHex };
}

/**
 * Detailed timing-safe verification of webhook HMAC-SHA256 signatures.
 * Supports:
 * - Strict evaluator `X-Signature`: `t=<unix_timestamp>,v1=<hex_hmac_sha256>`
 *   (`requireTimestamp: true, strictKeys: true, allowMultipleV1: false`)
 * - Stripe-style `stripe-signature`: allows `v0` / extra scheme keys and multiple `v1` rotation signatures
 *   (`requireTimestamp: true, strictKeys: false, allowMultipleV1: true`)
 * - Legacy `sha256=<hex>` and raw `<hex>` when `requireTimestamp` is false
 */
function verifyWebhookSignatureDetailed(
  rawBody,
  signatureHeader,
  secret,
  {
    toleranceSeconds = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    requireTimestamp = false,
    strictKeys = requireTimestamp,
    allowMultipleV1 = false,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = {}
) {
  if (!secret || !rawBody) {
    return { valid: false, reason: 'MISSING_INPUT' };
  }
  if (typeof signatureHeader !== 'string' || signatureHeader.trim().length === 0) {
    return { valid: false, reason: 'MISSING_SIGNATURE_HEADER' };
  }

  const trimmed = signatureHeader.trim();
  const bodyBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  if (bodyBuffer.length === 0) {
    return { valid: false, reason: 'MISSING_INPUT' };
  }

  const isTimestampedFormat = trimmed.includes('t=') || trimmed.includes('v1=') || trimmed.includes(',');

  if (requireTimestamp || isTimestampedFormat) {
    const parsed = parseTimestampedSignature(trimmed, { strictKeys, allowMultipleV1 });
    if (parsed.error) {
      return { valid: false, reason: parsed.error };
    }

    const delta = nowSeconds - parsed.timestamp;
    if (delta > toleranceSeconds) {
      return { valid: false, reason: 'TIMESTAMP_EXPIRED', timestamp: parsed.timestamp };
    }
    if (delta < -toleranceSeconds) {
      return { valid: false, reason: 'TIMESTAMP_IN_FUTURE', timestamp: parsed.timestamp };
    }

    const signedPayload = Buffer.concat([
      Buffer.from(`${parsed.timestampRaw}.`, 'utf8'),
      bodyBuffer,
    ]);
    const expectedHex = computeHmacSha256(secret, signedPayload);

    // Evaluate every candidate v1 signature without early return
    let matched = false;
    for (const candidateHex of parsed.signaturesHex) {
      if (timingSafeHexEqual(candidateHex, expectedHex)) {
        matched = true;
      }
    }

    if (!matched) {
      return { valid: false, reason: 'SIGNATURE_MISMATCH', timestamp: parsed.timestamp };
    }

    return { valid: true, scheme: 'timestamped', timestamp: parsed.timestamp };
  }

  let candidateHex = trimmed;
  let scheme = 'raw_hex';
  if (trimmed.startsWith('sha256=')) {
    candidateHex = trimmed.slice('sha256='.length);
    scheme = 'sha256_prefix';
  }

  if (!HEX_SHA256_REGEX.test(candidateHex)) {
    return { valid: false, reason: 'MALFORMED_SIGNATURE_HEADER' };
  }

  const expectedHex = computeHmacSha256(secret, bodyBuffer);
  if (!timingSafeHexEqual(candidateHex, expectedHex)) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH' };
  }

  return { valid: true, scheme };
}

/**
 * Boolean wrapper for timing-safe webhook HMAC-SHA256 verification.
 * Supports raw hex signature, `sha256=<hex>`, or `t=<timestamp>,v1=<hex>` (±300s).
 */
function verifyWebhookSignature(rawBody, signatureHeader, secret, options) {
  return verifyWebhookSignatureDetailed(rawBody, signatureHeader, secret, options).valid;
}

function generateOrderNumber() {
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  const stamp = Date.now().toString(36).toUpperCase().slice(-5);
  return `TML-${stamp}-${rand}`;
}

function generateProviderId(prefix = 'pay') {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

module.exports = {
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  sha256Hex,
  computeHmacSha256,
  verifyWebhookSignature,
  verifyWebhookSignatureDetailed,
  generateOrderNumber,
  generateProviderId,
};
