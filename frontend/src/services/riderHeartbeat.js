export const HEARTBEAT_INTERVAL_MS = 25000;
export const ACTIVE_DELIVERY_HEARTBEAT_MS = 5000;
export const SOCKET_ACK_TIMEOUT_MS = 4000;

export const ACTIVE_DELIVERY_STATUSES = Object.freeze([
  'ASSIGNED',
  'PICKED_UP',
  'OUT_FOR_DELIVERY',
]);

/**
 * Validate real numeric GPS coordinates without inventing defaults.
 */
export function hasValidCoordinates(latitude, longitude) {
  if (
    latitude === null ||
    latitude === undefined ||
    longitude === null ||
    longitude === undefined ||
    String(latitude).trim() === '' ||
    String(longitude).trim() === ''
  ) {
    return false;
  }
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  return lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

/**
 * Determine whether the rider currently has an active in-progress delivery.
 */
export function hasActiveDelivery(orders) {
  if (!Array.isArray(orders)) return false;
  return orders.some((o) => o && ACTIVE_DELIVERY_STATUSES.includes(o.status));
}

/**
 * Adaptive cadence: 5s during active delivery, 25s while idle and available.
 */
export function getHeartbeatIntervalMs({ hasActiveDelivery: isDelivering = false } = {}) {
  return isDelivering ? ACTIVE_DELIVERY_HEARTBEAT_MS : HEARTBEAT_INTERVAL_MS;
}

/**
 * Distinct user-facing messages for browser GeolocationPositionError codes.
 */
export function getGeolocationErrorMessage(err) {
  const code = err?.code;
  if (code === 1) {
    return 'Location permission denied — allow location access or enter coordinates manually.';
  }
  if (code === 2) {
    return 'Location unavailable — check device GPS or signal, or enter coordinates manually.';
  }
  if (code === 3) {
    return 'Location request timed out — try again or enter coordinates manually.';
  }
  return 'Unable to read GPS location — enter coordinates manually and send a ping.';
}

/**
 * Human-readable age label for a rider's last successful GPS ping.
 */
export function formatLastPingAge(lastLocationAt, nowMs = Date.now()) {
  if (!lastLocationAt) return 'Never';
  const lastMs = new Date(lastLocationAt).getTime();
  if (!Number.isFinite(lastMs)) return 'Unknown';
  const ageSec = Math.max(0, Math.floor((nowMs - lastMs) / 1000));
  if (ageSec < 5) return 'Just now';
  if (ageSec < 60) return `${ageSec}s ago`;
  const mins = Math.floor(ageSec / 60);
  const secs = ageSec % 60;
  return secs > 0 ? `${mins}m ${secs}s ago` : `${mins}m ago`;
}

/**
 * Emit authenticated Socket.IO `rider:location_update` and await ack with timeout.
 */
export function emitLocationWithAck(socket, coords, timeoutMs = SOCKET_ACK_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (!socket || !socket.connected || typeof socket.emit !== 'function') {
      reject(new Error('Socket.IO disconnected'));
      return;
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('Socket.IO location ack timed out'));
    }, timeoutMs);

    socket.emit(
      'rider:location_update',
      {
        latitude: Number(coords.latitude),
        longitude: Number(coords.longitude),
      },
      (ack) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ack && ack.ok) {
          resolve({ lastLocationAt: ack.lastLocationAt || new Date().toISOString() });
        } else {
          reject(new Error(ack?.error || 'Socket.IO location update rejected'));
        }
      }
    );
  });
}

/**
 * Socket.IO-first GPS update with seamless HTTP POST /api/riders/location fallback
 * when Socket.IO is disconnected, rejects, or times out.
 */
export async function sendAdaptiveRiderLocation({
  latitude,
  longitude,
  socket,
  fallbackHttp,
  ackTimeoutMs = SOCKET_ACK_TIMEOUT_MS,
}) {
  if (socket && socket.connected) {
    try {
      const ack = await emitLocationWithAck(socket, { latitude, longitude }, ackTimeoutMs);
      return {
        transport: 'socket',
        lastLocationAt: ack.lastLocationAt,
      };
    } catch {
      // Fall through cleanly to authenticated HTTP fallback
    }
  }

  const httpResult = await fallbackHttp(Number(latitude), Number(longitude));
  return {
    transport: 'http',
    lastLocationAt: httpResult?.lastLocationAt || new Date().toISOString(),
    rider: httpResult?.rider || null,
  };
}

/**
 * Start a non-overlapping automatic rider GPS heartbeat timer.
 * Pauses when disabled or when browser tab is hidden; resumes immediately on visible.
 * Returns an idempotent stop() cleanup function.
 */
export function startRiderHeartbeat({
  intervalMs = HEARTBEAT_INTERVAL_MS,
  isEnabled,
  isVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible',
  getCoords,
  sendPing,
  onError,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  documentObj = typeof document !== 'undefined' ? document : null,
}) {
  let stopped = false;
  let inFlight = false;

  const tick = async () => {
    if (stopped || inFlight) return;
    if (!isEnabled || !isEnabled()) return;
    if (!isVisible || !isVisible()) return;

    const coords = getCoords ? getCoords() : null;
    if (!coords || !hasValidCoordinates(coords.latitude, coords.longitude)) return;

    inFlight = true;
    try {
      await sendPing(Number(coords.latitude), Number(coords.longitude));
    } catch (err) {
      if (!stopped && onError) {
        onError(err);
      }
    } finally {
      inFlight = false;
    }
  };

  const timerId = setIntervalFn(tick, intervalMs);

  const handleVisibilityChange = () => {
    if (stopped) return;
    if (isVisible && isVisible()) {
      tick();
    }
  };

  if (documentObj && typeof documentObj.addEventListener === 'function') {
    documentObj.addEventListener('visibilitychange', handleVisibilityChange);
  }

  return () => {
    if (stopped) return;
    stopped = true;
    clearIntervalFn(timerId);
    if (documentObj && typeof documentObj.removeEventListener === 'function') {
      documentObj.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  };
}
