const crypto = require('crypto');

function sha256Hex(input) {
  const data = typeof input === 'string' || Buffer.isBuffer(input) ? input : JSON.stringify(input);
  return crypto.createHash('sha256').update(data).digest('hex');
}

function computeHmacSha256(secret, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

/**
 * Timing-safe verification of webhook HMAC-SHA256 signatures.
 * Supports raw hex signature, `sha256=<hex>`, or `t=<timestamp>,v1=<hex>`.
 */
function verifyWebhookSignature(rawBody, signatureHeader, secret) {
  if (!signatureHeader || !secret || !rawBody) {
    return false;
  }

  const trimmed = String(signatureHeader).trim();
  let candidateHex = trimmed;
  let signedPayload = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');

  if (trimmed.startsWith('sha256=')) {
    candidateHex = trimmed.slice('sha256='.length);
  } else if (trimmed.includes('v1=')) {
    const parts = Object.fromEntries(
      trimmed.split(',').map((segment) => {
        const idx = segment.indexOf('=');
        return idx === -1 ? [segment.trim(), ''] : [segment.slice(0, idx).trim(), segment.slice(idx + 1).trim()];
      })
    );
    if (!parts.t || !parts.v1) return false;
    candidateHex = parts.v1;
    signedPayload = Buffer.concat([
      Buffer.from(`${parts.t}.`, 'utf8'),
      signedPayload,
    ]);
  }

  if (!/^[a-fA-F0-9]{64}$/.test(candidateHex)) {
    return false;
  }

  const expectedHex = computeHmacSha256(secret, signedPayload);
  const candidateBuf = Buffer.from(candidateHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (candidateBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(candidateBuf, expectedBuf);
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
  sha256Hex,
  computeHmacSha256,
  verifyWebhookSignature,
  generateOrderNumber,
  generateProviderId,
};
