const dotenv = require('dotenv');

dotenv.config();

const nodeEnv = process.env.NODE_ENV || 'development';
const isProduction = nodeEnv === 'production';

function requireSecret(name, devFallback) {
  const value = process.env[name];
  if (value && value.trim().length > 0) return value.trim();
  if (isProduction) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return devFallback;
}

function parseCorsOrigins(raw) {
  return String(raw || 'http://localhost:5173')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function shouldUsePgSsl(dbUrl) {
  if (process.env.PG_SSL === 'true') return true;
  if (process.env.PG_SSL === 'false') return false;
  return /neon\.tech|sslmode=(require|verify-full|verify-ca)/i.test(dbUrl || '');
}

function sanitizeEnvUrl(raw) {
  if (!raw) return '';
  let value = String(raw).trim();
  // Strip accidental surrounding single/double quotes from dashboard copy-paste
  if (
    (value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith('"') && value.endsWith('"'))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

function diagnoseDatabaseUrl(dbUrl) {
  if (!dbUrl) return 'DATABASE_URL is empty';
  if (/^psql\s+/i.test(dbUrl)) {
    return "DATABASE_URL starts with 'psql '. Paste ONLY the postgresql://... URI (remove psql and quotes).";
  }
  if (/^DATABASE_URL=/i.test(dbUrl)) {
    return "DATABASE_URL includes a 'DATABASE_URL=' prefix. Paste ONLY the value starting with postgresql://.";
  }
  try {
    const parsed = new URL(dbUrl);
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
      return `DATABASE_URL must start with postgresql:// or postgres:// (got ${parsed.protocol})`;
    }
    if (!parsed.hostname || parsed.hostname === 'base') {
      return `DATABASE_URL resolved to invalid hostname '${parsed.hostname || '(empty)'}'. Check the copied Neon URI.`;
    }
    return null;
  } catch {
    return 'DATABASE_URL is not a valid postgresql:// URI (check for stray quotes, spaces, or unencoded special characters in password).';
  }
}

function diagnoseRedisUrl(redisUrl) {
  if (!redisUrl) return 'REDIS_URL is empty';
  if (/^redis-cli\s+/i.test(redisUrl)) {
    return "REDIS_URL starts with 'redis-cli '. Paste ONLY the rediss://... URI from Upstash.";
  }
  if (/^REDIS_URL=/i.test(redisUrl)) {
    return "REDIS_URL includes a 'REDIS_URL=' prefix. Paste ONLY the value starting with rediss:// or redis://.";
  }
  try {
    const parsed = new URL(redisUrl);
    if (!['redis:', 'rediss:'].includes(parsed.protocol)) {
      return `REDIS_URL must start with rediss:// or redis:// (got ${parsed.protocol})`;
    }
    if (!parsed.hostname || parsed.hostname === 'base') {
      return `REDIS_URL resolved to invalid hostname '${parsed.hostname || '(empty)'}'.`;
    }
    return null;
  } catch {
    return 'REDIS_URL is not a valid redis:// or rediss:// URI.';
  }
}

function safeHost(urlStr) {
  try {
    const parsed = new URL(urlStr);
    return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`;
  } catch {
    return '(invalid-url)';
  }
}

const rawDatabaseUrl = sanitizeEnvUrl(process.env.DATABASE_URL);
const databaseUrl =
  rawDatabaseUrl ||
  'postgresql://postgres:postgres@localhost:5432/tomato_live_new';

const rawRedisUrl = sanitizeEnvUrl(process.env.REDIS_URL);
const redisUrl = rawRedisUrl || 'redis://localhost:6379';

const databaseUrlIssue = rawDatabaseUrl ? diagnoseDatabaseUrl(rawDatabaseUrl) : null;
const redisUrlIssue = rawRedisUrl ? diagnoseRedisUrl(rawRedisUrl) : null;

function parsePositiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const config = {
  nodeEnv,
  isProduction,
  isTest: nodeEnv === 'test',
  port: Number(process.env.PORT || 5001),
  publicApiUrl: (
    process.env.PUBLIC_API_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    `http://localhost:${Number(process.env.PORT || 5001)}`
  ).replace(/\/+$/, ''),
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:5173',
  corsOrigins: parseCorsOrigins(process.env.CORS_ORIGIN || 'http://localhost:5173'),

  db: {
    url: databaseUrl,
    safeTarget: safeHost(databaseUrl),
    configIssue: databaseUrlIssue,
    poolMax: Number(process.env.PG_POOL_MAX || 20),
    connectTimeoutMs: Number(process.env.PG_CONNECT_TIMEOUT_MS || 15000),
    ssl: shouldUsePgSsl(databaseUrl),
  },

  redis: {
    url: redisUrl,
    safeTarget: safeHost(redisUrl),
    configIssue: redisUrlIssue,
    enabled: process.env.REDIS_ENABLED !== 'false',
    tls: redisUrl.startsWith('rediss://') || process.env.REDIS_TLS === 'true',
  },

  jwt: {
    secret: requireSecret(
      'JWT_SECRET',
      'tomato_live_new_dev_only_jwt_secret_change_in_production_2026'
    ),
    expiresIn: process.env.JWT_EXPIRES_IN || '24h',
  },

  orders: {
    // Dedicated serviceable restaurant-to-customer delivery radius (independent from rider search radius).
    // Default 25 km covers intra-city delivery while rejecting accidental cross-city destinations.
    maxDeliveryRadiusKm:
      Number.isFinite(Number(process.env.MAX_DELIVERY_RADIUS_KM)) &&
      Number(process.env.MAX_DELIVERY_RADIUS_KM) > 0
        ? Number(process.env.MAX_DELIVERY_RADIUS_KM)
        : 25,
  },

  dispatch: {
    offerTtlSeconds: Number(process.env.DISPATCH_OFFER_TTL_SECONDS || 30),
    riderOfflineThresholdSeconds: Number(
      process.env.RIDER_OFFLINE_THRESHOLD_SECONDS || 60
    ),
    maxSearchRadiusKm: Number(process.env.DISPATCH_MAX_SEARCH_RADIUS_KM || 15),
    averageSpeedKmh: Number(process.env.AVERAGE_DELIVERY_SPEED_KMH || 25),
    deliveryFeeCents: Number(process.env.DELIVERY_FEE_CENTS || 4000),
    taxRateBps: Number(process.env.TAX_RATE_BPS || 500),
    sweepIntervalMs: Number(process.env.DISPATCH_SWEEP_INTERVAL_MS || 15000),
  },

  payment: {
    provider: process.env.PAYMENT_PROVIDER || 'mock',
    currency: process.env.PAYMENT_CURRENCY || 'INR',
    webhookSecret: requireSecret(
      'PAYMENT_WEBHOOK_SECRET',
      'tomato_live_new_dev_webhook_secret_change_in_production'
    ),
    allowMockSimulation: isProduction
      ? process.env.ALLOW_MOCK_PAYMENT_SIMULATION === 'true'
      : process.env.ALLOW_MOCK_PAYMENT_SIMULATION !== 'false',
    razorpay: {
      keyId: (process.env.RAZORPAY_KEY_ID || '').trim(),
      keySecret: (process.env.RAZORPAY_KEY_SECRET || '').trim(),
      webhookSecret: (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim(),
      apiBaseUrl: (process.env.RAZORPAY_API_BASE_URL || 'https://api.razorpay.com/v1').replace(/\/+$/, ''),
      timeoutMs: Number(process.env.RAZORPAY_TIMEOUT_MS || 10000),
    },
  },

  ai: {
    apiKey: process.env.AI_PROVIDER_API_KEY || '',
    baseUrl: (process.env.AI_PROVIDER_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    model: process.env.AI_MODEL || 'gpt-4o-mini',
    timeoutMs: Number(process.env.AI_REQUEST_TIMEOUT_MS || 8000),
  },

  eval: {
    enabled: process.env.ENABLE_EVAL_ACTORS === 'true',
  },

  // Production defaults remain strict (500 API / 20 register / 10 login per 15m).
  // Explicit positive-integer env overrides allow isolated staging load tests without weakening production.
  rateLimit: {
    windowMs: parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
    apiMax: parsePositiveInt(process.env.RATE_LIMIT_API_MAX, 500),
    registerMax: parsePositiveInt(process.env.RATE_LIMIT_REGISTER_MAX, 20),
    loginMax: parsePositiveInt(process.env.RATE_LIMIT_LOGIN_MAX, 10),
  },
};

module.exports = config;
