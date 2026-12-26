/**
 * Live order tracking coordinator: Socket.IO primary with authenticated
 * fetch-based SSE fallback against GET /api/orders/:id/track.
 *
 * Uses fetch() + ReadableStream rather than window.EventSource because the
 * backend strictly requires the `Authorization: Bearer <token>` header (no
 * token-in-query-string leakage and zero backend API changes required).
 */

export const TRACKING_EVENTS = Object.freeze([
  'snapshot',
  'order:status_updated',
  'dispatch:assigned',
  'order:rider_location',
  'order:eta_updated',
  'payment:updated',
  'order:queued',
]);

export const SSE_RETRY_BASE_MS = 1000;
export const SSE_RETRY_MAX_MS = 15000;
export const DEDUP_WINDOW_MS = 4000;

const FATAL_SSE_STATUSES = new Set([401, 403, 404]);

/**
 * Parse complete SSE event frames from an accumulated text buffer.
 * Handles CRLF/LF newlines, comment heartbeats (`: ...`), and multi-line `data:` fields.
 * Returns `{ events, remainder }` where `remainder` is the incomplete trailing chunk.
 */
export function parseSseChunk(buffer) {
  const normalized = String(buffer || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split('\n\n');
  const remainder = blocks.pop() ?? '';
  const events = [];

  for (const block of blocks) {
    if (!block) continue;
    let eventName = 'message';
    const dataLines = [];

    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const colonIdx = line.indexOf(':');
      if (colonIdx <= 0) continue;
      const field = line.slice(0, colonIdx);
      let value = line.slice(colonIdx + 1);
      if (value.startsWith(' ')) value = value.slice(1);

      if (field === 'event') {
        eventName = value;
      } else if (field === 'data') {
        dataLines.push(value);
      }
    }

    if (dataLines.length === 0) continue;
    const rawData = dataLines.join('\n');
    let payload = rawData;
    try {
      payload = JSON.parse(rawData);
    } catch {
      // Preserve raw string payload if non-JSON
    }
    events.push({ event: eventName, data: payload });
  }

  return { events, remainder };
}

/**
 * Compute a deterministic deduplication key for a tracking event payload
 * so overlapping events delivered during a Socket.IO <-> SSE handoff are ignored.
 */
export function buildTrackingEventKey(eventName, payload) {
  if (!payload || typeof payload !== 'object') {
    return `${eventName}:${String(payload)}`;
  }

  const orderId = payload.orderId || '';
  switch (eventName) {
    case 'order:rider_location':
      return [
        eventName,
        orderId,
        Number(payload.latitude).toFixed(6),
        Number(payload.longitude).toFixed(6),
        payload.recordedAt || '',
      ].join(':');
    case 'order:eta_updated':
      return [
        eventName,
        orderId,
        payload.eta?.etaMinutes ?? '',
        payload.eta?.phase ?? '',
        payload.eta?.distanceToDestinationKm ?? '',
      ].join(':');
    case 'order:status_updated':
      return [eventName, orderId, payload.status || '', payload.note || ''].join(':');
    case 'dispatch:assigned':
      return [eventName, orderId, payload.riderId || '', payload.status || ''].join(':');
    case 'payment:updated':
      return [
        eventName,
        orderId,
        payload.paymentStatus || '',
        payload.status || '',
      ].join(':');
    case 'snapshot':
      return [
        eventName,
        orderId,
        payload.status || '',
        payload.paymentStatus || '',
        payload.updatedAt || '',
      ].join(':');
    default:
      return `${eventName}:${JSON.stringify(payload)}`;
  }
}

/**
 * Time-windowed event deduplicator to suppress duplicate frames across transport switches
 * without permanently blocking legitimate repeated states (e.g., rider returning to coords).
 */
export function createEventDeduper({ windowMs = DEDUP_WINDOW_MS, nowFn = Date.now } = {}) {
  const seen = new Map();

  return {
    isDuplicate(eventName, payload) {
      const now = nowFn();
      const key = buildTrackingEventKey(eventName, payload);
      const prevTs = seen.get(key);

      if (prevTs !== undefined && now - prevTs <= windowMs) {
        return true;
      }

      seen.set(key, now);

      // Bounded opportunistic pruning
      if (seen.size > 100) {
        for (const [k, ts] of seen) {
          if (now - ts > windowMs) seen.delete(k);
        }
      }
      return false;
    },
    clear() {
      seen.clear();
    },
  };
}

/**
 * Start an authenticated SSE stream using fetch() + ReadableStream with
 * exponential backoff reconnection and idempotent AbortController cleanup.
 */
export function startSseOrderStream({
  url,
  token,
  fetchFn = typeof fetch === 'function' ? fetch : null,
  onEvent,
  onOpen,
  onError,
  onFatalError,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  retryBaseMs = SSE_RETRY_BASE_MS,
  retryMaxMs = SSE_RETRY_MAX_MS,
}) {
  let stopped = false;
  let attempt = 0;
  let retryTimer = null;
  let controller = null;

  const scheduleReconnect = () => {
    if (stopped) return;
    const delay = Math.min(retryMaxMs, retryBaseMs * Math.pow(2, attempt));
    attempt += 1;
    retryTimer = setTimeoutFn(() => {
      retryTimer = null;
      connect();
    }, delay);
  };

  const connect = async () => {
    if (stopped || !fetchFn || !url) return;
    if (!token) {
      if (onError) onError(new Error('Missing authentication token for SSE stream'));
      return;
    }

    controller = new AbortController();
    let reader = null;
    try {
      const response = await fetchFn(url, {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
      });

      if (stopped) return;

      if (!response.ok) {
        const err = new Error(`SSE stream failed (${response.status})`);
        err.status = response.status;
        if (onError) onError(err);
        if (FATAL_SSE_STATUSES.has(response.status)) {
          stopped = true;
          if (onFatalError) onFatalError(err);
          return;
        }
        scheduleReconnect();
        return;
      }

      if (!response.body || typeof response.body.getReader !== 'function') {
        throw new Error('SSE response body stream unavailable');
      }

      attempt = 0;
      if (onOpen) onOpen();

      reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (!stopped) {
        const { done, value } = await reader.read();
        if (done || stopped) break;
        buffer += decoder.decode(value, { stream: true });
        const { events, remainder } = parseSseChunk(buffer);
        buffer = remainder;
        for (const evt of events) {
          if (stopped) break;
          if (onEvent) onEvent(evt.event, evt.data);
        }
      }

      // Server closed stream cleanly -> reconnect unless stopped
      if (!stopped) {
        scheduleReconnect();
      }
    } catch (err) {
      if (stopped || err?.name === 'AbortError') return;
      if (onError) onError(err);
      scheduleReconnect();
    } finally {
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors on closed/aborted stream
        }
      }
    }
  };

  connect();

  return () => {
    if (stopped) return;
    stopped = true;
    if (retryTimer !== null) {
      clearTimeoutFn(retryTimer);
      retryTimer = null;
    }
    if (controller) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors
      }
      controller = null;
    }
  };
}

/**
 * Coordinate live order tracking with Socket.IO as primary transport and
 * automatic authenticated SSE fallback whenever Socket.IO is missing,
 * disconnected, or fails to connect.
 *
 * Guarantees:
 * - Only one transport is active at a time (SSE aborts when Socket.IO connects).
 * - Deduplicates events across Socket.IO <-> SSE handoffs.
 * - Cleans up all listeners, timers, and streams idempotently on stop().
 */
export function createOrderTrackingController({
  orderId,
  socket,
  getUrl,
  getToken,
  onEvent,
  onTransportChange,
  onError,
  startSseFn = startSseOrderStream,
  dedupWindowMs = DEDUP_WINDOW_MS,
  nowFn = Date.now,
}) {
  let stopped = false;
  let stopSse = null;
  let activeTransport = 'idle';
  const deduper = createEventDeduper({ windowMs: dedupWindowMs, nowFn });

  const setTransport = (next) => {
    if (activeTransport === next) return;
    activeTransport = next;
    if (onTransportChange) onTransportChange(next);
  };

  const dispatchEvent = (eventName, payload) => {
    if (stopped) return;
    if (
      !payload ||
      typeof payload !== 'object' ||
      Array.isArray(payload) ||
      typeof payload.orderId !== 'string' ||
      payload.orderId !== orderId
    ) {
      return;
    }
    if (deduper.isDuplicate(eventName, payload)) return;
    if (onEvent) onEvent(eventName, payload);
  };

  const closeSse = () => {
    if (stopSse) {
      stopSse();
      stopSse = null;
    }
  };

  const ensureSseFallback = () => {
    if (stopped || stopSse) return;
    const url = typeof getUrl === 'function' ? getUrl() : getUrl;
    const token = typeof getToken === 'function' ? getToken() : null;
    if (!url || !token) return;

    setTransport('sse-connecting');
    stopSse = startSseFn({
      url,
      token,
      onOpen: () => {
        if (!stopped) setTransport('sse');
      },
      onEvent: (eventName, payload) => {
        dispatchEvent(eventName, payload);
      },
      onError: (err) => {
        if (!stopped && onError) onError(err);
      },
      onFatalError: () => {
        if (!stopped) setTransport('sse-error');
      },
    });
  };

  const socketHandlers = {};
  const SOCKET_FORWARD_EVENTS = [
    'order:status_updated',
    'dispatch:assigned',
    'order:rider_location',
    'order:eta_updated',
    'payment:updated',
  ];

  const onSocketConnect = () => {
    if (stopped) return;
    const wasFallback = Boolean(stopSse);
    closeSse();
    setTransport('socket');
    if (socket && typeof socket.emit === 'function') {
      socket.emit('order:join', { orderId });
    }
    // Notify caller on recovery from SSE so any gap state can reconcile cleanly
    if (wasFallback && onEvent) {
      onEvent('transport:recovered', { orderId, transport: 'socket' });
    }
  };

  const onSocketDisconnect = () => {
    if (stopped) return;
    ensureSseFallback();
  };

  const onSocketConnectError = () => {
    if (stopped) return;
    ensureSseFallback();
  };

  if (socket && typeof socket.on === 'function') {
    for (const evt of SOCKET_FORWARD_EVENTS) {
      const handler = (payload) => dispatchEvent(evt, payload);
      socketHandlers[evt] = handler;
      socket.on(evt, handler);
    }
    socket.on('connect', onSocketConnect);
    socket.on('disconnect', onSocketDisconnect);
    socket.on('connect_error', onSocketConnectError);

    if (socket.connected) {
      onSocketConnect();
    } else {
      ensureSseFallback();
    }
  } else {
    ensureSseFallback();
  }

  return () => {
    if (stopped) return;
    stopped = true;
    closeSse();
    deduper.clear();
    if (socket) {
      if (typeof socket.emit === 'function') {
        socket.emit('order:leave', { orderId });
      }
      if (typeof socket.off === 'function') {
        socket.off('connect', onSocketConnect);
        socket.off('disconnect', onSocketDisconnect);
        socket.off('connect_error', onSocketConnectError);
        for (const [evt, handler] of Object.entries(socketHandlers)) {
          socket.off(evt, handler);
        }
      }
    }
  };
}
