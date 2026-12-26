const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');

export function getApiBase() {
  return API_BASE;
}

export function getToken() {
  return localStorage.getItem('tl_token');
}

export function setToken(token) {
  if (token) {
    localStorage.setItem('tl_token', token);
  } else {
    localStorage.removeItem('tl_token');
  }
}

export async function apiFetch(path, options = {}) {
  const token = getToken();
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.headers || {}),
  };

  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload?.error?.message || `Request failed (${response.status})`;
    const error = new Error(message);
    error.status = response.status;
    error.code = payload?.error?.code;
    throw error;
  }

  return payload;
}

export function formatINR(cents) {
  return `₹${(Number(cents || 0) / 100).toFixed(2)}`;
}
