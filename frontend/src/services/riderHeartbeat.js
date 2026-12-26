export const HEARTBEAT_INTERVAL_MS = 25000;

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
 * Start a non-overlapping automatic rider GPS heartbeat timer.
 * Returns an idempotent stop() cleanup function.
 */
export function startRiderHeartbeat({
  intervalMs = HEARTBEAT_INTERVAL_MS,
  isEnabled,
  getCoords,
  sendPing,
  onError,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
}) {
  let stopped = false;
  let inFlight = false;

  const tick = async () => {
    if (stopped || inFlight) return;
    if (!isEnabled || !isEnabled()) return;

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

  return () => {
    if (stopped) return;
    stopped = true;
    clearIntervalFn(timerId);
  };
}
