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

const databaseUrl =
  process.env.DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5432/tomato_live_new';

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
    poolMax: Number(process.env.PG_POOL_MAX || 20),
    connectTimeoutMs: Number(process.env.PG_CONNECT_TIMEOUT_MS || 15000),
    ssl: shouldUsePgSsl(databaseUrl),
  },

  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379',
    enabled: process.env.REDIS_ENABLED !== 'false',
    tls: (process.env.REDIS_URL || '').startsWith('rediss://') || process.env.REDIS_TLS === 'true',
  },

  jwt: {
    secret: requireSecret(
      'JWT_SECRET',
      'tomato_live_new_dev_only_jwt_secret_change_in_production_2026'
    ),
    expiresIn: process.env.JWT_EXPIRES_IN || '24h',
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
  },

  ai: {
    apiKey: process.env.AI_PROVIDER_API_KEY || '',
    baseUrl: (process.env.AI_PROVIDER_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    model: process.env.AI_MODEL || 'gpt-4o-mini',
    timeoutMs: Number(process.env.AI_REQUEST_TIMEOUT_MS || 8000),
  },
};

module.exports = config;
