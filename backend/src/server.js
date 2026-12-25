const http = require('http');
const app = require('./app');
const config = require('./config/env');
const db = require('./config/db');
const redis = require('./config/redis');
const socketManager = require('./sockets/socketManager');
const dispatchService = require('./services/dispatch.service');
const dispatchQueue = require('./queues/dispatch.queue');
const dispatchWorker = require('./workers/dispatch.worker');
const logger = require('./utils/logger');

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

  // Initialize Redis & BullMQ worker non-blockingly after HTTP listener is up
  try {
    await redis.initRedis();
    if (redis.isRedisAvailable()) {
      dispatchWorker.startDispatchWorker();
      await dispatchQueue.scheduleMaintenanceJobs();
    }
  } catch (err) {
    logger.error('Redis/BullMQ initialization failed; HTTP server remains running', {
      error: err.message,
    });
  }

  const shutdown = async (signal) => {
    logger.info(`Received ${signal}; shutting down gracefully...`);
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

module.exports = { startServer };
