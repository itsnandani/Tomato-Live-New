export const OFFER_POLL_INTERVAL_MS = 5000;

/**
 * Deduplicate identical non-empty error messages and join distinct ones with " · ".
 * Returns '' when no errors remain so stale load banners can be cleared cleanly.
 */
export function formatLoadErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return '';
  const unique = [...new Set(errors.map((m) => (typeof m === 'string' ? m.trim() : '')).filter(Boolean))];
  return unique.join(' · ');
}

/**
 * Normalize either a Socket.IO `dispatch:offer` camelCase payload or a REST
 * `GET /api/dispatch/offers/pending` snake_case row into a canonical UI offer object.
 * Returns null if no valid offer id is present.
 */
export function normalizeOfferPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const id = payload.id || payload.offerId;
  if (!id || typeof id !== 'string') return null;

  return {
    id,
    order_id: payload.order_id ?? payload.orderId ?? null,
    order_number: payload.order_number ?? payload.orderNumber ?? '',
    restaurant_name: payload.restaurant_name ?? payload.restaurantName ?? '',
    delivery_address: payload.delivery_address ?? payload.deliveryAddress ?? '',
    distance_km: Number(payload.distance_km ?? payload.distanceKm ?? 0),
    total_cents: Number(payload.total_cents ?? payload.totalCents ?? 0),
    attempt_number: payload.attempt_number ?? payload.attemptNumber ?? 1,
    expires_at: payload.expires_at ?? payload.expiresAt ?? null,
    status: payload.status || 'PENDING',
  };
}

/**
 * Immediately insert or update an incoming offer, strictly deduplicating by offer ID.
 */
export function mergeIncomingOffer(existingOffers, incomingPayload) {
  const normalized = normalizeOfferPayload(incomingPayload);
  const current = Array.isArray(existingOffers) ? existingOffers : [];
  if (!normalized) return current;

  const idx = current.findIndex((o) => o && o.id === normalized.id);
  if (idx === -1) {
    return [normalized, ...current];
  }

  const next = [...current];
  next[idx] = {
    ...current[idx],
    ...normalized,
    order_number: normalized.order_number || current[idx].order_number,
    restaurant_name: normalized.restaurant_name || current[idx].restaurant_name,
    delivery_address: normalized.delivery_address || current[idx].delivery_address,
    expires_at: normalized.expires_at || current[idx].expires_at,
  };
  return next;
}

/**
 * Remove a specific offer (e.g., on expiry, acceptance, or rejection) from UI state.
 */
export function removeOfferById(existingOffers, offerId) {
  const current = Array.isArray(existingOffers) ? existingOffers : [];
  if (!offerId) return current;
  return current.filter((o) => o && o.id !== offerId);
}

/**
 * Start a non-overlapping dedicated pending-offers poller (default every 5 seconds).
 * Polls ONLY when rider is available and browser tab is visible.
 * Never clears existing offers when an API request fails.
 * Returns an idempotent stop() cleanup function.
 */
export function startPendingOffersPoller({
  intervalMs = OFFER_POLL_INTERVAL_MS,
  isEnabled,
  isVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible',
  fetchOffers,
  onOffers,
  onError,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  documentObj = typeof document !== 'undefined' ? document : null,
}) {
  let stopped = false;
  let inFlight = false;

  const poll = async () => {
    if (stopped || inFlight) return;
    if (!isEnabled || !isEnabled()) return;
    if (!isVisible || !isVisible()) return;

    inFlight = true;
    try {
      const nextOffers = await fetchOffers();
      if (!stopped && Array.isArray(nextOffers) && onOffers) {
        onOffers(nextOffers);
      }
    } catch (err) {
      // Never clear existing offers on failure — surface error safely.
      if (!stopped && onError) {
        onError(err);
      }
    } finally {
      inFlight = false;
    }
  };

  const timerId = setIntervalFn(poll, intervalMs);

  const handleVisibilityChange = () => {
    if (stopped) return;
    if (isVisible && isVisible()) {
      poll();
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
