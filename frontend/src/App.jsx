import React, { useState, useEffect } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { useSocket } from './hooks/useSocket';
import Navbar from './components/Navbar';
import AuthPage from './pages/AuthPage';
import CustomerDashboard from './pages/CustomerDashboard';
import RestaurantDashboard from './pages/RestaurantDashboard';
import RiderDashboard from './pages/RiderDashboard';
import AdminDashboard from './pages/AdminDashboard';

const TABS_BY_ROLE = {
  customer: [
    { id: 'browse', label: 'Restaurants' },
    { id: 'orders', label: 'My Orders & Tracking' },
    { id: 'support', label: 'AI Support' },
    { id: 'profile', label: 'Profile' },
  ],
  restaurant: [
    { id: 'orders', label: 'Orders Queue' },
    { id: 'menu', label: 'Menu Management' },
    { id: 'profile', label: 'Restaurant Profile' },
  ],
  rider: [{ id: 'rider', label: 'Deliveries & Offers' }],
  admin: [
    { id: 'overview', label: 'Overview' },
    { id: 'orders', label: 'Orders' },
    { id: 'customers', label: 'Customers' },
    { id: 'restaurants', label: 'Restaurants' },
    { id: 'riders', label: 'Riders' },
  ],
};

function AppContent() {
  const { user, loading } = useAuth();
  const { socket, connected } = useSocket(Boolean(user));
  const [activeTab, setActiveTab] = useState('browse');

  useEffect(() => {
    if (!user) return;
    const defaultTab = TABS_BY_ROLE[user.role]?.[0]?.id || 'browse';
    setActiveTab(defaultTab);
  }, [user]);

  if (loading) {
    return (
      <div className="auth-wrapper">
        <div className="spinner">Loading Tomato Live...</div>
      </div>
    );
  }

  if (!user) {
    return <AuthPage />;
  }

  return (
    <div className="app-shell">
      <Navbar
        tabs={TABS_BY_ROLE[user.role] || []}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        socketConnected={connected}
      />
      <main className="container">
        {user.role === 'customer' && (
          <CustomerDashboard activeTab={activeTab} setActiveTab={setActiveTab} socket={socket} />
        )}
        {user.role === 'restaurant' && (
          <RestaurantDashboard activeTab={activeTab} socket={socket} />
        )}
        {user.role === 'rider' && <RiderDashboard socket={socket} />}
        {user.role === 'admin' && (
          <AdminDashboard activeTab={activeTab} setActiveTab={setActiveTab} socket={socket} />
        )}
      </main>
    </div>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <AppContent />
    </AuthProvider>
  );
}
