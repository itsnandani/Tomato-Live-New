/**
 * Multi-instance Server-Sent Events (SSE) hub for GET /api/orders/:id/track.
 * Shares the exact same event emissions as Socket.IO via socketManager.emitToOrder.
 *
 * When Redis is available, events are also fanned out across backend replicas via
 * Redis Pub/Sub channel `tomato:order_events` (skipping self-echoes by `instanceId`).
 * Gracefully degrades to local in-process delivery when Redis is disabled or down.
 */
const crypto = require('crypto');
const { createPubSubClients } = require('../config/redis');
const logger = require('../utils/logger');

const SSE_CHANNEL = 'tomato:order_events';
const instanceId = crypto.randomUUID();

const subscribersByOrder = new Map();
let pubSub = null;
let pubSubInitPromise = null;

function formatSseEvent(event, payload) {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function addSubscriber(orderId, res) {
  if (!subscribersByOrder.has(orderId)) {
    subscribersByOrder.set(orderId, new Set());
  }
  const set = subscribersByOrder.get(orderId);
  set.add(res);

  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    set.delete(res);
    if (set.size === 0) {
      subscribersByOrder.delete(orderId);
    }
  };
}

function deliverLocal(orderId, event, payload) {
  const set = subscribersByOrder.get(orderId);
  if (!set || set.size === 0) return 0;

  const frame = formatSseEvent(event, payload);
  let sent = 0;

  for (const res of [...set]) {
    if (res.writableEnded || res.destroyed) {
      set.delete(res);
      continue;
    }
    try {
      res.write(frame);
      sent += 1;
    } catch {
      set.delete(res);
    }
  }

  if (set.size === 0) {
    subscribersByOrder.delete(orderId);
  }
  return sent;
}

function publishOrderEvent(orderId, event, payload, { broadcast = true } = {}) {
  const sentLocal = deliverLocal(orderId, event, payload);

  if (broadcast && pubSub?.pub) {
    const message = JSON.stringify({
      instanceId,
      orderId,
      event,
      payload,
    });
    pubSub.pub.publish(SSE_CHANNEL, message).catch((err) => {
      logger.warn('SSE Redis publish failed (local delivery still succeeded)', {
        error: err.message,
      });
    });
  }

  return sentLocal;
}

async function initRedisPubSub({ clientsFactory = createPubSubClients, customInstanceId } = {}) {
  if (pubSub) return true;
  if (pubSubInitPromise) return pubSubInitPromise;

  const localInstanceId = customInstanceId || instanceId;
  pubSubInitPromise = (async () => {
    const clients = await clientsFactory('sse-order-stream');
    if (!clients) return false;

    const { pub, sub } = clients;
    sub.on('message', (channel, raw) => {
      if (channel !== SSE_CHANNEL) return;
      try {
        const msg = JSON.parse(raw);
        if (!msg || !msg.orderId || !msg.event) return;
        // Skip self-echo — origin instance already delivered locally
        if (msg.instanceId === localInstanceId) return;
        deliverLocal(msg.orderId, msg.event, msg.payload);
      } catch (err) {
        logger.warn('Malformed SSE pub/sub message ignored', { error: err.message });
      }
    });

    await sub.subscribe(SSE_CHANNEL);
    pubSub = { pub, sub, channel: SSE_CHANNEL };
    logger.info('SSE Redis Pub/Sub initialized', { channel: SSE_CHANNEL });
    return true;
  })()
    .catch((err) => {
      logger.warn('SSE Redis Pub/Sub unavailable; using local delivery', { error: err.message });
      return false;
    })
    .finally(() => {
      pubSubInitPromise = null;
    });

  return pubSubInitPromise;
}

async function closeRedisPubSub() {
  if (!pubSub) return;
  const { pub, sub } = pubSub;
  pubSub = null;
  try { await sub.unsubscribe(SSE_CHANNEL); } catch {}
  try { await sub.quit(); } catch { sub.disconnect(); }
  try { await pub.quit(); } catch { pub.disconnect(); }
}

function isPubSubActive() {
  return Boolean(pubSub);
}

function getSubscriberCount(orderId) {
  return subscribersByOrder.get(orderId)?.size || 0;
}

function closeAllStreams() {
  for (const set of subscribersByOrder.values()) {
    for (const res of set) {
      try {
        if (!res.writableEnded) res.end();
      } catch {
        // Ignore stream close errors during shutdown
      }
    }
  }
  subscribersByOrder.clear();
}

module.exports = {
  SSE_CHANNEL,
  formatSseEvent,
  addSubscriber,
  deliverLocal,
  publishOrderEvent,
  initRedisPubSub,
  closeRedisPubSub,
  isPubSubActive,
  getSubscriberCount,
  closeAllStreams,
};
