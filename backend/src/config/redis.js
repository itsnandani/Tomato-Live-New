const IORedis = require('ioredis');
const config = require('./env');
const logger = require('../utils/logger');

let redisClient = null;
let bullConnection = null;
let redisAvailable = false;

function createRedisInstance(options = {}) {
  return new IORedis(config.redis.url, {
    maxRetriesPerRequest: options.forBullMQ ? null : 2,
    // Disabled for Upstash / restricted-ACL Redis users that disallow the INFO command
    enableReadyCheck: false,
    lazyConnect: true,
    connectTimeout: 10000,
    ...(config.redis.tls ? { tls: {} } : {}),
    retryStrategy(times) {
      if (times > 5 && !options.forBullMQ) {
        return null;
      }
      return Math.min(times * 500, 3000);
    },
    ...options.extra,
  });
}

async function initRedis() {
  if (!config.redis.enabled) {
    logger.info('Redis disabled by configuration (REDIS_ENABLED=false)');
    redisAvailable = false;
    return null;
  }

  try {
    redisClient = createRedisInstance({ forBullMQ: false });
    redisClient.on('ready', () => {
      redisAvailable = true;
      logger.info('Redis connected');
    });
    redisClient.on('error', (err) => {
      redisAvailable = false;
      logger.warn('Redis error', { error: err.message });
    });
    redisClient.on('end', () => {
      redisAvailable = false;
    });

    await redisClient.connect();
    await redisClient.ping();
    redisAvailable = true;
    return redisClient;
  } catch (err) {
    redisAvailable = false;
    logger.warn('Redis unavailable — running with degraded in-process fallbacks', {
      error: err.message,
    });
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
}

module.exports = {
  initRedis,
  getRedisClient,
  getBullConnection,
  isRedisAvailable,
  healthCheck,
  closeRedis,
};
