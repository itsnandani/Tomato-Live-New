import React, { useEffect, useState, useCallback, useRef } from 'react';
import { apiFetch, formatINR } from '../services/api';
import {
  hasValidCoordinates,
  hasActiveDelivery,
  getHeartbeatIntervalMs,
  getGeolocationErrorMessage,
  formatLastPingAge,
  sendAdaptiveRiderLocation,
  startRiderHeartbeat,
} from '../services/riderHeartbeat';
import {
  OFFER_POLL_INTERVAL_MS,
  formatLoadErrors,
  mergeIncomingOffer,
  removeOfferById,
  startPendingOffersPoller,
} from '../services/riderOffers';

const RIDER_NEXT = {
  ASSIGNED: { status: 'PICKED_UP', label: 'Mark Picked Up' },
  PICKED_UP: { status: 'OUT_FOR_DELIVERY', label: 'Start Delivery' },
  OUT_FOR_DELIVERY: { status: 'DELIVERED', label: 'Mark Delivered' },
};

export default function RiderDashboard({ socket }) {
  const [profile, setProfile] = useState(null);
  const [offers, setOffers] = useState([]);
  const [orders, setOrders] = useState([]);
  const [lat, setLat] = useState('');
  const [lng, setLng] = useState('');
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [heartbeatError, setHeartbeatError] = useState('');
  const [offersError, setOffersError] = useState('');
  const [msg, setMsg] = useState('');
  const [nowTick, setNowTick] = useState(Date.now());
  const pingInFlightRef = useRef(false);
  const offersInFlightRef = useRef(false);
  const offersMutationVersionRef = useRef(0);
  const [heartbeatTransport, setHeartbeatTransport] = useState(null);
  const coordsInitializedRef = useRef(false);
  const socketRef = useRef(socket);
  const latestCoordsRef = useRef({ latitude: null, longitude: null });
  const latestAvailableRef = useRef(false);

  useEffect(() => {
    socketRef.current = socket;
  }, [socket]);

  const fetchPendingOffers = useCallback(async () => {
    if (offersInFlightRef.current) return null;
    offersInFlightRef.current = true;
    const startVersion = offersMutationVersionRef.current;
    try {
      const oRes = await apiFetch('/api/dispatch/offers/pending');
      setOffersError('');
      // Ignore stale responses that began before a newer Socket.IO offer push or accept/reject.
      if (startVersion !== offersMutationVersionRef.current) return null;
      return Array.isArray(oRes.data) ? oRes.data : [];
    } finally {
      offersInFlightRef.current = false;
    }
  }, []);

  const refreshPendingOffers = useCallback(async () => {
    try {
      const nextOffers = await fetchPendingOffers();
      if (Array.isArray(nextOffers)) {
        setOffers(nextOffers);
      }
    } catch (err) {
      // Preserve valid existing offers on transient API failure
      setOffersError(`Unable to refresh offers: ${err?.message || 'Request failed.'}`);
    }
  }, [fetchPendingOffers]);

  const loadAll = useCallback(async ({ syncInputs = false } = {}) => {
    const loadAllStartVersion = offersMutationVersionRef.current;
    const [profileResult, offersResult, ordersResult] = await Promise.allSettled([
      apiFetch('/api/riders/me'),
      apiFetch('/api/dispatch/offers/pending'),
      apiFetch('/api/orders'),
    ]);

    const errors = [];

    if (profileResult.status === 'fulfilled') {
      const pData = profileResult.value.data;
      setProfile(pData);
      if (hasValidCoordinates(pData.current_latitude, pData.current_longitude)) {
        const nextLat = String(pData.current_latitude);
        const nextLng = String(pData.current_longitude);
        // Never overwrite manual coordinate inputs during background auto-heartbeat refreshes.
        if (syncInputs || !coordsInitializedRef.current) {
          setLat(nextLat);
          setLng(nextLng);
          coordsInitializedRef.current = true;
        }
        latestCoordsRef.current = {
          latitude: Number(pData.current_latitude),
          longitude: Number(pData.current_longitude),
        };
      } else {
        latestCoordsRef.current = { latitude: null, longitude: null };
      }
      latestAvailableRef.current = Boolean(pData.is_available);
    } else {
      errors.push(profileResult.reason?.message || 'Unable to load rider profile.');
    }

    if (offersResult.status === 'fulfilled') {
      if (loadAllStartVersion === offersMutationVersionRef.current) {
        setOffers(Array.isArray(offersResult.value.data) ? offersResult.value.data : []);
      }
      setOffersError('');
    } else {
      // Keep valid existing offers visible if offers fetch fails
      setOffersError(
        `Unable to refresh offers: ${offersResult.reason?.message || 'Request failed.'}`
      );
    }

    if (ordersResult.status === 'fulfilled') {
      setOrders(Array.isArray(ordersResult.value.data) ? ordersResult.value.data : []);
    } else {
      errors.push(ordersResult.reason?.message || 'Unable to load assigned deliveries.');
    }

    setLoadError(formatLoadErrors(errors));
  }, []);

  useEffect(() => {
    loadAll({ syncInputs: true });
  }, [loadAll]);

  // Countdown timer tick for 30s offers and last GPS ping age
  useEffect(() => {
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!socket) return undefined;
    const refresh = () => loadAll({ syncInputs: false });
    const handleOfferPush = (payload) => {
      // Immediately render incoming offer from Socket.IO payload (deduped by offer ID)
      // without waiting for all 3 dashboard requests, then reconcile in the background.
      offersMutationVersionRef.current += 1;
      setOffers((prev) => mergeIncomingOffer(prev, payload));
      setOffersError('');
      refreshPendingOffers();
    };
    const handleOfferExpired = (payload) => {
      offersMutationVersionRef.current += 1;
      setOffers((prev) => removeOfferById(prev, payload?.offerId));
      refreshPendingOffers();
      loadAll({ syncInputs: false });
    };
    socket.on('connect', refresh);
    socket.on('dispatch:offer', handleOfferPush);
    socket.on('dispatch:expired', handleOfferExpired);
    socket.on('rider:offline', refresh);
    return () => {
      socket.off('connect', refresh);
      socket.off('dispatch:offer', handleOfferPush);
      socket.off('dispatch:expired', handleOfferExpired);
      socket.off('rider:offline', refresh);
    };
  }, [socket, loadAll, refreshPendingOffers]);

  // Dedicated 5-second pending-offer polling fallback while rider is Available and tab is visible.
  const pollingActive = Boolean(profile?.is_available);
  useEffect(() => {
    if (!pollingActive) return undefined;
    return startPendingOffersPoller({
      intervalMs: OFFER_POLL_INTERVAL_MS,
      isEnabled: () => latestAvailableRef.current,
      fetchOffers: fetchPendingOffers,
      onOffers: (nextOffers) => setOffers(nextOffers),
      onError: (err) => {
        setOffersError(`Unable to refresh offers: ${err?.message || 'Request failed.'}`);
      },
    });
  }, [pollingActive, fetchPendingOffers]);

  const sendLocation = useCallback(
    async (nextLat, nextLng, { isAuto = false, rethrow = false } = {}) => {
      if (!hasValidCoordinates(nextLat, nextLng)) {
        if (!isAuto) {
          setError('Enter valid latitude (-90 to 90) and longitude (-180 to 180) first.');
        }
        return;
      }
      if (pingInFlightRef.current) return;

      pingInFlightRef.current = true;
      if (!isAuto) {
        setError('');
        setMsg('');
      }
      try {
        if (isAuto) {
          // Adaptive Socket.IO-first update with HTTP fallback; omits isAvailable so an
          // in-flight heartbeat can never re-enable a paused rider. Avoids calling loadAll().
          const result = await sendAdaptiveRiderLocation({
            latitude: Number(nextLat),
            longitude: Number(nextLng),
            socket: socketRef.current,
            fallbackHttp: async (latNum, lngNum) => {
              const res = await apiFetch('/api/riders/location', {
                method: 'POST',
                body: JSON.stringify({ latitude: latNum, longitude: lngNum }),
              });
              return {
                lastLocationAt: res.data?.rider?.last_location_at,
                rider: res.data?.rider || null,
              };
            },
          });
          latestCoordsRef.current = { latitude: Number(nextLat), longitude: Number(nextLng) };
          setHeartbeatTransport(result.transport);
          setHeartbeatError('');
          setProfile((prev) => {
            if (!prev) return prev;
            const nextAt = result.lastLocationAt || new Date().toISOString();
            return {
              ...prev,
              current_latitude: result.rider?.current_latitude ?? Number(nextLat),
              current_longitude: result.rider?.current_longitude ?? Number(nextLng),
              last_location_at: nextAt,
              is_online: true,
              effective_online: true,
              last_location_age_seconds: 0,
            };
          });
          return;
        }

        const payload = {
          latitude: Number(nextLat),
          longitude: Number(nextLng),
          isAvailable: latestAvailableRef.current,
        };
        await apiFetch('/api/riders/location', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        latestCoordsRef.current = { latitude: Number(nextLat), longitude: Number(nextLng) };
        coordsInitializedRef.current = true;
        setMsg(`GPS updated (${Number(nextLat).toFixed(4)}, ${Number(nextLng).toFixed(4)})`);
        await loadAll({ syncInputs: true });
      } catch (err) {
        if (isAuto) {
          if (rethrow) throw err;
          setHeartbeatError(
            `Auto GPS heartbeat failed: ${err.message || 'Unable to update GPS location.'}`
          );
        } else {
          setError(err.message || 'Unable to update GPS location.');
        }
      } finally {
        pingInFlightRef.current = false;
      }
    },
    [loadAll]
  );

  // Adaptive automatic GPS heartbeat: 5s during active delivery, 25s while idle & available.
  // Pauses when the browser tab is hidden and resumes immediately when visible.
  const hasConfirmedCoords = Boolean(
    profile && hasValidCoordinates(profile.current_latitude, profile.current_longitude)
  );
  const isDelivering = hasActiveDelivery(orders);
  const heartbeatIntervalMs = getHeartbeatIntervalMs({ hasActiveDelivery: isDelivering });
  const heartbeatActive = Boolean(profile?.is_available && hasConfirmedCoords);

  useEffect(() => {
    if (!heartbeatActive) return undefined;
    return startRiderHeartbeat({
      intervalMs: heartbeatIntervalMs,
      isEnabled: () => latestAvailableRef.current,
      getCoords: () => latestCoordsRef.current,
      sendPing: (nextLat, nextLng) =>
        sendLocation(nextLat, nextLng, { isAuto: true, rethrow: true }),
      onError: (err) => {
        setHeartbeatError(
          `Auto GPS heartbeat failed: ${err?.message || 'Unable to update GPS location.'}`
        );
      },
    });
  }, [heartbeatActive, heartbeatIntervalMs, sendLocation]);

  const toggleAvailability = async () => {
    setError('');
    const nextAvailable = !profile.is_available;
    if (!nextAvailable) {
      // Immediately gate auto-heartbeat triggers while PATCH is in-flight
      latestAvailableRef.current = false;
    }
    try {
      await apiFetch('/api/riders/availability', {
        method: 'PATCH',
        body: JSON.stringify({ isAvailable: nextAvailable }),
      });
      await loadAll({ syncInputs: false });
    } catch (err) {
      latestAvailableRef.current = Boolean(profile.is_available);
      setError(err.message);
    }
  };

  const respondOffer = async (offerId, action) => {
    setError('');
    setMsg('');
    try {
      await apiFetch(`/api/dispatch/offers/${offerId}/${action}`, { method: 'POST' });
      offersMutationVersionRef.current += 1;
      setOffers((prev) => removeOfferById(prev, offerId));
      setMsg(action === 'accept' ? 'Offer accepted! Order assigned to you.' : 'Offer rejected.');
      await loadAll({ syncInputs: false });
    } catch (err) {
      setError(err.message);
      await loadAll({ syncInputs: false });
    }
  };

  const advanceOrder = async (orderId, status) => {
    setError('');
    setMsg('');
    try {
      await apiFetch(`/api/orders/${orderId}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      setMsg(`Order moved to ${status}`);
      await loadAll({ syncInputs: false });
    } catch (err) {
      setError(err.message);
    }
  };

  if (!profile) return <div className="card spinner">Loading rider dashboard...</div>;

  const thresholdSeconds = profile.offline_threshold_seconds || 60;
  const pendingOfferCount =
    typeof profile.pending_offer_count === 'number' ? profile.pending_offer_count : offers.length;
  const isStaleWhileAvailable = Boolean(profile.is_available && !profile.effective_online);

  return (
    <div>
      {error && <div className="alert alert-error">{error}</div>}
      {loadError && <div className="alert alert-error">{loadError}</div>}
      {heartbeatError && <div className="alert alert-error">{heartbeatError}</div>}
      {offersError && <div className="alert alert-error">{offersError}</div>}
      {msg && <div className="alert alert-success">{msg}</div>}

      <div className="grid-2" style={{ marginBottom: '1.25rem' }}>
        <div className="card">
          <div className="section-header" style={{ marginBottom: '0.5rem' }}>
            <div>
              <h2 className="section-title">Rider Console</h2>
              <p className="muted small">
                {profile.vehicle_type} · Active capacity {profile.active_order_count}/{profile.max_active_orders} · Pending offers {pendingOfferCount}
              </p>
              <p className="muted small" style={{ marginTop: '0.25rem' }}>
                Last GPS ping: {formatLastPingAge(profile.last_location_at, nowTick)}
                {heartbeatActive
                  ? ` · Auto-heartbeat every ${heartbeatIntervalMs / 1000}s${
                      isDelivering ? ' (active delivery)' : ''
                    }${heartbeatTransport ? ` via ${heartbeatTransport === 'socket' ? 'Socket.IO' : 'HTTP'}` : ''}`
                  : ''}
              </p>
            </div>
            <div className="chip-row">
              <span className={`badge ${profile.effective_online ? 'badge-veg' : 'badge-nonveg'}`}>
                {profile.effective_online ? 'Online' : `Offline (>${thresholdSeconds}s)`}
              </span>
              <span className={`badge ${profile.is_available ? 'badge-status-assigned' : 'badge-status-cancelled'}`}>
                {profile.is_available ? 'Available' : 'Paused'}
              </span>
            </div>
          </div>
          {isStaleWhileAvailable && (
            <p className="small" style={{ color: 'var(--danger, #b91c1c)', marginBottom: '0.6rem' }}>
              {hasConfirmedCoords
                ? `GPS heartbeat is stale (>${thresholdSeconds}s). Send a GPS ping or wait for auto-heartbeat to receive offers.`
                : 'No GPS coordinates recorded yet. Enter coordinates or click Use My GPS to go online.'}
            </p>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={toggleAvailability}>
            {profile.is_available ? 'Pause Availability' : 'Go Available'}
          </button>
        </div>

        <div className="card">
          <h3 style={{ marginBottom: '0.5rem' }}>Live GPS Heartbeat</h3>
          <div className="form-row">
            <input
              className="input"
              type="number"
              step="any"
              value={lat}
              onChange={(e) => setLat(e.target.value)}
              placeholder="Latitude (e.g. 22.4580)"
            />
            <input
              className="input"
              type="number"
              step="any"
              value={lng}
              onChange={(e) => setLng(e.target.value)}
              placeholder="Longitude (e.g. 88.1700)"
            />
          </div>
          <div className="chip-row" style={{ marginTop: '0.6rem' }}>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => sendLocation(lat, lng)}>
              Send GPS Ping
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                if (!navigator.geolocation) {
                  setError('Browser geolocation is not supported on this device.');
                  return;
                }
                navigator.geolocation.getCurrentPosition(
                  (pos) => {
                    const nextLat = pos.coords.latitude.toFixed(6);
                    const nextLng = pos.coords.longitude.toFixed(6);
                    setLat(nextLat);
                    setLng(nextLng);
                    sendLocation(nextLat, nextLng);
                  },
                  (err) => setError(getGeolocationErrorMessage(err))
                );
              }}
            >
              Use My GPS
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={!hasValidCoordinates(lat, lng)}
              onClick={() => {
                if (!hasValidCoordinates(lat, lng)) {
                  setError('Enter valid coordinates or use GPS before simulating a step.');
                  return;
                }
                const nextLat = (Number(lat) + 0.0012).toFixed(6);
                const nextLng = (Number(lng) + 0.0008).toFixed(6);
                setLat(nextLat);
                setLng(nextLng);
                sendLocation(nextLat, nextLng);
              }}
            >
              Simulate Step →
            </button>
          </div>
        </div>
      </div>

      {/* 30-second Dispatch Offers */}
      {offers.length > 0 && (
        <div style={{ marginBottom: '1.25rem' }}>
          <h3 className="section-title" style={{ marginBottom: '0.6rem' }}>
            Incoming Dispatch Offers ({offers.length})
          </h3>
          {offers.map((offer) => {
            const secsLeft = Math.max(
              0,
              Math.ceil((new Date(offer.expires_at).getTime() - nowTick) / 1000)
            );
            return (
              <div key={offer.id} className="offer-card">
                <div className="section-header" style={{ marginBottom: '0.4rem' }}>
                  <div>
                    <strong>{offer.order_number}</strong> · {offer.restaurant_name}
                    <div className="small muted">
                      Distance: {Number(offer.distance_km).toFixed(2)} km · {formatINR(offer.total_cents)}
                    </div>
                    <div className="small">Deliver to: {offer.delivery_address}</div>
                  </div>
                  <span className="badge badge-status-preparing">{secsLeft}s left</span>
                </div>
                <div className="chip-row">
                  <button
                    type="button"
                    className="btn btn-success btn-sm"
                    disabled={secsLeft === 0}
                    onClick={() => respondOffer(offer.id, 'accept')}
                  >
                    Accept Delivery
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => respondOffer(offer.id, 'reject')}
                  >
                    Reject
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Active & Past Assigned Deliveries */}
      <div className="section-header">
        <h3 className="section-title">Assigned Deliveries ({orders.length})</h3>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => loadAll({ syncInputs: false })}>
          Refresh
        </button>
      </div>
      {orders.length === 0 ? (
        <div className="card muted">
          No active deliveries yet. Send a GPS heartbeat and stay available to receive 30s dispatch offers!
        </div>
      ) : (
        <div className="grid-2">
          {orders.map((order) => {
            const next = RIDER_NEXT[order.status];
            return (
              <div key={order.id} className="card">
                <div className="section-header" style={{ marginBottom: '0.4rem' }}>
                  <strong>{order.order_number}</strong>
                  <span className={`badge badge-status-${order.status.toLowerCase()}`}>
                    {order.status.replace(/_/g, ' ')}
                  </span>
                </div>
                <p className="small muted">Pickup: {order.restaurant_name}</p>
                <p className="small muted" style={{ marginBottom: '0.75rem' }}>
                  Drop: {order.delivery_address}
                </p>
                {next && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => advanceOrder(order.id, next.status)}
                  >
                    {next.label}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
