const http = require('http');
const app = require('./app');
const config = require('./config/env');
const db = require('./config/db');
const redis = require('./config/redis');
const socketManager = require('./sockets/socketManager');
const orderStream = require('./sockets/orderStream');
const dispatchService = require('./services/dispatch.service');
const dispatchQueue = require('./queues/dispatch.queue');
const dispatchWorker = require('./workers/dispatch.worker');
const logger = require('./utils/logger');

let redisSubsystemsInitPromise = null;

/**
 * Idempotently start BullMQ worker, maintenance schedulers, Socket.IO Redis adapter,
 * and multi-instance SSE Redis Pub/Sub whenever Redis connects or recovers after an outage.
 */
async function ensureRedisSubsystems({
  isAvailable = redis.isRedisAvailable,
  startWorker = dispatchWorker.startDispatchWorker,
  scheduleJobs = dispatchQueue.scheduleMaintenanceJobs,
  attachAdapter = socketManager.attachRedisAdapter,
  initSsePubSub = orderStream.initRedisPubSub,
} = {}) {
  if (!isAvailable()) return false;
  if (redisSubsystemsInitPromise) return redisSubsystemsInitPromise;

  redisSubsystemsInitPromise = (async () => {
    try {
      startWorker();
      await scheduleJobs();
      await attachAdapter();
      await initSsePubSub();
      return true;
    } catch (err) {
      logger.error('Redis/BullMQ subsystem initialization failed; HTTP server remains running', {
        error: err.message,
      });
      return false;
    }
  })().finally(() => {
    redisSubsystemsInitPromise = null;
  });

  return redisSubsystemsInitPromise;
}

async function startServer() {
  if (config.db.configIssue) {
    logger.error('Invalid DATABASE_URL configuration', { issue: config.db.configIssue });
  }
  if (config.redis.enabled && config.redis.configIssue) {
    logger.error('Invalid REDIS_URL configuration', { issue: config.redis.configIssue });
  }

  logger.info('Bootstrapping Tomato Live backend', {
    env: config.nodeEnv,
    port: config.port,
    dbTarget: config.db.safeTarget,
    dbSsl: config.db.ssl,
    redisEnabled: config.redis.enabled,
    redisTarget: config.redis.enabled ? config.redis.safeTarget : 'disabled',
    redisTls: config.redis.tls,
  });

  const httpServer = http.createServer(app);

  // Initialize Socket.IO with JWT auth
  socketManager.initSocketServer(httpServer);

  // Wire dispatch engine hooks to BullMQ queue & Socket.IO broadcaster
  dispatchService.configureDispatchHooks({
    queue: {
      scheduleOfferTimeout: dispatchQueue.scheduleOfferTimeout,
      cancelOfferTimeout: dispatchQueue.cancelOfferTimeout,
    },
    socket: {
      emitToOrder: socketManager.emitToOrder,
      emitToRider: socketManager.emitToRider,
      emitToRestaurant: socketManager.emitToRestaurant,
    },
  });

  // Bind HTTP server immediately so platform port detection & /health are never blocked by Redis/BullMQ
  await new Promise((resolve) => httpServer.listen(config.port, '0.0.0.0', resolve));
  logger.info(`Tomato Live backend running on http://0.0.0.0:${config.port}`);
  logger.info(`Swagger docs available at ${config.publicApiUrl}/api-docs`);

  // Register automatic recovery hook BEFORE initRedis() so even if Redis is down at boot
  // and comes up later, worker, schedulers, Socket.IO adapter, and SSE Pub/Sub all start cleanly.
  const unsubscribeReady = redis.onRedisReady(() => {
    ensureRedisSubsystems();
  });

  // Initialize Redis & BullMQ subsystems non-blockingly after HTTP listener is up
  await redis.initRedis();
  if (redis.isRedisAvailable()) {
    await ensureRedisSubsystems();
  }

  const shutdown = async (signal) => {
    logger.info(`Received ${signal}; shutting down gracefully...`);
    unsubscribeReady();
    await dispatchWorker.stopDispatchWorker();
    await dispatchQueue.closeDispatchQueue();
    await socketManager.closeSocketServer();
    await redis.closeRedis();
    await db.closePool();
    httpServer.close(() => process.exit(0));
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return httpServer;
}

if (require.main === module) {
  startServer().catch((err) => {
    logger.error('Failed to start server', { error: err.message });
    process.exit(1);
  });
}

module.exports = { startServer, ensureRedisSubsystems };
