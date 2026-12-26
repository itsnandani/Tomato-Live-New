const IORedis = require('ioredis');
const config = require('./env');
const logger = require('../utils/logger');

let redisClient = null;
let bullConnection = null;
let redisAvailable = false;
let closing = false;
let reconnectTimer = null;
let reconnectAttempt = 0;

const readyListeners = new Set();
const disconnectListeners = new Set();

function notifyReady() {
  for (const fn of [...readyListeners]) {
    try {
      Promise.resolve(fn()).catch((err) => {
        logger.warn('Redis ready listener failed', { error: err.message });
      });
    } catch (err) {
      logger.warn('Redis ready listener threw', { error: err.message });
    }
  }
}

function notifyDisconnect() {
  for (const fn of [...disconnectListeners]) {
    try {
      fn();
    } catch (err) {
      logger.warn('Redis disconnect listener threw', { error: err.message });
    }
  }
}

function onRedisReady(listener) {
  readyListeners.add(listener);
  return () => readyListeners.delete(listener);
}

function onRedisDisconnect(listener) {
  disconnectListeners.add(listener);
  return () => disconnectListeners.delete(listener);
}

function createRedisInstance(options = {}) {
  return new IORedis(config.redis.url, {
    maxRetriesPerRequest: options.forBullMQ ? null : 2,
    // Disabled for Upstash / restricted-ACL Redis users that disallow the INFO command
    enableReadyCheck: false,
    lazyConnect: true,
    connectTimeout: 10000,
    ...(config.redis.tls ? { tls: {} } : {}),
    retryStrategy(times) {
      if (closing) return null;
      if (times > 5 && !options.forBullMQ) {
        return null;
      }
      return Math.min(times * 500, 3000);
    },
    ...options.extra,
  });
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (closing || !config.redis.enabled || reconnectTimer) return;
  const delayMs = Math.min(30000, 5000 * Math.pow(2, reconnectAttempt));
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (closing || redisAvailable) return;
    await initRedis({ isRetry: true });
  }, delayMs);
  if (typeof reconnectTimer.unref === 'function') {
    reconnectTimer.unref();
  }
}

function setAvailable(nextAvailable) {
  const prev = redisAvailable;
  redisAvailable = nextAvailable;
  if (!prev && nextAvailable) {
    reconnectAttempt = 0;
    clearReconnectTimer();
    notifyReady();
  } else if (prev && !nextAvailable) {
    notifyDisconnect();
    scheduleReconnect();
  }
}

async function initRedis({ isRetry = false } = {}) {
  if (!config.redis.enabled) {
    if (!isRetry) logger.info('Redis disabled by configuration (REDIS_ENABLED=false)');
    redisAvailable = false;
    return null;
  }

  if (redisClient && redisAvailable) {
    return redisClient;
  }

  if (redisClient) {
    try {
      redisClient.disconnect();
    } catch {
      // Ignore cleanup errors before reconnect
    }
    redisClient = null;
  }

  try {
    redisClient = createRedisInstance({ forBullMQ: false });
    redisClient.on('ready', () => {
      logger.info('Redis connected');
      setAvailable(true);
    });
    redisClient.on('error', (err) => {
      logger.warn('Redis error', { error: err.message });
      setAvailable(false);
    });
    redisClient.on('end', () => {
      setAvailable(false);
    });

    await redisClient.connect();
    await redisClient.ping();
    setAvailable(true);
    return redisClient;
  } catch (err) {
    logger.warn('Redis unavailable — running with degraded in-process fallbacks; will retry', {
      error: err.message,
    });
    setAvailable(false);
    scheduleReconnect();
    return null;
  }
}

function getRedisClient() {
  return redisAvailable ? redisClient : null;
}

function isRedisAvailable() {
  return redisAvailable;
}

function getBullConnection() {
  if (!config.redis.enabled || !redisAvailable) {
    return null;
  }
  if (!bullConnection) {
    bullConnection = createRedisInstance({ forBullMQ: true });
    bullConnection.on('error', (err) => {
      logger.warn('BullMQ Redis connection error', { error: err.message });
    });
  }
  return bullConnection;
}

/**
 * Create a dedicated pub/sub Redis client pair (used by Socket.IO adapter & SSE Pub/Sub).
 * Returns null when Redis is disabled or unavailable.
 */
async function createPubSubClients(label = 'pubsub') {
  if (!config.redis.enabled || !redisAvailable) {
    return null;
  }
  const pub = createRedisInstance({ forBullMQ: true });
  const sub = createRedisInstance({ forBullMQ: true });
  pub.on('error', (err) => logger.warn(`Redis ${label} pub error`, { error: err.message }));
  sub.on('error', (err) => logger.warn(`Redis ${label} sub error`, { error: err.message }));
  try {
    await Promise.all([pub.connect(), sub.connect()]);
    return { pub, sub };
  } catch (err) {
    try { pub.disconnect(); } catch {}
    try { sub.disconnect(); } catch {}
    logger.warn(`Failed to initialize Redis ${label} clients`, { error: err.message });
    return null;
  }
}

async function healthCheck() {
  if (!config.redis.enabled) return { status: 'disabled' };
  if (!redisClient || !redisAvailable) return { status: 'unavailable' };
  try {
    const pong = await redisClient.ping();
    return { status: pong === 'PONG' ? 'ok' : 'degraded' };
  } catch (err) {
    return { status: 'error', message: err.message };
  }
}

async function closeRedis() {
  closing = true;
  clearReconnectTimer();
  if (bullConnection) {
    try {
      await bullConnection.quit();
    } catch (_) {
      bullConnection.disconnect();
    }
    bullConnection = null;
  }
  if (redisClient) {
    try {
      await redisClient.quit();
    } catch (_) {
      redisClient.disconnect();
    }
    redisClient = null;
  }
  redisAvailable = false;
  closing = false;
}

module.exports = {
  initRedis,
  getRedisClient,
  getBullConnection,
  createPubSubClients,
  isRedisAvailable,
  onRedisReady,
  onRedisDisconnect,
  healthCheck,
  closeRedis,
};
