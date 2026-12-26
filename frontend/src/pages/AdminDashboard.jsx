import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch, formatINR } from '../services/api';
import { formatLastPingAge } from '../services/riderHeartbeat';
import { useAuth } from '../context/AuthContext';
import OrderTracker from '../components/OrderTracker';

const ORDER_STATUSES = [
  'PLACED',
  'CONFIRMED',
  'PREPARING',
  'READY_FOR_PICKUP',
  'DISPATCHING',
  'ASSIGNED',
  'PICKED_UP',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
];

// Mirrors backend/src/services/orderState.js ALLOWED_TRANSITIONS for safe admin controls.
const ALLOWED_ADMIN_TRANSITIONS = {
  PLACED: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['PREPARING', 'CANCELLED'],
  PREPARING: ['READY_FOR_PICKUP', 'CANCELLED'],
  READY_FOR_PICKUP: ['DISPATCHING', 'ASSIGNED', 'CANCELLED'],
  DISPATCHING: ['ASSIGNED', 'READY_FOR_PICKUP', 'CANCELLED'],
  ASSIGNED: ['PICKED_UP', 'DISPATCHING', 'CANCELLED'],
  PICKED_UP: ['OUT_FOR_DELIVERY'],
  OUT_FOR_DELIVERY: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

const PAGE_SIZE = 25;

function statusBadgeClass(status) {
  return `badge badge-status-${String(status || 'placed').toLowerCase()}`;
}

function buildQuery(params) {
  const sp = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      sp.set(k, String(v).trim());
    }
  });
  const str = sp.toString();
  return str ? `?${str}` : '';
}

export default function AdminDashboard({ activeTab = 'overview', setActiveTab, socket }) {
  const { user } = useAuth();
  const [stats, setStats] = useState(null);
  const [ordersData, setOrdersData] = useState({ items: [], total: 0 });
  const [customersData, setCustomersData] = useState({ items: [], total: 0 });
  const [restaurantsData, setRestaurantsData] = useState({ items: [], total: 0 });
  const [ridersData, setRidersData] = useState({ items: [], total: 0 });

  const [orderSearch, setOrderSearch] = useState('');
  const [orderStatus, setOrderStatus] = useState('');
  const [customerSearch, setCustomerSearch] = useState('');
  const [restaurantSearch, setRestaurantSearch] = useState('');
  const [restaurantOpenFilter, setRestaurantOpenFilter] = useState('');
  const [riderSearch, setRiderSearch] = useState('');
  const [riderAvailFilter, setRiderAvailFilter] = useState('');
  const [riderOnlineOnly, setRiderOnlineOnly] = useState(false);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [actionMsg, setActionMsg] = useState('');
  const [updatingOrderId, setUpdatingOrderId] = useState(null);
  const [pendingStatusByOrder, setPendingStatusByOrder] = useState({});
  const [trackingOrderId, setTrackingOrderId] = useState(null);
  const [nowTick, setNowTick] = useState(Date.now());

  const isAdmin = Boolean(user && user.role === 'admin');

  useEffect(() => {
    if (!isAdmin) return undefined;
    const t = setInterval(() => setNowTick(Date.now()), 5000);
    return () => clearInterval(t);
  }, [isAdmin]);

  const loadStats = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    setError('');
    try {
      const res = await apiFetch('/api/admin/stats');
      setStats(res.data);
    } catch (err) {
      setError(err.message || 'Unable to load platform statistics.');
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  const loadOrders = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    setError('');
    try {
      const q = buildQuery({ q: orderSearch, status: orderStatus, limit: PAGE_SIZE });
      const res = await apiFetch(`/api/admin/orders${q}`);
      setOrdersData(res.data || { items: [], total: 0 });
    } catch (err) {
      setError(err.message || 'Unable to load orders.');
    } finally {
      setLoading(false);
    }
  }, [isAdmin, orderSearch, orderStatus]);

  const loadCustomers = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    setError('');
    try {
      const q = buildQuery({ q: customerSearch, limit: PAGE_SIZE });
      const res = await apiFetch(`/api/admin/customers${q}`);
      setCustomersData(res.data || { items: [], total: 0 });
    } catch (err) {
      setError(err.message || 'Unable to load customers.');
    } finally {
      setLoading(false);
    }
  }, [isAdmin, customerSearch]);

  const loadRestaurants = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    setError('');
    try {
      const q = buildQuery({
        q: restaurantSearch,
        isOpen: restaurantOpenFilter,
        limit: PAGE_SIZE,
      });
      const res = await apiFetch(`/api/admin/restaurants${q}`);
      setRestaurantsData(res.data || { items: [], total: 0 });
    } catch (err) {
      setError(err.message || 'Unable to load restaurants.');
    } finally {
      setLoading(false);
    }
  }, [isAdmin, restaurantSearch, restaurantOpenFilter]);

  const loadRiders = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    setError('');
    try {
      const q = buildQuery({
        q: riderSearch,
        isAvailable: riderAvailFilter,
        onlineOnly: riderOnlineOnly ? 'true' : '',
        limit: PAGE_SIZE,
      });
      const res = await apiFetch(`/api/admin/riders${q}`);
      setRidersData(res.data || { items: [], total: 0 });
    } catch (err) {
      setError(err.message || 'Unable to load riders.');
    } finally {
      setLoading(false);
    }
  }, [isAdmin, riderSearch, riderAvailFilter, riderOnlineOnly]);

  useEffect(() => {
    if (!isAdmin) return;
    if (activeTab === 'overview') loadStats();
    else if (activeTab === 'orders') loadOrders();
    else if (activeTab === 'customers') loadCustomers();
    else if (activeTab === 'restaurants') loadRestaurants();
    else if (activeTab === 'riders') loadRiders();
  }, [isAdmin, activeTab, loadStats, loadOrders, loadCustomers, loadRestaurants, loadRiders]);

  const handleOrderStatusUpdate = async (order) => {
    const nextStatus = pendingStatusByOrder[order.id];
    if (!nextStatus) return;
    setUpdatingOrderId(order.id);
    setError('');
    setActionMsg('');
    try {
      await apiFetch(`/api/orders/${order.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: nextStatus,
          note: `Updated by admin to ${nextStatus}`,
        }),
      });
      setActionMsg(`Order ${order.order_number} updated to ${nextStatus.replace(/_/g, ' ')}.`);
      setPendingStatusByOrder((prev) => {
        const next = { ...prev };
        delete next[order.id];
        return next;
      });
      await Promise.all([loadOrders(), loadStats()]);
    } catch (err) {
      setError(err.message || 'Unable to update order status.');
    } finally {
      setUpdatingOrderId(null);
    }
  };

  if (!isAdmin) {
    return (
      <div className="card">
        <div className="alert alert-error">
          Admin access required. Your account does not have permission to view this dashboard.
        </div>
      </div>
    );
  }

  const refreshActive = () => {
    setActionMsg('');
    if (activeTab === 'overview') loadStats();
    else if (activeTab === 'orders') loadOrders();
    else if (activeTab === 'customers') loadCustomers();
    else if (activeTab === 'restaurants') loadRestaurants();
    else if (activeTab === 'riders') loadRiders();
  };

  return (
    <div>
      <section className="hero-strip">
        <div>
          <h1 className="hero-title">
            Admin <span className="hero-accent">Control Center</span>
          </h1>
          <p className="muted small">
            Platform operations, order oversight, and live role-scoped read views backed by PostgreSQL.
          </p>
        </div>
        <div className="chip-row">
          <button type="button" className="btn btn-secondary btn-sm" onClick={refreshActive}>
            Refresh
          </button>
        </div>
      </section>

      {error && <div className="alert alert-error">{error}</div>}
      {actionMsg && <div className="alert alert-success">{actionMsg}</div>}

      {activeTab === 'overview' && (
        <div>
          {loading && !stats && <div className="card spinner">Loading platform statistics...</div>}
          {!loading && !stats && !error && (
            <div className="card muted">No platform statistics available.</div>
          )}
          {stats && (
            <>
              <div className="kpi-grid">
                <div className="card kpi-card">
                  <span className="small muted">Total Orders</span>
                  <strong className="kpi-value">{stats.orders.total}</strong>
                  <span className="small muted">{stats.orders.activeCount} active</span>
                </div>
                <div className="card kpi-card">
                  <span className="small muted">Paid Order Volume</span>
                  <strong className="kpi-value">{formatINR(stats.orders.paidTotalCents)}</strong>
                  <span className="small muted">{stats.orders.paidOrderCount} paid orders</span>
                </div>
                <div className="card kpi-card">
                  <span className="small muted">Customers</span>
                  <strong className="kpi-value">{stats.customers.total}</strong>
                  <span className="small muted">{stats.customers.active} active accounts</span>
                </div>
                <div className="card kpi-card">
                  <span className="small muted">Restaurants</span>
                  <strong className="kpi-value">{stats.restaurants.total}</strong>
                  <span className="small muted">{stats.restaurants.open} open now</span>
                </div>
                <div className="card kpi-card">
                  <span className="small muted">Riders</span>
                  <strong className="kpi-value">{stats.riders.total}</strong>
                  <span className="small muted">
                    {stats.riders.effectiveOnline} online · {stats.riders.available} available
                  </span>
                </div>
              </div>

              <div className="card" style={{ marginTop: '1.25rem' }}>
                <div className="section-header" style={{ marginBottom: '0.75rem' }}>
                  <h2 className="section-title">Orders by Status</h2>
                  {setActiveTab && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setActiveTab('orders')}
                    >
                      Manage Orders
                    </button>
                  )}
                </div>
                <div className="status-stat-grid">
                  {ORDER_STATUSES.map((status) => (
                    <div key={status} className="status-stat-item">
                      <span className={statusBadgeClass(status)}>{status.replace(/_/g, ' ')}</span>
                      <strong style={{ fontSize: '1.15rem' }}>{stats.orders.byStatus?.[status] ?? 0}</strong>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {activeTab === 'orders' && (
        <div>
          {trackingOrderId && (
            <div style={{ marginBottom: '1.25rem' }}>
              <OrderTracker
                orderId={trackingOrderId}
                socket={socket}
                role="admin"
                onClose={() => setTrackingOrderId(null)}
                onOrderUpdated={loadOrders}
              />
            </div>
          )}

          <div className="filter-bar">
            <input
              className="input"
              style={{ maxWidth: 320 }}
              type="search"
              aria-label="Search orders"
              placeholder="Search order #, restaurant, or customer"
              value={orderSearch}
              onChange={(e) => setOrderSearch(e.target.value)}
            />
            <div className="chip-row">
              <select
                className="select"
                aria-label="Filter orders by status"
                value={orderStatus}
                onChange={(e) => setOrderStatus(e.target.value)}
              >
                <option value="">All Statuses</option>
                {ORDER_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s.replace(/_/g, ' ')}
                  </option>
                ))}
              </select>
              <span className="small muted">{ordersData.total} total</span>
            </div>
          </div>

          {loading && ordersData.items.length === 0 ? (
            <div className="card spinner">Loading orders...</div>
          ) : ordersData.items.length === 0 ? (
            <div className="card muted">No matching orders found.</div>
          ) : (
            <div className="card table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Order</th>
                    <th>Restaurant</th>
                    <th>Customer</th>
                    <th>Rider</th>
                    <th>Status</th>
                    <th>Payment</th>
                    <th>Total</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {ordersData.items.map((ord) => {
                    const allowedNext = ALLOWED_ADMIN_TRANSITIONS[ord.status] || [];
                    const selectedNext = pendingStatusByOrder[ord.id] || '';
                    return (
                      <tr key={ord.id}>
                        <td>
                          <strong>{ord.order_number}</strong>
                          <div className="small muted">{new Date(ord.created_at).toLocaleString()}</div>
                        </td>
                        <td>{ord.restaurant_name}</td>
                        <td>{ord.customer_name}</td>
                        <td>{ord.rider_name || <span className="muted">Unassigned</span>}</td>
                        <td>
                          <span className={statusBadgeClass(ord.status)}>
                            {ord.status.replace(/_/g, ' ')}
                          </span>
                        </td>
                        <td>
                          <span className={statusBadgeClass(ord.payment_status)}>
                            {ord.payment_status}
                          </span>
                        </td>
                        <td>{formatINR(ord.total_cents)}</td>
                        <td>
                          <div className="chip-row">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => setTrackingOrderId(ord.id)}
                            >
                              Track
                            </button>
                            {allowedNext.length > 0 && (
                              <>
                                <select
                                  className="select"
                                  aria-label={`Next status for ${ord.order_number}`}
                                  style={{ width: 'auto', minWidth: 145, padding: '0.3rem 0.45rem' }}
                                  value={selectedNext}
                                  onChange={(e) =>
                                    setPendingStatusByOrder((prev) => ({
                                      ...prev,
                                      [ord.id]: e.target.value,
                                    }))
                                  }
                                >
                                  <option value="">Set status…</option>
                                  {allowedNext.map((s) => (
                                    <option key={s} value={s}>
                                      {s.replace(/_/g, ' ')}
                                    </option>
                                  ))}
                                </select>
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  disabled={!selectedNext || updatingOrderId === ord.id}
                                  onClick={() => handleOrderStatusUpdate(ord)}
                                >
                                  {updatingOrderId === ord.id ? 'Saving…' : 'Apply'}
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeTab === 'customers' && (
        <div>
          <div className="filter-bar">
            <input
              className="input"
              style={{ maxWidth: 320 }}
              type="search"
              aria-label="Search customers"
              placeholder="Search customer name"
              value={customerSearch}
              onChange={(e) => setCustomerSearch(e.target.value)}
            />
            <span className="small muted">{customersData.total} total (emails masked)</span>
          </div>

          {loading && customersData.items.length === 0 ? (
            <div className="card spinner">Loading customers...</div>
          ) : customersData.items.length === 0 ? (
            <div className="card muted">No matching customers found.</div>
          ) : (
            <div className="card table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th>Email (masked)</th>
                    <th>Account</th>
                    <th>Orders</th>
                    <th>Joined</th>
                  </tr>
                </thead>
                <tbody>
                  {customersData.items.map((c) => (
                    <tr key={c.id}>
                      <td><strong>{c.full_name}</strong></td>
                      <td><code>{c.email_masked}</code></td>
                      <td>
                        <span className={`badge ${c.is_active ? 'badge-veg' : 'badge-nonveg'}`}>
                          {c.is_active ? 'Active' : 'Inactive'}
                        </span>
                      </td>
                      <td>{c.order_count}</td>
                      <td className="small muted">{new Date(c.created_at).toLocaleDateString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeTab === 'restaurants' && (
        <div>
          <div className="filter-bar">
            <input
              className="input"
              style={{ maxWidth: 320 }}
              type="search"
              aria-label="Search restaurants"
              placeholder="Search restaurant or cuisine"
              value={restaurantSearch}
              onChange={(e) => setRestaurantSearch(e.target.value)}
            />
            <div className="chip-row">
              <select
                className="select"
                aria-label="Filter restaurants by open status"
                value={restaurantOpenFilter}
                onChange={(e) => setRestaurantOpenFilter(e.target.value)}
              >
                <option value="">All Statuses</option>
                <option value="true">Open Only</option>
                <option value="false">Closed Only</option>
              </select>
              <span className="small muted">{restaurantsData.total} total</span>
            </div>
          </div>

          {loading && restaurantsData.items.length === 0 ? (
            <div className="card spinner">Loading restaurants...</div>
          ) : restaurantsData.items.length === 0 ? (
            <div className="card muted">No matching restaurants found.</div>
          ) : (
            <div className="card table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Restaurant</th>
                    <th>Cuisine</th>
                    <th>Status</th>
                    <th>Owner</th>
                    <th>Rating</th>
                    <th>Prep SLA</th>
                    <th>Menu</th>
                    <th>Orders</th>
                  </tr>
                </thead>
                <tbody>
                  {restaurantsData.items.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <strong>{r.name}</strong>
                        <div className="small muted">{r.address}</div>
                      </td>
                      <td>{r.cuisine_type}</td>
                      <td>
                        <span className={`badge ${r.is_open ? 'badge-veg' : 'badge-nonveg'}`}>
                          {r.is_open ? 'Open' : 'Closed'}
                        </span>
                      </td>
                      <td>
                        <span className={`badge ${r.owner_active ? 'badge-veg' : 'badge-nonveg'}`}>
                          {r.owner_active ? 'Active' : 'Disabled'}
                        </span>
                      </td>
                      <td>{Number(r.rating).toFixed(1)}</td>
                      <td>{r.prep_time_minutes} min</td>
                      <td>{r.menu_item_count}</td>
                      <td>{r.order_count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeTab === 'riders' && (
        <div>
          <div className="filter-bar">
            <input
              className="input"
              style={{ maxWidth: 320 }}
              type="search"
              aria-label="Search riders"
              placeholder="Search rider name or vehicle"
              value={riderSearch}
              onChange={(e) => setRiderSearch(e.target.value)}
            />
            <div className="chip-row">
              <select
                className="select"
                aria-label="Filter riders by availability"
                value={riderAvailFilter}
                onChange={(e) => setRiderAvailFilter(e.target.value)}
              >
                <option value="">All Availability</option>
                <option value="true">Available</option>
                <option value="false">Paused</option>
              </select>
              <label className="toggle-pill">
                <input
                  type="checkbox"
                  checked={riderOnlineOnly}
                  onChange={(e) => setRiderOnlineOnly(e.target.checked)}
                />
                Online only
              </label>
              <span className="small muted">{ridersData.total} total</span>
            </div>
          </div>

          {loading && ridersData.items.length === 0 ? (
            <div className="card spinner">Loading riders...</div>
          ) : ridersData.items.length === 0 ? (
            <div className="card muted">No matching riders found.</div>
          ) : (
            <div className="card table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Rider</th>
                    <th>Vehicle</th>
                    <th>Online</th>
                    <th>Availability</th>
                    <th>Capacity</th>
                    <th>Pending</th>
                    <th>Last GPS Ping</th>
                  </tr>
                </thead>
                <tbody>
                  {ridersData.items.map((rd) => (
                    <tr key={rd.id}>
                      <td>
                        <strong>{rd.full_name}</strong>
                        {!rd.is_active && (
                          <div className="small muted">Account inactive</div>
                        )}
                      </td>
                      <td>
                        {rd.vehicle_type}
                        {rd.license_plate ? (
                          <div className="small muted">{rd.license_plate}</div>
                        ) : null}
                      </td>
                      <td>
                        <span className={`badge ${rd.effective_online ? 'badge-veg' : 'badge-nonveg'}`}>
                          {rd.effective_online ? 'Online' : 'Offline'}
                        </span>
                      </td>
                      <td>
                        <span
                          className={`badge ${
                            rd.is_available ? 'badge-status-assigned' : 'badge-status-cancelled'
                          }`}
                        >
                          {rd.is_available ? 'Available' : 'Paused'}
                        </span>
                      </td>
                      <td>
                        {rd.active_order_count}/{rd.max_active_orders}
                      </td>
                      <td>{rd.pending_offer_count}</td>
                      <td className="small muted">
                        {rd.last_location_at ? formatLastPingAge(rd.last_location_at, nowTick) : 'Never'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
