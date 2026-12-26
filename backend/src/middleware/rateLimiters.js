const rateLimit = require('express-rate-limit');
const config = require('../config/env');
const { getRedisClient } = require('../config/redis');
const logger = require('../utils/logger');

const LUA_INCR_WITH_TTL = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end
return { current, pttl }
`;

/**
 * Shared Redis-backed express-rate-limit store using an atomic Lua INCR+PEXPIRE script.
 * Gracefully degrades to a bounded in-memory Map whenever Redis is unavailable so
 * transient Redis outages never block legitimate API traffic.
 */
class RedisRateLimitStore {
  constructor({ prefix = 'rl:', windowMs = 15 * 60 * 1000, getClient = getRedisClient } = {}) {
    this.prefix = prefix;
    this.windowMs = windowMs;
    this.getClient = getClient;
    this.localHits = new Map();
    this.lastBackend = 'memory';
  }

  init(options) {
    if (options?.windowMs) {
      this.windowMs = options.windowMs;
    }
  }

  _fullKey(key) {
    return `${this.prefix}${key}`;
  }

  _localIncrement(key) {
    this.lastBackend = 'memory';
    const now = Date.now();
    const existing = this.localHits.get(key);
    if (!existing || existing.resetAt <= now) {
      const entry = { totalHits: 1, resetAt: now + this.windowMs };
      this.localHits.set(key, entry);
      if (this.localHits.size > 5000) {
        for (const [k, v] of this.localHits) {
          if (v.resetAt <= now) this.localHits.delete(k);
        }
      }
      return { totalHits: 1, resetTime: new Date(entry.resetAt) };
    }
    existing.totalHits += 1;
    return { totalHits: existing.totalHits, resetTime: new Date(existing.resetAt) };
  }

  async increment(key) {
    const client = this.getClient();
    if (!client) {
      return this._localIncrement(key);
    }
    try {
      const res = await client.eval(LUA_INCR_WITH_TTL, 1, this._fullKey(key), String(this.windowMs));
      const totalHits = Number(res[0]);
      const pttl = Math.max(0, Number(res[1]));
      this.lastBackend = 'redis';
      return {
        totalHits,
        resetTime: new Date(Date.now() + pttl),
      };
    } catch (err) {
      logger.warn('Redis rate limiter fell back to in-memory store', { error: err.message });
      return this._localIncrement(key);
    }
  }

  async decrement(key) {
    const client = this.getClient();
    if (client) {
      try {
        const val = await client.decr(this._fullKey(key));
        if (val <= 0) await client.del(this._fullKey(key));
        return;
      } catch {
        // Fall through to local map decrement
      }
    }
    const existing = this.localHits.get(key);
    if (existing) {
      existing.totalHits = Math.max(0, existing.totalHits - 1);
      if (existing.totalHits === 0) this.localHits.delete(key);
    }
  }

  async resetKey(key) {
    this.localHits.delete(key);
    const client = this.getClient();
    if (client) {
      try {
        await client.del(this._fullKey(key));
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

function normalizeEmailKey(email) {
  return String(email || '')
    .trim()
    .toLowerCase()
    .slice(0, 160);
}

function createLimiter({ prefix, windowMs, max, code, message, keyGenerator, skipSuccessfulRequests = false, getClient }) {
  const store = new RedisRateLimitStore({ prefix, windowMs, getClient });
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests,
    store,
    ...(keyGenerator ? { keyGenerator } : {}),
    message: {
      success: false,
      error: { code, message },
    },
  });
}

function createApiLimiter(opts = {}) {
  return createLimiter({
    prefix: 'rl:api:',
    windowMs: opts.windowMs || config.rateLimit.windowMs,
    max: opts.max || config.rateLimit.apiMax,
    code: 'RATE_LIMITED',
    message: 'Too many requests, please try again later.',
    getClient: opts.getClient,
  });
}

function createAuthLoginLimiter(opts = {}) {
  return createLimiter({
    prefix: 'rl:login:',
    windowMs: opts.windowMs || config.rateLimit.windowMs,
    max: opts.max || config.rateLimit.loginMax,
    code: 'LOGIN_RATE_LIMITED',
    message: 'Too many failed login attempts. Please wait before trying again.',
    skipSuccessfulRequests: true,
    // Key by IP + normalized email so one brute-force target doesn't lock out unrelated users on shared NAT
    keyGenerator: (req) => `${req.ip || 'unknown'}:${normalizeEmailKey(req.body?.email) || 'none'}`,
    getClient: opts.getClient,
  });
}

function createAuthRegisterLimiter(opts = {}) {
  return createLimiter({
    prefix: 'rl:register:',
    windowMs: opts.windowMs || config.rateLimit.windowMs,
    max: opts.max || config.rateLimit.registerMax,
    code: 'RATE_LIMITED',
    message: 'Too many registration attempts, please try again later.',
    getClient: opts.getClient,
  });
}

function maybeMiddleware(middleware) {
  return (req, res, next) => {
    if (config.isTest) return next();
    return middleware(req, res, next);
  };
}

module.exports = {
  RedisRateLimitStore,
  createApiLimiter,
  createAuthLoginLimiter,
  createAuthRegisterLimiter,
  maybeMiddleware,
  normalizeEmailKey,
};
