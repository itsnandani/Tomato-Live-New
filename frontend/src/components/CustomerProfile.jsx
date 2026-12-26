import React, { useEffect, useState, useCallback } from 'react';
import { apiFetch, formatINR } from '../services/api';
import { useAuth } from '../context/AuthContext';

export default function CustomerProfile() {
  const { refreshProfile } = useAuth();
  const [profile, setProfile] = useState(null);
  const [form, setForm] = useState({
    fullName: '',
    phone: '',
    defaultAddress: '',
    latitude: '',
    longitude: '',
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/customers/me');
      setProfile(res.data);
      setForm({
        fullName: res.data.fullName || '',
        phone: res.data.phone || '',
        defaultAddress: res.data.defaultAddress || '',
        latitude: res.data.latitude != null ? String(res.data.latitude) : '',
        longitude: res.data.longitude != null ? String(res.data.longitude) : '',
      });
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleSave = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    setSuccess('');

    try {
      const body = {
        fullName: form.fullName,
        phone: form.phone,
        defaultAddress: form.defaultAddress || null,
        latitude: form.latitude === '' ? null : Number(form.latitude),
        longitude: form.longitude === '' ? null : Number(form.longitude),
      };
      const res = await apiFetch('/api/customers/me', {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
      setProfile(res.data);
      setSuccess('Profile and default delivery address saved!');
      await refreshProfile();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="card spinner">Loading your profile...</div>;

  return (
    <div className="grid-2">
      <div className="card">
        <h2 className="section-title" style={{ marginBottom: '0.5rem' }}>
          Your Profile &amp; Address
        </h2>
        <p className="muted small" style={{ marginBottom: '1rem' }}>
          Updates sync directly with checkout defaults in PostgreSQL.
        </p>

        {error && <div className="alert alert-error">{error}</div>}
        {success && <div className="alert alert-success">{success}</div>}

        <form onSubmit={handleSave}>
          <div className="field">
            <label htmlFor="profile-email">Email</label>
            <input id="profile-email" name="email" className="input" value={profile?.email || ''} disabled />
          </div>
          <div className="field">
            <label htmlFor="profile-full-name">Full Name</label>
            <input
              id="profile-full-name"
              name="fullName"
              autoComplete="name"
              className="input"
              required
              minLength={2}
              value={form.fullName}
              onChange={(e) => setForm({ ...form, fullName: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="profile-phone">Phone</label>
            <input
              id="profile-phone"
              name="phone"
              autoComplete="tel"
              className="input"
              value={form.phone}
              onChange={(e) => setForm({ ...form, phone: e.target.value })}
              placeholder="+919876543210"
            />
          </div>
          <div className="field">
            <label htmlFor="profile-default-address">Default Delivery Address</label>
            <input
              id="profile-default-address"
              name="defaultAddress"
              autoComplete="street-address"
              className="input"
              value={form.defaultAddress}
              onChange={(e) => setForm({ ...form, defaultAddress: e.target.value })}
              placeholder="42 Indiranagar 100ft Rd, Bengaluru"
            />
          </div>
          <div className="form-row">
            <div className="field">
              <label htmlFor="profile-latitude">Latitude</label>
              <input
                id="profile-latitude"
                name="latitude"
                className="input"
                type="number"
                step="any"
                min="-90"
                max="90"
                value={form.latitude}
                onChange={(e) => setForm({ ...form, latitude: e.target.value })}
              />
            </div>
            <div className="field">
              <label htmlFor="profile-longitude">Longitude</label>
              <input
                id="profile-longitude"
                name="longitude"
                className="input"
                type="number"
                step="any"
                min="-180"
                max="180"
                value={form.longitude}
                onChange={(e) => setForm({ ...form, longitude: e.target.value })}
              />
            </div>
          </div>
          <button type="submit" className="btn btn-primary btn-block" disabled={saving}>
            {saving ? 'Saving...' : 'Save Changes'}
          </button>
        </form>
      </div>

      <div className="card">
        <h3 className="section-title" style={{ marginBottom: '0.75rem' }}>
          Account Summary
        </h3>
        <div className="summary-row">
          <span className="muted">Role</span>
          <strong style={{ textTransform: 'capitalize' }}>{profile?.role}</strong>
        </div>
        <div className="summary-row">
          <span className="muted">Total Orders</span>
          <strong>{profile?.totalOrders ?? 0}</strong>
        </div>
        <div className="summary-row">
          <span className="muted">Total Spent (excl. cancelled)</span>
          <strong>{formatINR(profile?.totalSpentCents ?? 0)}</strong>
        </div>
        <div className="summary-row">
          <span className="muted">Member Since</span>
          <strong>
            {profile?.createdAt ? new Date(profile.createdAt).toLocaleDateString() : '—'}
          </strong>
        </div>
      </div>
    </div>
  );
}
