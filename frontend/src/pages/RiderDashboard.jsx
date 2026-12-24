import React, { useEffect, useState, useCallback } from 'react';
import { apiFetch, formatINR } from '../services/api';

const RIDER_NEXT = {
  ASSIGNED: { status: 'PICKED_UP', label: 'Mark Picked Up' },
  PICKED_UP: { status: 'OUT_FOR_DELIVERY', label: 'Start Delivery' },
  OUT_FOR_DELIVERY: { status: 'DELIVERED', label: 'Mark Delivered' },
};

export default function RiderDashboard({ socket }) {
  const [profile, setProfile] = useState(null);
  const [offers, setOffers] = useState([]);
  const [orders, setOrders] = useState([]);
  const [lat, setLat] = useState('12.9765');
  const [lng, setLng] = useState('77.6400');
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [nowTick, setNowTick] = useState(Date.now());

  const loadAll = useCallback(async () => {
    try {
      const [pRes, oRes, dRes] = await Promise.all([
        apiFetch('/api/riders/me'),
        apiFetch('/api/dispatch/offers/pending'),
        apiFetch('/api/orders'),
      ]);
      setProfile(pRes.data);
      setOffers(oRes.data);
      setOrders(dRes.data);
      if (pRes.data.current_latitude != null) setLat(String(pRes.data.current_latitude));
      if (pRes.data.current_longitude != null) setLng(String(pRes.data.current_longitude));
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // Countdown timer tick for 30s offers
  useEffect(() => {
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!socket) return undefined;
    const refresh = () => loadAll();
    socket.on('connect', refresh);
    socket.on('dispatch:offer', refresh);
    socket.on('dispatch:expired', refresh);
    socket.on('rider:offline', refresh);
    return () => {
      socket.off('connect', refresh);
      socket.off('dispatch:offer', refresh);
      socket.off('dispatch:expired', refresh);
      socket.off('rider:offline', refresh);
    };
  }, [socket, loadAll]);

  const sendLocation = async (nextLat, nextLng) => {
    setError('');
    setMsg('');
    try {
      await apiFetch('/api/riders/location', {
        method: 'POST',
        body: JSON.stringify({
          latitude: Number(nextLat),
          longitude: Number(nextLng),
          isAvailable: profile?.is_available ?? true,
        }),
      });
      setMsg(`GPS updated (${Number(nextLat).toFixed(4)}, ${Number(nextLng).toFixed(4)})`);
      await loadAll();
    } catch (err) {
      setError(err.message);
    }
  };

  const toggleAvailability = async () => {
    setError('');
    try {
      await apiFetch('/api/riders/availability', {
        method: 'PATCH',
        body: JSON.stringify({ isAvailable: !profile.is_available }),
      });
      await loadAll();
    } catch (err) {
      setError(err.message);
    }
  };

  const respondOffer = async (offerId, action) => {
    setError('');
    setMsg('');
    try {
      await apiFetch(`/api/dispatch/offers/${offerId}/${action}`, { method: 'POST' });
      setMsg(action === 'accept' ? 'Offer accepted! Order assigned to you.' : 'Offer rejected.');
      await loadAll();
    } catch (err) {
      setError(err.message);
      await loadAll();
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
      await loadAll();
    } catch (err) {
      setError(err.message);
    }
  };

  if (!profile) return <div className="card spinner">Loading rider dashboard...</div>;

  return (
    <div>
      {error && <div className="alert alert-error">{error}</div>}
      {msg && <div className="alert alert-success">{msg}</div>}

      <div className="grid-2" style={{ marginBottom: '1.25rem' }}>
        <div className="card">
          <div className="section-header" style={{ marginBottom: '0.5rem' }}>
            <div>
              <h2 className="section-title">Rider Console</h2>
              <p className="muted small">
                {profile.vehicle_type} · Capacity {profile.active_order_count}/{profile.max_active_orders}
              </p>
            </div>
            <div className="chip-row">
              <span className={`badge ${profile.effective_online ? 'badge-veg' : 'badge-nonveg'}`}>
                {profile.effective_online ? 'Online' : 'Offline (>60s)'}
              </span>
              <span className={`badge ${profile.is_available ? 'badge-status-assigned' : 'badge-status-cancelled'}`}>
                {profile.is_available ? 'Available' : 'Paused'}
              </span>
            </div>
          </div>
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
              placeholder="Latitude"
            />
            <input
              className="input"
              type="number"
              step="any"
              value={lng}
              onChange={(e) => setLng(e.target.value)}
              placeholder="Longitude"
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
                  () => setError('Location permission denied — use manual coordinates or Simulate Step.')
                );
              }}
            >
              Use My GPS
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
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
        <button type="button" className="btn btn-secondary btn-sm" onClick={loadAll}>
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
