const { Worker } = require('bullmq');
const { getBullConnection, isRedisAvailable } = require('../config/redis');
const { QUEUE_NAME } = require('../queues/dispatch.queue');
const dispatchService = require('../services/dispatch.service');
const riderService = require('../services/rider.service');
const socketManager = require('../sockets/socketManager');
const logger = require('../utils/logger');

let worker = null;

function startDispatchWorker() {
  if (worker) return worker;
  if (!isRedisAvailable()) {
    logger.info('Dispatch worker not started (Redis unavailable)');
    return null;
  }

  const connection = getBullConnection();
  if (!connection) return null;

  worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      switch (job.name) {
        case 'order-created':
          logger.info('Processed order-created job', {
            jobId: job.id,
            orderId: job.data.orderId,
            orderNumber: job.data.orderNumber,
          });
          socketManager.emitToOrder(job.data.orderId, 'order:queued', {
            orderId: job.data.orderId,
            orderNumber: job.data.orderNumber,
            queuedAt: new Date().toISOString(),
          });
          return { acknowledged: true, orderId: job.data.orderId };

        case 'dispatch-order':
          return dispatchService.dispatchOrder(job.data.orderId);

        case 'offer-timeout':
          return dispatchService.expireOfferAndReassign(job.data.offerId);

        case 'offline-rider-sweep': {
          const offlineRiders = await riderService.markStaleRidersOffline();
          for (const rider of offlineRiders) {
            socketManager.emitToRider(rider.id, 'rider:offline', {
              riderId: rider.id,
              reason: 'No location heartbeat for over 60 seconds',
            });
          }
          return { markedOffline: offlineRiders.length };
        }

        case 'expired-offer-sweep': {
          const expired = await dispatchService.sweepExpiredOffers();
          const recovered = await dispatchService.sweepReadyOrdersForDispatch();
          return { expiredCount: expired.length, recovered };
        }

        default:
          logger.warn('Unknown dispatch job name', { name: job.name });
          return null;
      }
    },
    {
      connection,
      concurrency: 5,
      // Skip BullMQ's startup INFO command (blocked by Upstash / restricted-ACL Redis)
      skipVersionCheck: true,
    }
  );

  worker.on('error', (err) => {
    logger.warn('BullMQ dispatch worker error', { error: err.message });
  });

  worker.on('completed', (job) => {
    if (!['offline-rider-sweep', 'expired-offer-sweep'].includes(job?.name)) {
      logger.info('Dispatch worker job completed', {
        jobId: job?.id,
        name: job?.name,
      });
    }
  });

  worker.on('failed', (job, err) => {
    logger.error('Dispatch worker job failed', {
      jobId: job?.id,
      name: job?.name,
      attemptsMade: job?.attemptsMade,
      error: err.message,
    });
  });

  logger.info('BullMQ dispatch worker started', { queue: QUEUE_NAME });
  return worker;
}

async function stopDispatchWorker() {
  if (worker) {
    await worker.close();
    worker = null;
  }
}

function isWorkerRunning() {
  return Boolean(worker);
}

module.exports = {
  startDispatchWorker,
  stopDispatchWorker,
  isWorkerRunning,
};
