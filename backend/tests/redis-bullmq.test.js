/**
 * Real Redis + BullMQ Infrastructure Integration Test Suite
 * Strictly non-destructive: uses isolated test keys/queue and cleans up ONLY its own test artifacts.
 */
const { Queue, Worker, QueueEvents } = require('bullmq');
const IORedis = require('ioredis');
const config = require('../src/config/env');
const { QUEUE_NAME } = require('../src/queues/dispatch.queue');

let redis = null;
let redisReachable = false;

beforeAll(async () => {
  redis = new IORedis(config.redis.url, {
    maxRetriesPerRequest: 1,
    lazyConnect: true,
    retryStrategy: () => null,
  });
  redis.on('error', () => {});
  try {
    await redis.connect();
    const pong = await redis.ping();
    redisReachable = pong === 'PONG';
  } catch {
    redisReachable = false;
  }
});

afterAll(async () => {
  if (redis) {
    try {
      await redis.quit();
    } catch {
      redis.disconnect();
    }
  }
});

const itRedis = (name, fn, timeout = 15000) =>
  test(
    name,
    async () => {
      if (!redisReachable) {
        console.warn(`Redis unavailable — skipping: ${name}`);
        return;
      }
      await fn();
    },
    timeout
  );

describe('Redis & BullMQ Infrastructure', () => {
  itRedis('1. connects to Redis and receives PONG', async () => {
    const pong = await redis.ping();
    expect(pong).toBe('PONG');
  });

  itRedis('2. connects to existing tomato-dispatch queue safely', async () => {
    const conn = new IORedis(config.redis.url, { maxRetriesPerRequest: null });
    const prodQueue = new Queue(QUEUE_NAME, { connection: conn });
    try {
      const counts = await prodQueue.getJobCounts(
        'waiting',
        'active',
        'delayed',
        'completed',
        'failed'
      );
      expect(typeof counts.waiting).toBe('number');
      expect(typeof counts.completed).toBe('number');
    } finally {
      await prodQueue.close();
      await conn.quit();
    }
  });

  itRedis('3-5. creates, receives, processes, and completes a BullMQ job', async () => {
    const testQueueName = `tomato-dispatch-verify-${Date.now()}`;
    const qConn = new IORedis(config.redis.url, { maxRetriesPerRequest: null });
    const wConn = new IORedis(config.redis.url, { maxRetriesPerRequest: null });
    const eConn = new IORedis(config.redis.url, { maxRetriesPerRequest: null });

    const queue = new Queue(testQueueName, { connection: qConn });
    const queueEvents = new QueueEvents(testQueueName, { connection: eConn });
    await queueEvents.waitUntilReady();

    let receivedData = null;
    const worker = new Worker(
      testQueueName,
      async (job) => {
        receivedData = job.data;
        return { processed: true, orderId: job.data.orderId };
      },
      { connection: wConn }
    );
    await worker.waitUntilReady();

    try {
      const job = await queue.add('dispatch-check', { orderId: 'verify-123' });
      const result = await job.waitUntilFinished(queueEvents, 10000);

      expect(receivedData).toEqual({ orderId: 'verify-123' });
      expect(result).toEqual({ processed: true, orderId: 'verify-123' });

      const completedJob = await queue.getJob(job.id);
      expect(await completedJob.getState()).toBe('completed');
    } finally {
      await worker.close();
      await queueEvents.close();
      await queue.obliterate({ force: true }).catch(() => {});
      await queue.close();
      await qConn.quit();
      await wConn.quit();
      await eConn.quit();
    }
  });

  itRedis('6-7. handles job failure, retries with backoff, and records final state', async () => {
    const testQueueName = `tomato-dispatch-retry-${Date.now()}`;
    const qConn = new IORedis(config.redis.url, { maxRetriesPerRequest: null });
    const wConn = new IORedis(config.redis.url, { maxRetriesPerRequest: null });
    const eConn = new IORedis(config.redis.url, { maxRetriesPerRequest: null });

    const queue = new Queue(testQueueName, { connection: qConn });
    const queueEvents = new QueueEvents(testQueueName, { connection: eConn });
    await queueEvents.waitUntilReady();

    let attempts = 0;
    const worker = new Worker(
      testQueueName,
      async (job) => {
        attempts += 1;
        if (job.name === 'transient-fail' && attempts < 2) {
          throw new Error('Simulated transient error');
        }
        if (job.name === 'permanent-fail') {
          throw new Error('Simulated permanent error');
        }
        return { ok: true, attempts };
      },
      { connection: wConn }
    );
    await worker.waitUntilReady();

    try {
      // Transient failure -> succeeds on retry
      const retryJob = await queue.add(
        'transient-fail',
        {},
        { attempts: 3, backoff: { type: 'fixed', delay: 100 } }
      );
      const retryResult = await retryJob.waitUntilFinished(queueEvents, 10000);
      expect(retryResult.ok).toBe(true);
      expect(attempts).toBe(2);

      // Permanent failure -> ends in failed state
      const failJob = await queue.add(
        'permanent-fail',
        {},
        { attempts: 2, backoff: { type: 'fixed', delay: 50 } }
      );
      await expect(failJob.waitUntilFinished(queueEvents, 10000)).rejects.toThrow(
        /Simulated permanent error/
      );
      const stored = await queue.getJob(failJob.id);
      expect(await stored.getState()).toBe('failed');
    } finally {
      await worker.close();
      await queueEvents.close();
      await queue.obliterate({ force: true }).catch(() => {});
      await queue.close();
      await qConn.quit();
      await wConn.quit();
      await eConn.quit();
    }
  });

  itRedis('8. stores GPS location cache key with configured TTL (<= 60s)', async () => {
    const key = `rider:loc:test-${Date.now()}`;
    const ttlSeconds = config.dispatch.riderOfflineThresholdSeconds;
    try {
      await redis.set(
        key,
        JSON.stringify({ latitude: 12.9716, longitude: 77.6412 }),
        'EX',
        ttlSeconds
      );
      const ttl = await redis.ttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(ttlSeconds);

      const cached = JSON.parse(await redis.get(key));
      expect(cached.latitude).toBeCloseTo(12.9716, 4);
    } finally {
      await redis.del(key);
    }
  });
});
