import React from 'react';
import { useAuth } from '../context/AuthContext';

export default function Navbar({ tabs = [], activeTab, onTabChange, socketConnected }) {
  const { user, logout } = useAuth();

  return (
    <header className="navbar">
      <div className="brand">
        <div className="brand-badge">T</div>
        <span>Tomato Live</span>
      </div>

      <nav className="nav-links">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={`nav-tab ${activeTab === tab.id ? 'active' : ''}`}
            onClick={() => onTabChange(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      <div className="nav-right">
        <span className="small muted" title="Live Socket.IO status">
          <span className={`live-dot ${socketConnected ? '' : 'off'}`} />
          {socketConnected ? 'Live' : 'Offline'}
        </span>
        {user && (
          <>
            <span className="role-pill">{user.role}</span>
            <span className="small" style={{ fontWeight: 600 }}>
              {user.fullName}
            </span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={logout}>
              Logout
            </button>
          </>
        )}
      </div>
    </header>
  );
}
