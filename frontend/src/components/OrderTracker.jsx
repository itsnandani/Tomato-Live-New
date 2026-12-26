import React, { useEffect, useState, useCallback } from 'react';
import { apiFetch, formatINR, getApiBase, getToken } from '../services/api';
import { formatEtaDuration } from '../services/deliveryGeo';
import { createOrderTrackingController } from '../services/orderTracking';

const STEPS = [
  'PLACED',
  'CONFIRMED',
  'PREPARING',
  'READY_FOR_PICKUP',
  'ASSIGNED',
  'PICKED_UP',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

function computeRiderProgress(status) {
  switch (status) {
    case 'ASSIGNED':
      return 35;
    case 'PICKED_UP':
      return 60;
    case 'OUT_FOR_DELIVERY':
      return 82;
    case 'DELIVERED':
      return 100;
    default:
      return 10;
  }
}

function loadRazorpayScript() {
  if (window.Razorpay) return Promise.resolve(true);
  return new Promise((resolve) => {
    const existing = document.querySelector('script[data-razorpay-checkout="true"]');
    if (existing) {
      existing.addEventListener('load', () => resolve(true), { once: true });
      existing.addEventListener('error', () => resolve(false), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    script.dataset.razorpayCheckout = 'true';
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

export default function OrderTracker({ orderId, socket, role, onClose, onOrderUpdated }) {
  const [order, setOrder] = useState(null);
  const [liveCoords, setLiveCoords] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [paying, setPaying] = useState(false);
  const [actionMsg, setActionMsg] = useState('');
  const [transport, setTransport] = useState('idle');
  const [streamNotice, setStreamNotice] = useState('');
  const [paymentConfig, setPaymentConfig] = useState({
    provider: 'mock',
    allowMockSimulation: true,
    razorpayConfigured: false,
    razorpayKeyId: null,
  });

  const loadOrder = useCallback(async () => {
    try {
      setError('');
      const res = await apiFetch(`/api/orders/${orderId}`);
      setOrder(res.data);
      if (res.data.rider_latitude != null && res.data.rider_longitude != null) {
        setLiveCoords({
          latitude: res.data.rider_latitude,
          longitude: res.data.rider_longitude,
        });
      }
      if (onOrderUpdated) onOrderUpdated();
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [orderId, onOrderUpdated]);

  useEffect(() => {
    loadOrder();
  }, [loadOrder]);

  useEffect(() => {
    if (role !== 'customer') return undefined;
    let active = true;
    apiFetch('/api/payments/config')
      .then((res) => {
        if (active && res?.data) {
          setPaymentConfig(res.data);
        }
      })
      .catch(() => {
        // Keep safe default mock UI flags if config lookup fails
      });
    return () => {
      active = false;
    };
  }, [role]);

  useEffect(() => {
    if (!orderId) return undefined;

    return createOrderTrackingController({
      orderId,
      socket,
      getUrl: () => `${getApiBase()}/api/orders/${orderId}/track`,
      getToken,
      onTransportChange: (next) => {
        setTransport(next);
        if (next === 'sse-error') {
          setStreamNotice('Live updates paused — refresh to retry.');
        } else if (next === 'socket' || next === 'sse') {
          setStreamNotice('');
        }
      },
      onError: () => {
        // Intentionally avoid exposing raw server error details or credentials in UI
      },
      onEvent: (eventName, payload) => {
        if (eventName === 'order:rider_location') {
          setLiveCoords({
            latitude: payload.latitude,
            longitude: payload.longitude,
            recordedAt: payload.recordedAt,
          });
          return;
        }
        if (eventName === 'order:eta_updated') {
          setOrder((prev) => (prev ? { ...prev, eta: payload.eta } : prev));
          return;
        }
        if (eventName === 'snapshot') {
          if (payload?.riderLocation) {
            setLiveCoords(payload.riderLocation);
          }
          setOrder((prev) =>
            prev
              ? {
                  ...prev,
                  status: payload?.status ?? prev.status,
                  payment_status: payload?.paymentStatus ?? prev.payment_status,
                  eta: payload?.eta ?? prev.eta,
                }
              : prev
          );
          return;
        }
        // order:status_updated, dispatch:assigned, payment:updated, transport:recovered
        loadOrder();
      },
    });
  }, [socket, orderId, loadOrder]);

  const handleRazorpayPay = async () => {
    setPaying(true);
    setActionMsg('');
    setError('');
    try {
      const loaded = await loadRazorpayScript();
      if (!loaded || !window.Razorpay) {
        throw new Error('Could not load Razorpay Checkout script.');
      }
      const initRes = await apiFetch(`/api/payments/orders/${orderId}/initiate`, {
        method: 'POST',
        body: JSON.stringify({ provider: 'razorpay' }),
      });
      const payment = initRes.data;
      const keyId = payment?.metadata?.razorpayKeyId || paymentConfig.razorpayKeyId;
      const rzpOrderId = payment?.metadata?.razorpayOrderId || payment?.provider_payment_id;
      if (!keyId || !rzpOrderId) {
        throw new Error('Razorpay order details were incomplete.');
      }

      const checkout = new window.Razorpay({
        key: keyId,
        amount: payment.amount_cents,
        currency: payment.currency || 'INR',
        name: 'Tomato Live',
        description: `Order ${order.order_number}`,
        order_id: rzpOrderId,
        handler: async (response) => {
          try {
            await apiFetch(`/api/payments/orders/${orderId}/verify`, {
              method: 'POST',
              body: JSON.stringify({
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
              }),
            });
            setActionMsg('Payment signature verified. Awaiting final webhook confirmation.');
            await loadOrder();
          } catch (verifyErr) {
            setError(verifyErr.message);
          } finally {
            setPaying(false);
          }
        },
        modal: {
          ondismiss: () => {
            setPaying(false);
            setActionMsg('Razorpay checkout dismissed.');
          },
        },
      });
      checkout.on('payment.failed', (evt) => {
        setPaying(false);
        setError(evt?.error?.description || 'Razorpay payment failed.');
      });
      checkout.open();
    } catch (err) {
      setError(err.message);
      setPaying(false);
    }
  };

  const handleSimulatePay = async (outcome = 'captured') => {
    setPaying(true);
    setActionMsg('');
    setError('');
    try {
      await apiFetch(`/api/payments/orders/${orderId}/simulate`, {
        method: 'POST',
        body: JSON.stringify({ outcome }),
      });
      setActionMsg(`Mock webhook processed (${outcome}).`);
      await loadOrder();
    } catch (err) {
      setError(err.message);
    } finally {
      setPaying(false);
    }
  };

  const handleCancel = async () => {
    setError('');
    try {
      await apiFetch(`/api/orders/${orderId}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'CANCELLED', reason: 'Cancelled by customer' }),
      });
      await loadOrder();
    } catch (err) {
      setError(err.message);
    }
  };

  if (loading) return <div className="card spinner">Loading live order tracker...</div>;
  if (error && !order) return <div className="alert alert-error">{error}</div>;
  if (!order) return null;

  const progressPct = computeRiderProgress(order.status);
  const currentIdx = STEPS.indexOf(order.status === 'DISPATCHING' ? 'READY_FOR_PICKUP' : order.status);

  return (
    <div className="card">
      <div className="section-header">
        <div>
          <h3 className="section-title">Order {order.order_number}</h3>
          <p className="muted small">
            {order.restaurant_name} · Placed {new Date(order.created_at).toLocaleString()}
            {transport === 'socket' ? ' · Live via Socket.IO' : ''}
            {transport === 'sse' ? ' · Live via SSE fallback' : ''}
            {transport === 'sse-connecting' ? ' · Reconnecting via SSE…' : ''}
            {transport === 'sse-error' ? ' · Live updates paused — refresh to retry' : ''}
          </p>
        </div>
        <div className="chip-row">
          <span className={`badge badge-status-${order.status.toLowerCase()}`}>
            {order.status.replace(/_/g, ' ')}
          </span>
          <span className={`badge badge-status-${order.payment_status.toLowerCase()}`}>
            Pay: {order.payment_status}
          </span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={loadOrder}>
            Refresh
          </button>
          {onClose && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
              Close
            </button>
          )}
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {streamNotice && <div className="alert alert-info">{streamNotice}</div>}
      {actionMsg && <div className="alert alert-success">{actionMsg}</div>}
      {order.status === 'CANCELLED' && order.cancelled_reason && (
        <div className="alert alert-info">Cancellation reason: {order.cancelled_reason}</div>
      )}

      {/* Live ETA & Route Visual */}
      <div className="route-box">
        <div className="section-header" style={{ marginBottom: '0.5rem' }}>
          <div>
            <strong>
              {order.status === 'DELIVERED'
                ? 'Delivered!'
                : order.status === 'CANCELLED'
                  ? 'Order Closed'
                  : formatEtaDuration(order.eta?.etaMinutes)
                    ? `ETA ~${formatEtaDuration(order.eta.etaMinutes)}`
                    : 'ETA unavailable'}
            </strong>
            <div className="small muted">
              {order.rider_name
                ? `Rider: ${order.rider_name} (${order.rider_vehicle_type || 'bike'})`
                : 'Rider: awaiting assignment'}
              {order.eta?.distanceToDestinationKm != null &&
              Number.isFinite(Number(order.eta.distanceToDestinationKm)) &&
              !['DELIVERED', 'CANCELLED'].includes(order.status)
                ? ` · ${Number(order.eta.distanceToDestinationKm).toFixed(1)} km to destination`
                : ''}
            </div>
          </div>
          {liveCoords && (
            <div className="small muted" style={{ textAlign: 'right' }}>
              Live GPS: {Number(liveCoords.latitude).toFixed(4)}, {Number(liveCoords.longitude).toFixed(4)}
            </div>
          )}
        </div>

        <svg viewBox="0 0 400 56" width="100%" height="56" aria-label="Live delivery route progress">
          <line x1="28" y1="28" x2="372" y2="28" stroke="#cbd5e1" strokeWidth="6" strokeLinecap="round" />
          <line
            x1="28"
            y1="28"
            x2={28 + (344 * progressPct) / 100}
            y2="28"
            stroke="#e23744"
            strokeWidth="6"
            strokeLinecap="round"
          />
          <circle cx="28" cy="28" r="10" fill="#1c1f26" />
          <text x="28" y="50" fontSize="10" textAnchor="middle" fill="#475569">Kitchen</text>

          <circle cx={28 + (344 * progressPct) / 100} cy="28" r="11" fill="#e23744" stroke="#fff" strokeWidth="3" />
          <circle cx="372" cy="28" r="10" fill={order.status === 'DELIVERED' ? '#16a34a' : '#64748b'} />
          <text x="372" y="50" fontSize="10" textAnchor="middle" fill="#475569">You</text>
        </svg>

        <div className="chip-row" style={{ marginTop: '0.4rem' }}>
          {STEPS.map((step, i) => (
            <span
              key={step}
              className="small"
              style={{
                fontWeight: i <= currentIdx ? 700 : 400,
                color: i <= currentIdx ? 'var(--brand)' : 'var(--muted)',
              }}
            >
              {step.replace(/_/g, ' ')}
              {i < STEPS.length - 1 ? ' →' : ''}
            </span>
          ))}
        </div>
      </div>

      {/* Items & Totals */}
      <div className="grid-2">
        <div>
          <h4 style={{ marginBottom: '0.4rem' }}>Items</h4>
          {order.items?.map((item) => (
            <div key={item.id} className="summary-row">
              <span>
                {item.quantity} × {item.item_name}
              </span>
              <strong>{formatINR(item.line_total_cents)}</strong>
            </div>
          ))}
          <div className="summary-row summary-total">
            <span>Total</span>
            <span>{formatINR(order.total_cents)}</span>
          </div>
          <p className="small muted" style={{ marginTop: '0.5rem' }}>
            Deliver to: {order.delivery_address}
          </p>
          {order.provider_payment_id && (
            <p className="small muted" style={{ marginTop: '0.25rem' }}>
              Payment ref: <code>{order.provider_payment_id}</code> ({order.payment_provider || 'mock'} ·{' '}
              {order.payment_record_status || order.payment_status})
            </p>
          )}

          {role === 'customer' && (
            <div className="chip-row" style={{ marginTop: '0.9rem' }}>
              {order.payment_status !== 'PAID' &&
                order.status !== 'CANCELLED' &&
                (order.payment_record_status === 'AUTHORIZED' ? (
                  <div className="alert alert-info small" role="status" style={{ margin: 0 }}>
                    Payment authorized — awaiting webhook confirmation.
                  </div>
                ) : (
                  <>
                    {paymentConfig.razorpayConfigured && (
                      <button
                        type="button"
                        className="btn btn-success btn-sm"
                        disabled={paying}
                        onClick={handleRazorpayPay}
                      >
                        {paying ? 'Opening Checkout...' : 'Pay with Razorpay'}
                      </button>
                    )}
                    {paymentConfig.allowMockSimulation && paymentConfig.provider !== 'razorpay' && (
                      <>
                        <button
                          type="button"
                          className="btn btn-success btn-sm"
                          disabled={paying}
                          onClick={() => handleSimulatePay('captured')}
                        >
                          {paying ? 'Processing...' : 'Pay Now (Mock Webhook)'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={paying}
                          onClick={() => handleSimulatePay('failed')}
                        >
                          Simulate Fail
                        </button>
                      </>
                    )}
                  </>
                ))}
              {['PLACED', 'CONFIRMED'].includes(order.status) && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={handleCancel}>
                  Cancel Order
                </button>
              )}
            </div>
          )}
        </div>

        <div>
          <h4 style={{ marginBottom: '0.4rem' }}>Status History</h4>
          <div className="timeline">
            {order.history?.map((h) => (
              <div key={h.id} className="timeline-item">
                <div className="timeline-dot" />
                <div>
                  <div className="small" style={{ fontWeight: 700 }}>
                    {h.to_status.replace(/_/g, ' ')}
                    <span className="muted" style={{ fontWeight: 400 }}>
                      {' '}
                      · {h.changed_by_role}
                    </span>
                  </div>
                  <div className="small muted">{h.note}</div>
                  <div className="small muted">{new Date(h.created_at).toLocaleTimeString()}</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
