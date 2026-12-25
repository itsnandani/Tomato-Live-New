import React, { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { authHeroImg } from '../services/cuisineMedia';

export default function AuthPage() {
  const { login, register } = useAuth();
  const [mode, setMode] = useState('login');
  const [role, setRole] = useState('customer');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const [form, setForm] = useState({
    email: '',
    password: '',
    fullName: '',
    phone: '',
    defaultAddress: '42 Indiranagar 100ft Rd, Bengaluru',
    restaurantName: '',
    cuisineType: 'Indian',
    address: '18 CMH Road, Indiranagar, Bengaluru',
    latitude: '12.9784',
    longitude: '77.6408',
    prepTimeMinutes: '20',
    vehicleType: 'bike',
    licensePlate: 'KA-01-TL-9999',
  });

  const update = (k, v) => setForm((prev) => ({ ...prev, [k]: v }));

  const switchMode = (nextMode) => {
    setMode(nextMode);
    setError('');
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);

    try {
      if (mode === 'login') {
        await login(form.email, form.password);
      } else if (role === 'customer') {
        await register('customer', {
          email: form.email,
          password: form.password,
          fullName: form.fullName,
          phone: form.phone || undefined,
          defaultAddress: form.defaultAddress || undefined,
          latitude: Number(form.latitude),
          longitude: Number(form.longitude),
        });
      } else if (role === 'restaurant') {
        await register('restaurant', {
          email: form.email,
          password: form.password,
          fullName: form.fullName,
          phone: form.phone || undefined,
          restaurantName: form.restaurantName,
          cuisineType: form.cuisineType,
          address: form.address,
          latitude: Number(form.latitude),
          longitude: Number(form.longitude),
          prepTimeMinutes: Number(form.prepTimeMinutes || 20),
        });
      } else {
        await register('rider', {
          email: form.email,
          password: form.password,
          fullName: form.fullName,
          phone: form.phone || undefined,
          vehicleType: form.vehicleType,
          licensePlate: form.licensePlate || undefined,
        });
      }
    } catch (err) {
      setError(err.message || 'Unable to complete authentication. Please check your details.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-wrapper">
      <div className="auth-split">
        {/* Visual Brand Panel */}
        <div className="auth-visual">
          <img src={authHeroImg} alt="Fresh food delivered hot by Tomato Live" />
          <div className="auth-visual-overlay">
            <h1>Fresh food, tracked live to your door.</h1>
            <p>
              Order from top local kitchens with instant dispatch, live rider GPS updates, and
              grounded AI order support.
            </p>
            <div className="auth-highlights">
              <span className="auth-chip">⚡ Live Dispatch</span>
              <span className="auth-chip">📍 Real-Time GPS</span>
              <span className="auth-chip">🛡️ Verified Payments</span>
            </div>
          </div>
        </div>

        {/* Form Panel */}
        <div className="card auth-card">
          <div className="brand" style={{ justifyContent: 'center', marginBottom: '0.45rem' }}>
            <div className="brand-badge">T</div>
            <span style={{ fontSize: '1.5rem' }}>Tomato Live</span>
          </div>
          <p className="muted small" style={{ textAlign: 'center', marginBottom: '1.35rem' }}>
            {mode === 'login'
              ? 'Welcome back — sign in to continue'
              : 'Create your Tomato Live account'}
          </p>

          <div className="segmented">
            <button
              type="button"
              className={mode === 'login' ? 'active' : ''}
              onClick={() => switchMode('login')}
            >
              Sign In
            </button>
            <button
              type="button"
              className={mode === 'register' ? 'active' : ''}
              onClick={() => switchMode('register')}
            >
              Create Account
            </button>
          </div>

          {mode === 'register' && (
            <div className="segmented">
              {['customer', 'restaurant', 'rider'].map((r) => (
                <button
                  key={r}
                  type="button"
                  className={role === r ? 'active' : ''}
                  onClick={() => {
                    setRole(r);
                    setError('');
                  }}
                >
                  {r.charAt(0).toUpperCase() + r.slice(1)}
                </button>
              ))}
            </div>
          )}

          {error && (
            <div className="alert alert-error" role="alert">
              <span aria-hidden="true">⚠</span>
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleSubmit}>
            {mode === 'register' && (
              <div className="field">
                <label>Full Name</label>
                <input
                  className="input"
                  required
                  value={form.fullName}
                  onChange={(e) => update('fullName', e.target.value)}
                  placeholder="Aarav Sharma"
                />
              </div>
            )}

            <div className="field">
              <label>Email</label>
              <input
                className="input"
                type="email"
                required
                value={form.email}
                onChange={(e) => update('email', e.target.value)}
                placeholder="you@tomatolive.dev"
              />
            </div>

            <div className="field">
              <label>Password</label>
              <input
                className="input"
                type="password"
                required
                minLength={mode === 'register' ? 8 : 1}
                value={form.password}
                onChange={(e) => update('password', e.target.value)}
                placeholder={mode === 'register' ? 'Minimum 8 characters' : 'Your password'}
              />
            </div>

            {mode === 'register' && (
              <div className="field">
                <label>Phone (optional)</label>
                <input
                  className="input"
                  value={form.phone}
                  onChange={(e) => update('phone', e.target.value)}
                  placeholder="+919876543210"
                />
              </div>
            )}

            {mode === 'register' && role === 'customer' && (
              <div className="field">
                <label>Default Delivery Address</label>
                <input
                  className="input"
                  value={form.defaultAddress}
                  onChange={(e) => update('defaultAddress', e.target.value)}
                />
              </div>
            )}

            {mode === 'register' && role === 'restaurant' && (
              <>
                <div className="field">
                  <label>Restaurant Name</label>
                  <input
                    className="input"
                    required
                    value={form.restaurantName}
                    onChange={(e) => update('restaurantName', e.target.value)}
                    placeholder="Spice Garden Kitchen"
                  />
                </div>
                <div className="form-row">
                  <div className="field">
                    <label>Cuisine</label>
                    <input
                      className="input"
                      value={form.cuisineType}
                      onChange={(e) => update('cuisineType', e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>Prep Time (min)</label>
                    <input
                      className="input"
                      type="number"
                      min="5"
                      max="180"
                      value={form.prepTimeMinutes}
                      onChange={(e) => update('prepTimeMinutes', e.target.value)}
                    />
                  </div>
                </div>
                <div className="field">
                  <label>Restaurant Address</label>
                  <input
                    className="input"
                    required
                    value={form.address}
                    onChange={(e) => update('address', e.target.value)}
                  />
                </div>
              </>
            )}

            {mode === 'register' && (role === 'customer' || role === 'restaurant') && (
              <div className="form-row">
                <div className="field">
                  <label>Latitude</label>
                  <input
                    className="input"
                    type="number"
                    step="any"
                    required
                    value={form.latitude}
                    onChange={(e) => update('latitude', e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Longitude</label>
                  <input
                    className="input"
                    type="number"
                    step="any"
                    required
                    value={form.longitude}
                    onChange={(e) => update('longitude', e.target.value)}
                  />
                </div>
              </div>
            )}

            {mode === 'register' && role === 'rider' && (
              <div className="form-row">
                <div className="field">
                  <label>Vehicle Type</label>
                  <select
                    className="select"
                    value={form.vehicleType}
                    onChange={(e) => update('vehicleType', e.target.value)}
                  >
                    <option value="bicycle">Bicycle</option>
                    <option value="scooter">Scooter</option>
                    <option value="bike">Bike</option>
                    <option value="car">Car</option>
                  </select>
                </div>
                <div className="field">
                  <label>License Plate</label>
                  <input
                    className="input"
                    value={form.licensePlate}
                    onChange={(e) => update('licensePlate', e.target.value)}
                  />
                </div>
              </div>
            )}

            <button type="submit" className="btn btn-primary btn-block" disabled={submitting}>
              {submitting ? 'Please wait...' : mode === 'login' ? 'Sign In' : `Register as ${role}`}
            </button>
          </form>

          <div className="divider" />
          <div className="demo-hint">
            Demo password: <code>DemoPass@123</code>
            <br />
            <code>customer@tomatolive.dev</code> · <code>spicegarden@tomatolive.dev</code> ·{' '}
            <code>rider1@tomatolive.dev</code>
          </div>
        </div>
      </div>
    </div>
  );
}
