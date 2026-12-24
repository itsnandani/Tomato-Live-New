import React, { useEffect, useState, useCallback } from 'react';
import { apiFetch, formatINR } from '../services/api';

const NEXT_ACTION = {
  PLACED: { status: 'CONFIRMED', label: 'Confirm Order' },
  CONFIRMED: { status: 'PREPARING', label: 'Start Preparing' },
  PREPARING: { status: 'READY_FOR_PICKUP', label: 'Mark Ready & Dispatch' },
};

export default function RestaurantDashboard({ activeTab, socket }) {
  const [restaurant, setRestaurant] = useState(null);
  const [orders, setOrders] = useState([]);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [profileForm, setProfileForm] = useState({
    name: '',
    description: '',
    cuisineType: '',
    address: '',
    prepTimeMinutes: 20,
  });
  const [savingProfile, setSavingProfile] = useState(false);
  const [newItem, setNewItem] = useState({
    name: '',
    description: '',
    category: 'Mains',
    priceRupees: '',
    isVeg: true,
  });

  const loadData = useCallback(async () => {
    try {
      const [restRes, ordRes] = await Promise.all([
        apiFetch('/api/restaurants/me/profile'),
        apiFetch('/api/orders'),
      ]);
      setRestaurant(restRes.data);
      setProfileForm({
        name: restRes.data.name || '',
        description: restRes.data.description || '',
        cuisineType: restRes.data.cuisine_type || '',
        address: restRes.data.address || '',
        prepTimeMinutes: restRes.data.prep_time_minutes ?? 20,
      });
      setOrders(ordRes.data);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (!socket) return undefined;
    const refresh = () => loadData();
    socket.on('connect', refresh);
    socket.on('order:new', refresh);
    socket.on('order:status_updated', refresh);
    socket.on('dispatch:assigned', refresh);
    return () => {
      socket.off('connect', refresh);
      socket.off('order:new', refresh);
      socket.off('order:status_updated', refresh);
      socket.off('dispatch:assigned', refresh);
    };
  }, [socket, loadData]);

  const toggleOpen = async () => {
    setError('');
    try {
      await apiFetch('/api/restaurants/me/status', {
        method: 'PATCH',
        body: JSON.stringify({ isOpen: !restaurant.is_open }),
      });
      await loadData();
    } catch (err) {
      setError(err.message);
    }
  };

  const advanceOrder = async (orderId, nextStatus) => {
    setError('');
    setMsg('');
    try {
      const res = await apiFetch(`/api/orders/${orderId}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: nextStatus }),
      });
      if (res.dispatch) {
        setMsg(`Order marked ${nextStatus}. Dispatch status: ${res.dispatch.status}`);
      } else {
        setMsg(`Order updated to ${nextStatus}`);
      }
      await loadData();
    } catch (err) {
      setError(err.message);
    }
  };

  const triggerRedispatch = async (orderId) => {
    setError('');
    setMsg('');
    try {
      const res = await apiFetch(`/api/dispatch/orders/${orderId}/trigger`, { method: 'POST' });
      setMsg(`Dispatch result: ${res.data.status}`);
      await loadData();
    } catch (err) {
      setError(err.message);
    }
  };

  const addMenuItem = async (e) => {
    e.preventDefault();
    setError('');
    setMsg('');
    try {
      await apiFetch('/api/restaurants/me/menu', {
        method: 'POST',
        body: JSON.stringify({
          name: newItem.name,
          description: newItem.description,
          category: newItem.category,
          priceCents: Math.round(Number(newItem.priceRupees) * 100),
          isVeg: newItem.isVeg,
        }),
      });
      setNewItem({ name: '', description: '', category: 'Mains', priceRupees: '', isVeg: true });
      setMsg('Menu item added!');
      await loadData();
    } catch (err) {
      setError(err.message);
    }
  };

  const toggleItemAvailability = async (item) => {
    try {
      await apiFetch(`/api/restaurants/me/menu/${item.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isAvailable: !item.is_available }),
      });
      await loadData();
    } catch (err) {
      setError(err.message);
    }
  };

  const deleteItem = async (itemId) => {
    if (!window.confirm('Delete this menu item?')) return;
    try {
      await apiFetch(`/api/restaurants/me/menu/${itemId}`, { method: 'DELETE' });
      await loadData();
    } catch (err) {
      setError(err.message);
    }
  };

  const saveProfile = async (e) => {
    e.preventDefault();
    setSavingProfile(true);
    setError('');
    setMsg('');
    try {
      await apiFetch('/api/restaurants/me/profile', {
        method: 'PATCH',
        body: JSON.stringify({
          name: profileForm.name,
          description: profileForm.description,
          cuisineType: profileForm.cuisineType,
          address: profileForm.address,
          prepTimeMinutes: Number(profileForm.prepTimeMinutes),
        }),
      });
      setMsg('Restaurant profile updated!');
      await loadData();
    } catch (err) {
      setError(err.message);
    } finally {
      setSavingProfile(false);
    }
  };

  if (!restaurant) return <div className="card spinner">Loading restaurant dashboard...</div>;

  return (
    <div>
      <div className="card" style={{ marginBottom: '1.25rem' }}>
        <div className="section-header" style={{ marginBottom: 0 }}>
          <div>
            <h2 className="section-title">{restaurant.name}</h2>
            <p className="muted small">
              {restaurant.cuisine_type} · {restaurant.address}
            </p>
          </div>
          <div className="chip-row">
            <span className={`badge ${restaurant.is_open ? 'badge-veg' : 'badge-nonveg'}`}>
              {restaurant.is_open ? 'Open for Orders' : 'Closed'}
            </span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={toggleOpen}>
              Toggle {restaurant.is_open ? 'Closed' : 'Open'}
            </button>
          </div>
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {msg && <div className="alert alert-success">{msg}</div>}

      {activeTab === 'profile' ? (
        <div className="card" style={{ maxWidth: 640 }}>
          <h3 className="section-title" style={{ marginBottom: '0.75rem' }}>
            Edit Restaurant Profile
          </h3>
          <form onSubmit={saveProfile}>
            <div className="field">
              <label>Restaurant Name</label>
              <input
                className="input"
                required
                minLength={2}
                value={profileForm.name}
                onChange={(e) => setProfileForm({ ...profileForm, name: e.target.value })}
              />
            </div>
            <div className="form-row">
              <div className="field">
                <label>Cuisine Type</label>
                <input
                  className="input"
                  required
                  value={profileForm.cuisineType}
                  onChange={(e) => setProfileForm({ ...profileForm, cuisineType: e.target.value })}
                />
              </div>
              <div className="field">
                <label>Avg Prep Time (min)</label>
                <input
                  className="input"
                  type="number"
                  min={5}
                  max={180}
                  required
                  value={profileForm.prepTimeMinutes}
                  onChange={(e) =>
                    setProfileForm({ ...profileForm, prepTimeMinutes: e.target.value })
                  }
                />
              </div>
            </div>
            <div className="field">
              <label>Address</label>
              <input
                className="input"
                required
                minLength={5}
                value={profileForm.address}
                onChange={(e) => setProfileForm({ ...profileForm, address: e.target.value })}
              />
            </div>
            <div className="field">
              <label>Description</label>
              <textarea
                className="textarea"
                rows={3}
                value={profileForm.description}
                onChange={(e) => setProfileForm({ ...profileForm, description: e.target.value })}
              />
            </div>
            <button type="submit" className="btn btn-primary btn-block" disabled={savingProfile}>
              {savingProfile ? 'Saving...' : 'Save Restaurant Profile'}
            </button>
          </form>
        </div>
      ) : activeTab === 'menu' ? (
        <div className="grid-2">
          <div className="card">
            <h3 className="section-title" style={{ marginBottom: '0.75rem' }}>
              Add Menu Item
            </h3>
            <form onSubmit={addMenuItem}>
              <div className="field">
                <label>Item Name</label>
                <input
                  className="input"
                  required
                  value={newItem.name}
                  onChange={(e) => setNewItem({ ...newItem, name: e.target.value })}
                />
              </div>
              <div className="form-row">
                <div className="field">
                  <label>Category</label>
                  <input
                    className="input"
                    value={newItem.category}
                    onChange={(e) => setNewItem({ ...newItem, category: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label>Price (₹)</label>
                  <input
                    className="input"
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    value={newItem.priceRupees}
                    onChange={(e) => setNewItem({ ...newItem, priceRupees: e.target.value })}
                  />
                </div>
              </div>
              <div className="field">
                <label>Description</label>
                <input
                  className="input"
                  value={newItem.description}
                  onChange={(e) => setNewItem({ ...newItem, description: e.target.value })}
                />
              </div>
              <div className="field" style={{ flexDirection: 'row', alignItems: 'center' }}>
                <input
                  id="isVeg"
                  type="checkbox"
                  checked={newItem.isVeg}
                  onChange={(e) => setNewItem({ ...newItem, isVeg: e.target.checked })}
                />
                <label htmlFor="isVeg">Vegetarian item</label>
              </div>
              <button type="submit" className="btn btn-primary btn-block">
                Add Item
              </button>
            </form>
          </div>

          <div className="card">
            <h3 className="section-title" style={{ marginBottom: '0.75rem' }}>
              Current Menu ({restaurant.menuItems?.length || 0})
            </h3>
            {restaurant.menuItems?.map((item) => (
              <div key={item.id} className="menu-item">
                <div>
                  <strong>{item.name}</strong>{' '}
                  <span className={`badge ${item.is_veg ? 'badge-veg' : 'badge-nonveg'}`}>
                    {item.is_veg ? 'Veg' : 'Non-Veg'}
                  </span>
                  <div className="small muted">
                    {item.category} · {formatINR(item.price_cents)}
                  </div>
                </div>
                <div className="chip-row">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => toggleItemAvailability(item)}
                  >
                    {item.is_available ? 'Disable' : 'Enable'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => deleteItem(item.id)}
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div>
          <div className="section-header">
            <h3 className="section-title">Live Orders Queue ({orders.length})</h3>
            <button type="button" className="btn btn-secondary btn-sm" onClick={loadData}>
              Refresh
            </button>
          </div>
          {orders.length === 0 ? (
            <div className="card muted">No orders received yet.</div>
          ) : (
            <div className="grid-2">
              {orders.map((order) => {
                const action = NEXT_ACTION[order.status];
                return (
                  <div key={order.id} className="card">
                    <div className="section-header" style={{ marginBottom: '0.4rem' }}>
                      <strong>{order.order_number}</strong>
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
                      Customer: {order.customer_name} · Rider: {order.rider_name || 'Unassigned'}
                    </p>
                    <p className="small" style={{ margin: '0.4rem 0' }}>
                      {order.items?.map((i) => `${i.quantity}× ${i.item_name}`).join(', ')}
                    </p>
                    <p className="small" style={{ fontWeight: 700, marginBottom: '0.75rem' }}>
                      Total: {formatINR(order.total_cents)}
                    </p>
                    <div className="chip-row">
                      {action && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => advanceOrder(order.id, action.status)}
                        >
                          {action.label}
                        </button>
                      )}
                      {['PLACED', 'CONFIRMED', 'PREPARING'].includes(order.status) && (
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() => advanceOrder(order.id, 'CANCELLED')}
                        >
                          Cancel
                        </button>
                      )}
                      {order.status === 'READY_FOR_PICKUP' && !order.rider_id && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => triggerRedispatch(order.id)}
                        >
                          Find Rider
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
