import React, { useEffect, useState, useCallback } from 'react';
import { apiFetch, formatINR } from '../services/api';
import { getCuisineImage } from '../services/cuisineMedia';
import { evaluateCheckoutDelivery } from '../services/deliveryGeo';
import { useAuth } from '../context/AuthContext';
import OrderTracker from '../components/OrderTracker';
import SupportChat from '../components/SupportChat';
import CustomerProfile from '../components/CustomerProfile';

export default function CustomerDashboard({ activeTab, setActiveTab, socket }) {
  const { user } = useAuth();
  const [restaurants, setRestaurants] = useState([]);
  const [availableCuisines, setAvailableCuisines] = useState([]);
  const [selectedRestaurant, setSelectedRestaurant] = useState(null);
  const [search, setSearch] = useState('');
  const [cuisineFilter, setCuisineFilter] = useState('');
  const [onlyOpen, setOnlyOpen] = useState(true);
  const [cart, setCart] = useState([]);
  const [cartRestaurant, setCartRestaurant] = useState(null);
  const [orders, setOrders] = useState([]);
  const [trackingOrderId, setTrackingOrderId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [placing, setPlacing] = useState(false);

  const [deliveryAddress, setDeliveryAddress] = useState(user?.customer?.defaultAddress || '');
  const [deliveryLat, setDeliveryLat] = useState(
    user?.customer?.latitude != null ? String(user.customer.latitude) : ''
  );
  const [deliveryLng, setDeliveryLng] = useState(
    user?.customer?.longitude != null ? String(user.customer.longitude) : ''
  );
  const [instructions, setInstructions] = useState('');

  useEffect(() => {
    setDeliveryAddress(user?.customer?.defaultAddress || '');
    setDeliveryLat(user?.customer?.latitude != null ? String(user.customer.latitude) : '');
    setDeliveryLng(user?.customer?.longitude != null ? String(user.customer.longitude) : '');
  }, [user?.customer?.defaultAddress, user?.customer?.latitude, user?.customer?.longitude]);

  const loadRestaurants = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set('search', search.trim());
      if (cuisineFilter) params.set('cuisine', cuisineFilter);
      if (onlyOpen) params.set('onlyOpen', 'true');
      const qs = params.toString() ? `?${params.toString()}` : '';
      const res = await apiFetch(`/api/restaurants${qs}`);
      setRestaurants(res.data);

      // Keep dropdown options populated dynamically from API responses so selecting
      // a cuisine never hides the other available cuisines from the filter menu.
      setAvailableCuisines((prev) => {
        const byLower = new Map();
        for (const c of prev) {
          const trimmed = String(c || '').trim();
          if (trimmed) byLower.set(trimmed.toLowerCase(), trimmed);
        }
        for (const r of res.data || []) {
          const trimmed = String(r.cuisine_type || '').trim();
          if (trimmed && !byLower.has(trimmed.toLowerCase())) {
            byLower.set(trimmed.toLowerCase(), trimmed);
          }
        }
        if (cuisineFilter && !byLower.has(cuisineFilter.toLowerCase())) {
          byLower.set(cuisineFilter.toLowerCase(), cuisineFilter);
        }
        return [...byLower.values()].sort((a, b) => a.localeCompare(b));
      });
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [search, cuisineFilter, onlyOpen]);

  const loadOrders = useCallback(async () => {
    try {
      const res = await apiFetch('/api/orders');
      setOrders(res.data);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    loadRestaurants();
    loadOrders();
  }, [loadRestaurants, loadOrders]);

  const openRestaurant = async (restId) => {
    setError('');
    try {
      const res = await apiFetch(`/api/restaurants/${restId}`);
      setSelectedRestaurant(res.data);
    } catch (err) {
      setError(err.message);
    }
  };

  const addToCart = (item) => {
    setError('');
    setSuccess('');
    if (cart.length > 0 && cart[0].restaurantId !== item.restaurant_id) {
      if (!window.confirm('Clear your current cart to add items from this restaurant?')) return;
      setCart([{ ...item, restaurantId: item.restaurant_id, quantity: 1 }]);
      if (selectedRestaurant && selectedRestaurant.id === item.restaurant_id) {
        setCartRestaurant(selectedRestaurant);
      }
      return;
    }
    if (selectedRestaurant && selectedRestaurant.id === item.restaurant_id) {
      setCartRestaurant(selectedRestaurant);
    }
    setCart((prev) => {
      const existing = prev.find((c) => c.id === item.id);
      if (existing) {
        return prev.map((c) => (c.id === item.id ? { ...c, quantity: c.quantity + 1 } : c));
      }
      return [...prev, { ...item, restaurantId: item.restaurant_id, quantity: 1 }];
    });
  };

  const updateQty = (itemId, delta) => {
    setCart((prev) => {
      const next = prev
        .map((c) => (c.id === itemId ? { ...c, quantity: c.quantity + delta } : c))
        .filter((c) => c.quantity > 0);
      if (next.length === 0) setCartRestaurant(null);
      return next;
    });
  };

  const subtotalCents = cart.reduce((sum, c) => sum + c.price_cents * c.quantity, 0);
  const deliveryFeeCents = cart.length ? 4000 : 0;
  const taxCents = Math.round(subtotalCents * 0.05);
  const totalCents = subtotalCents + deliveryFeeCents + taxCents;

  const activeCartRestaurant =
    cart.length > 0
      ? (cartRestaurant?.id === cart[0].restaurantId
          ? cartRestaurant
          : selectedRestaurant?.id === cart[0].restaurantId
            ? selectedRestaurant
            : restaurants.find((r) => r.id === cart[0].restaurantId)) || null
      : null;

  const deliveryCheck = evaluateCheckoutDelivery({
    deliveryAddress,
    deliveryLat,
    deliveryLng,
    restaurant: activeCartRestaurant,
  });

  const placeOrder = async (e) => {
    e.preventDefault();
    if (!cart.length) return;
    if (!deliveryCheck.valid) {
      setError(deliveryCheck.error);
      return;
    }
    setPlacing(true);
    setError('');
    setSuccess('');

    try {
      const idempotencyKey = `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const res = await apiFetch('/api/orders', {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({
          restaurantId: cart[0].restaurantId,
          items: cart.map((c) => ({ menuItemId: c.id, quantity: c.quantity })),
          deliveryAddress: deliveryAddress.trim(),
          deliveryLatitude: Number(deliveryLat),
          deliveryLongitude: Number(deliveryLng),
          specialInstructions: instructions,
        }),
      });
      setCart([]);
      setCartRestaurant(null);
      setInstructions('');
      setSuccess(`Order ${res.data.order_number} placed!`);
      setTrackingOrderId(res.data.id);
      await loadOrders();
      setActiveTab('orders');
    } catch (err) {
      setError(err.message);
    } finally {
      setPlacing(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'browse') setSuccess('');
  }, [activeTab]);

  if (activeTab === 'support') {
    return <SupportChat orders={orders} />;
  }

  if (activeTab === 'profile') {
    return <CustomerProfile />;
  }

  if (activeTab === 'orders') {
    return (
      <div>
        {trackingOrderId && (
          <div style={{ marginBottom: '1.25rem' }}>
            <OrderTracker
              orderId={trackingOrderId}
              socket={socket}
              role="customer"
              onClose={() => setTrackingOrderId(null)}
              onOrderUpdated={loadOrders}
            />
          </div>
        )}

        <div className="section-header">
          <h2 className="section-title">Your Orders</h2>
          <button type="button" className="btn btn-secondary btn-sm" onClick={loadOrders}>
            Refresh
          </button>
        </div>

        {error && <div className="alert alert-error">{error}</div>}
        {success && <div className="alert alert-success">{success}</div>}

        {orders.length === 0 ? (
          <div className="card muted">No orders yet. Browse restaurants to place your first order!</div>
        ) : (
          <div className="grid-2">
            {orders.map((order) => (
              <div key={order.id} className="card order-card-accent">
                <div className="section-header" style={{ marginBottom: '0.5rem' }}>
                  <div>
                    <strong>{order.order_number}</strong>
                    <div className="small muted">{order.restaurant_name}</div>
                  </div>
                  <div className="chip-row">
                    <span className={`badge badge-status-${order.status.toLowerCase()}`}>
                      {order.status.replace(/_/g, ' ')}
                    </span>
                    <span className={`badge badge-status-${order.payment_status.toLowerCase()}`}>
                      {order.payment_status}
                    </span>
                  </div>
                </div>
                <p className="small muted">
                  {order.items?.length || 0} item(s) · {formatINR(order.total_cents)}
                </p>
                <p className="small muted" style={{ marginBottom: '0.75rem' }}>
                  {new Date(order.created_at).toLocaleString()}
                </p>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setTrackingOrderId(order.id)}
                >
                  Track Live / Manage Payment
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="customer-layout">
      <div>
        {error && <div className="alert alert-error">{error}</div>}
        {success && <div className="alert alert-success">{success}</div>}

        {!selectedRestaurant ? (
          <>
            <div className="hero-strip">
              <div>
                <h2 className="hero-title">
                  Craving something <span className="hero-accent">fresh &amp; hot</span>?
                </h2>
                <p className="muted small">
                  Discover top kitchens around you with live delivery tracking.
                </p>
              </div>
              <div className="hero-stats">
                <span className="stat-pill">🍽 {restaurants.length} kitchens</span>
                <span className="stat-pill">⚡ Live GPS tracking</span>
              </div>
            </div>

            <div className="filter-bar">
              <h2 className="section-title" style={{ fontSize: '1.05rem', margin: 0 }}>
                Restaurants Near You
              </h2>
              <div className="chip-row" style={{ alignItems: 'center' }}>
                <input
                  id="restaurant-search"
                  name="search"
                  aria-label="Search restaurants"
                  className="input"
                  style={{ width: 220 }}
                  placeholder="Search restaurants..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <select
                  id="restaurant-cuisine-filter"
                  name="cuisine"
                  className="select"
                  style={{ width: 'auto' }}
                  aria-label="Filter restaurants by cuisine"
                  value={cuisineFilter}
                  onChange={(e) => setCuisineFilter(e.target.value)}
                >
                  <option value="">All Cuisines</option>
                  {availableCuisines.map((cuisine) => (
                    <option key={cuisine} value={cuisine}>
                      {cuisine}
                    </option>
                  ))}
                </select>
                <label className="toggle-pill" htmlFor="restaurant-open-only">
                  <input
                    id="restaurant-open-only"
                    name="onlyOpen"
                    type="checkbox"
                    checked={onlyOpen}
                    onChange={(e) => setOnlyOpen(e.target.checked)}
                  />
                  Open only
                </label>
              </div>
            </div>

            {loading ? (
              <div className="card spinner">Loading delicious kitchens near you...</div>
            ) : restaurants.length === 0 ? (
              <div className="card cart-empty">
                <div className="cart-empty-icon">🔍</div>
                <strong style={{ color: 'var(--text)' }}>No restaurants matched your filters</strong>
                <p className="muted small" style={{ marginTop: '0.3rem' }}>
                  Try clearing your search or unchecking Open only.
                </p>
              </div>
            ) : (
              <div className="rest-grid">
                {restaurants.map((r) => (
                  <div
                    key={r.id}
                    className="card card-hover rest-card"
                    onClick={() => openRestaurant(r.id)}
                  >
                    <div className="rest-media">
                      <img
                        src={getCuisineImage(r.cuisine_type, r.name)}
                        alt={`${r.name} — ${r.cuisine_type}`}
                        loading="lazy"
                      />
                      <div className="rest-media-scrim" />
                      <div className="rest-media-top">
                        <span className={`badge ${r.is_open ? 'badge-veg' : 'badge-nonveg'}`}>
                          {r.is_open ? 'Open' : 'Closed'}
                        </span>
                        <span className="rating-pill">★ {r.rating}</span>
                      </div>
                      <div className="rest-media-bottom">
                        <span className="eta-chip">⏱ ~{r.prep_time_minutes} min</span>
                      </div>
                    </div>

                    <div className="rest-body">
                      <h3 className="rest-title">{r.name}</h3>
                      <span className="rest-cuisine">{r.cuisine_type}</span>
                      <p className="rest-desc">{r.description || r.address}</p>
                      <div className="rest-footer">
                        <span>{r.available_items_count} menu item(s)</span>
                        <span className="rest-cta">View menu →</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <div className="card menu-card">
            <div className="menu-hero">
              <img
                src={getCuisineImage(selectedRestaurant.cuisine_type, selectedRestaurant.name)}
                alt={selectedRestaurant.name}
              />
              <div className="menu-hero-overlay">
                <div className="section-header" style={{ marginBottom: 0 }}>
                  <button
                    type="button"
                    className="btn btn-glass btn-sm"
                    onClick={() => setSelectedRestaurant(null)}
                  >
                    ← Back to restaurants
                  </button>
                  <span className={`badge ${selectedRestaurant.is_open ? 'badge-veg' : 'badge-nonveg'}`}>
                    {selectedRestaurant.is_open ? 'Open' : 'Closed'}
                  </span>
                </div>
                <div>
                  <h2 className="menu-hero-title">{selectedRestaurant.name}</h2>
                  <p className="small" style={{ color: 'rgba(255,255,255,0.9)' }}>
                    {selectedRestaurant.cuisine_type} · {selectedRestaurant.address} · ~
                    {selectedRestaurant.prep_time_minutes} min
                  </p>
                </div>
              </div>
            </div>

            <div className="menu-body">
              {selectedRestaurant.menuItems?.length === 0 ? (
                <div className="cart-empty">
                  <div className="cart-empty-icon">🍽</div>
                  <p className="muted">This restaurant has not added menu items yet.</p>
                </div>
              ) : (
                selectedRestaurant.menuItems.map((item) => (
                  <div key={item.id} className="menu-item">
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <strong style={{ fontSize: '0.98rem' }}>{item.name}</strong>
                        <span className={`badge ${item.is_veg ? 'badge-veg' : 'badge-nonveg'}`}>
                          {item.is_veg ? 'Veg' : 'Non-Veg'}
                        </span>
                      </div>
                      <div className="small muted" style={{ marginTop: '0.15rem' }}>
                        {item.description || item.category}
                      </div>
                      <div className="menu-item-price">{formatINR(item.price_cents)}</div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={!item.is_available || !selectedRestaurant.is_open}
                      onClick={() => addToCart(item)}
                    >
                      {item.is_available ? 'Add +' : 'Sold Out'}
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>

      {/* Sticky Cart Sidebar */}
      <aside className="card cart-card">
        <div className="cart-header">
          <h3 className="section-title" style={{ fontSize: '1.1rem' }}>
            Your Cart ({cart.reduce((s, c) => s + c.quantity, 0)})
          </h3>
          {cart.length > 0 && (
            <span className="cart-count-pill">{formatINR(totalCents)}</span>
          )}
        </div>

        <div className="cart-body">
          {cart.length === 0 ? (
            <div className="cart-empty">
              <div className="cart-empty-icon">🛒</div>
              <p className="muted small">Add dishes from a restaurant menu to start your order.</p>
            </div>
          ) : (
            <form onSubmit={placeOrder}>
              {cart.map((item) => (
                <div key={item.id} className="menu-item" style={{ padding: '0.7rem 0' }}>
                  <div>
                    <div className="small" style={{ fontWeight: 700, color: 'var(--text)' }}>
                      {item.name}
                    </div>
                    <div className="small muted">{formatINR(item.price_cents * item.quantity)}</div>
                  </div>
                  <div className="qty-controls">
                    <button type="button" className="qty-btn" onClick={() => updateQty(item.id, -1)}>
                      −
                    </button>
                    <span className="small" style={{ fontWeight: 800, minWidth: 18, textAlign: 'center' }}>
                      {item.quantity}
                    </span>
                    <button type="button" className="qty-btn" onClick={() => updateQty(item.id, 1)}>
                      +
                    </button>
                  </div>
                </div>
              ))}

              <div className="bill-box">
                <div className="summary-row">
                  <span>Subtotal</span>
                  <span>{formatINR(subtotalCents)}</span>
                </div>
                <div className="summary-row">
                  <span>Delivery fee</span>
                  <span>{formatINR(deliveryFeeCents)}</span>
                </div>
                <div className="summary-row">
                  <span>Taxes (5%)</span>
                  <span>{formatINR(taxCents)}</span>
                </div>
                <div className="summary-row summary-total">
                  <span>Total</span>
                  <span>{formatINR(totalCents)}</span>
                </div>
              </div>

              <div className="field">
                <label htmlFor="checkout-delivery-address">Delivery Address</label>
                <input
                  id="checkout-delivery-address"
                  name="deliveryAddress"
                  autoComplete="street-address"
                  className="input"
                  required
                  value={deliveryAddress}
                  onChange={(e) => setDeliveryAddress(e.target.value)}
                  placeholder="Enter your delivery street, area, and city"
                />
              </div>
              <div className="form-row">
                <div className="field">
                  <label htmlFor="checkout-delivery-lat">Lat</label>
                  <input
                    id="checkout-delivery-lat"
                    name="deliveryLat"
                    className="input"
                    type="number"
                    step="any"
                    min="-90"
                    max="90"
                    required
                    value={deliveryLat}
                    onChange={(e) => setDeliveryLat(e.target.value)}
                    placeholder="e.g. 22.4580"
                  />
                </div>
                <div className="field">
                  <label htmlFor="checkout-delivery-lng">Lng</label>
                  <input
                    id="checkout-delivery-lng"
                    name="deliveryLng"
                    className="input"
                    type="number"
                    step="any"
                    min="-180"
                    max="180"
                    required
                    value={deliveryLng}
                    onChange={(e) => setDeliveryLng(e.target.value)}
                    placeholder="e.g. 88.1700"
                  />
                </div>
              </div>
              <div className="chip-row" style={{ marginBottom: '0.6rem' }}>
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
                        setError('');
                        setDeliveryLat(pos.coords.latitude.toFixed(6));
                        setDeliveryLng(pos.coords.longitude.toFixed(6));
                      },
                      () => setError('Location permission denied — enter delivery coordinates manually.')
                    );
                  }}
                >
                  Use My GPS
                </button>
                {deliveryCheck.distanceKm != null && (
                  <span className="small muted">
                    Distance: {deliveryCheck.distanceKm.toFixed(1)} km (max {deliveryCheck.maxRadiusKm} km)
                  </span>
                )}
              </div>
              {!deliveryCheck.valid && (
                <div className="alert alert-error" role="alert" style={{ marginBottom: '0.75rem' }}>
                  {deliveryCheck.error}
                </div>
              )}
              <div className="field">
                <label htmlFor="checkout-instructions">Instructions (optional)</label>
                <input
                  id="checkout-instructions"
                  name="instructions"
                  className="input"
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                  placeholder="Ring bell twice"
                />
              </div>

              <button
                type="submit"
                className="btn btn-primary btn-block"
                disabled={placing || !deliveryCheck.valid}
              >
                {placing ? 'Placing order...' : `Place Order · ${formatINR(totalCents)}`}
              </button>
            </form>
          )}
        </div>
      </aside>
    </div>
  );
}
