/**
 * Real Redis + BullMQ Infrastructure Integration Test Suite
 * Strictly non-destructive: uses isolated test keys/queue and cleans up ONLY its own test artifacts.
 */
const { execFileSync } = require('child_process');
const { Queue, Worker, QueueEvents } = require('bullmq');
const IORedis = require('ioredis');
const config = require('../src/config/env');
const { QUEUE_NAME } = require('../src/queues/dispatch.queue');

function probeRedisSync(redisUrl) {
  if (!config.redis.enabled) return false;
  try {
    const parsed = new URL(redisUrl);
    if (!['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)) {
      return false;
    }
    const host = parsed.hostname;
    const port = Number(parsed.port || 6379);
    const script =
      "const net=require('net');" +
      `const s=net.connect({host:${JSON.stringify(host)},port:${port}});` +
      "const done=(ok)=>{s.destroy();process.exit(ok?0:1);};" +
      "s.setTimeout(500,()=>done(false));" +
      "s.on('connect',()=>done(true));" +
      "s.on('error',()=>done(false));";
    execFileSync(process.execPath, ['-e', script], { stdio: 'ignore', timeout: 1500 });
    return true;
  } catch {
    return false;
  }
}

const redisReachable = probeRedisSync(config.redis.url);
let redis = null;

beforeAll(async () => {
  if (!redisReachable) {
    console.warn('Local Redis unavailable — skipping Redis & BullMQ suite via test.skip.');
    return;
  }
  redis = new IORedis(config.redis.url, {
    maxRetriesPerRequest: 1,
    lazyConnect: true,
    retryStrategy: () => null,
  });
  redis.on('error', () => {});
  await redis.connect();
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

// Genuinely mark tests as skipped in Jest when local Redis is unavailable (no early-return passes).
const itRedis = redisReachable ? test : test.skip;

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
