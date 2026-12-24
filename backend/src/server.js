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
  const httpServer = http.createServer(app);

  // Initialize Socket.IO with JWT auth
  socketManager.initSocketServer(httpServer);

  // Initialize Redis (optional graceful degradation if offline)
  await redis.initRedis();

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

  // Start BullMQ worker & repeatable sweeps if Redis is available
  if (redis.isRedisAvailable()) {
    dispatchWorker.startDispatchWorker();
    await dispatchQueue.scheduleMaintenanceJobs();
  }

  httpServer.listen(config.port, () => {
    logger.info(`Tomato Live backend running on http://localhost:${config.port}`);
    logger.info(`Swagger docs available at http://localhost:${config.port}/api-docs`);
  });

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
