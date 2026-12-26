/**
 * In-process Server-Sent Events (SSE) hub for GET /api/orders/:id/track.
 * Shares the exact same event emissions as Socket.IO via socketManager.emitToOrder
 * so status, rider location, ETA, dispatch, and payment updates stay in sync.
 */
const subscribersByOrder = new Map();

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

function publishOrderEvent(orderId, event, payload) {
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
  formatSseEvent,
  addSubscriber,
  publishOrderEvent,
  getSubscriberCount,
  closeAllStreams,
};
