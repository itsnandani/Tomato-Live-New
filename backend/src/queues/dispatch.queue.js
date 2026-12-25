const { Queue } = require('bullmq');
const config = require('../config/env');
const { getBullConnection, isRedisAvailable } = require('../config/redis');
const logger = require('../utils/logger');

const QUEUE_NAME = 'tomato-dispatch';

let dispatchQueue = null;

function getDispatchQueue() {
  if (!isRedisAvailable()) return null;
  if (!dispatchQueue) {
    const connection = getBullConnection();
    if (!connection) return null;
    dispatchQueue = new Queue(QUEUE_NAME, {
      connection,
      // Skip BullMQ's startup INFO command (blocked by Upstash / restricted-ACL Redis)
      skipVersionCheck: true,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    });
    dispatchQueue.on('error', (err) => {
      logger.warn('BullMQ dispatch queue error', { error: err.message });
    });
  }
  return dispatchQueue;
}

async function scheduleOfferTimeout(offerId, orderId, delayMs = 30000) {
  const queue = getDispatchQueue();
  if (!queue) {
    logger.debug('BullMQ unavailable; skipping delayed timeout enqueue', { offerId });
    return null;
  }
  return queue.add(
    'offer-timeout',
    { offerId, orderId },
    {
      delay: Math.max(0, delayMs),
      jobId: `offer-timeout-${offerId}`,
    }
  );
}

async function cancelOfferTimeout(offerId) {
  const queue = getDispatchQueue();
  if (!queue) return false;
  try {
    const job = await queue.getJob(`offer-timeout-${offerId}`);
    if (job) {
      await job.remove();
      return true;
    }
  } catch (err) {
    logger.warn('Failed to cancel offer timeout job', { offerId, error: err.message });
  }
  return false;
}

async function enqueueDispatchOrder(orderId) {
  const queue = getDispatchQueue();
  if (!queue) return null;
  return queue.add(
    'dispatch-order',
    { orderId },
    { jobId: `dispatch-${orderId}-${Date.now()}` }
  );
}

async function enqueueOrderCreated(order) {
  const queue = getDispatchQueue();
  if (!queue) return null;
  return queue.add(
    'order-created',
    {
      orderId: order.id,
      orderNumber: order.order_number,
      restaurantId: order.restaurant_id,
      totalCents: order.total_cents,
    },
    { jobId: `order-created-${order.id}` }
  );
}

async function getQueueStats() {
  const queue = getDispatchQueue();
  if (!queue) {
    return { status: 'unavailable', queue: QUEUE_NAME };
  }
  try {
    const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'completed', 'failed');
    return { status: 'ok', queue: QUEUE_NAME, counts };
  } catch (err) {
    return { status: 'error', queue: QUEUE_NAME, message: err.message };
  }
}

async function scheduleMaintenanceJobs() {
  const queue = getDispatchQueue();
  if (!queue) return;

  const everyMs = Math.max(15000, config.dispatch.sweepIntervalMs || 15000);

  if (typeof queue.upsertJobScheduler === 'function') {
    await queue.upsertJobScheduler(
      'repeat-offline-rider-sweep',
      { every: everyMs },
      { name: 'offline-rider-sweep', data: {} }
    );
    await queue.upsertJobScheduler(
      'repeat-expired-offer-sweep',
      { every: everyMs },
      { name: 'expired-offer-sweep', data: {} }
    );
    return;
  }

  await queue.add(
    'offline-rider-sweep',
    {},
    {
      repeat: { every: everyMs },
      jobId: 'repeat-offline-rider-sweep',
    }
  );

  await queue.add(
    'expired-offer-sweep',
    {},
    {
      repeat: { every: everyMs },
      jobId: 'repeat-expired-offer-sweep',
    }
  );
}

async function closeDispatchQueue() {
  if (dispatchQueue) {
    await dispatchQueue.close();
    dispatchQueue = null;
  }
}

module.exports = {
  QUEUE_NAME,
  getDispatchQueue,
  scheduleOfferTimeout,
  cancelOfferTimeout,
  enqueueDispatchOrder,
  enqueueOrderCreated,
  getQueueStats,
  scheduleMaintenanceJobs,
  closeDispatchQueue,
};
