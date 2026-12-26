const jwt = require('jsonwebtoken');
const config = require('../config/env');
const { query } = require('../config/db');
const { getRedisClient } = require('../config/redis');
const { sha256Hex } = require('../utils/crypto');
const { unauthorized, forbidden } = require('../utils/errors');

const REVOKED_TOKEN_PREFIX = 'auth:revoked:';
const VALID_ROLES = Object.freeze(['customer', 'restaurant', 'rider', 'admin']);

function extractToken(req) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length).trim() || null;
}

function revocationKey(token, decoded = null) {
  const payload = decoded || jwt.decode(token);
  const id = payload?.jti ? `jti:${payload.jti}` : `tok:${sha256Hex(token)}`;
  return `${REVOKED_TOKEN_PREFIX}${id}`;
}

async function revokeToken(token) {
  if (!token) return false;
  const redis = getRedisClient();
  if (!redis) return false;
  try {
    const decoded = jwt.decode(token);
    const nowSec = Math.floor(Date.now() / 1000);
    const ttl = decoded?.exp ? Math.max(1, decoded.exp - nowSec) : 3600;
    await redis.set(revocationKey(token, decoded), '1', 'EX', ttl);
    return true;
  } catch {
    return false;
  }
}

async function isTokenRevoked(token, decoded = null) {
  const redis = getRedisClient();
  if (!redis) return false;
  try {
    const exists = await redis.exists(revocationKey(token, decoded));
    return exists === 1;
  } catch {
    return false;
  }
}

async function resolveUserFromToken(token) {
  let payload;
  try {
    payload = jwt.verify(token, config.jwt.secret);
  } catch (err) {
    throw unauthorized('Invalid or expired authentication token', 'INVALID_TOKEN');
  }

  if (await isTokenRevoked(token, payload)) {
    throw unauthorized('Authentication token has been revoked', 'TOKEN_REVOKED');
  }

  const userRes = await query(
    `SELECT u.id, u.email, u.full_name, u.phone, u.role, u.is_active,
            c.id AS customer_id,
            r.id AS restaurant_id,
            rd.id AS rider_id
     FROM users u
     LEFT JOIN customers c ON c.user_id = u.id
     LEFT JOIN restaurants r ON r.user_id = u.id
     LEFT JOIN riders rd ON rd.user_id = u.id
     WHERE u.id = $1`,
    [payload.sub]
  );

  if (userRes.rowCount === 0 || !userRes.rows[0].is_active) {
    throw unauthorized('Account not found or inactive', 'ACCOUNT_INACTIVE');
  }

  const row = userRes.rows[0];
  if (!VALID_ROLES.includes(row.role)) {
    throw unauthorized('Account has an invalid role', 'INVALID_ROLE');
  }
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    phone: row.phone,
    role: row.role,
    customerId: row.customer_id || null,
    restaurantId: row.restaurant_id || null,
    riderId: row.rider_id || null,
  };
}

async function authenticate(req, _res, next) {
  try {
    const token = extractToken(req);
    if (!token) {
      throw unauthorized('Missing Bearer authentication token', 'MISSING_TOKEN');
    }
    req.user = await resolveUserFromToken(token);
    next();
  } catch (err) {
    next(err);
  }
}

function authorize(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(unauthorized());
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(
        forbidden(`Role '${req.user.role}' is not allowed to perform this action`, 'ROLE_FORBIDDEN')
      );
    }
    next();
  };
}

module.exports = {
  VALID_ROLES,
  authenticate,
  authorize,
  resolveUserFromToken,
  extractToken,
  revokeToken,
  isTokenRevoked,
};
