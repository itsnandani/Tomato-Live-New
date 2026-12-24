import { io } from 'socket.io-client';
import { getToken } from './api';

const SOCKET_URL = (import.meta.env.VITE_SOCKET_URL || window.location.origin).replace(/\/+$/, '');

export function createAuthenticatedSocket() {
  const token = getToken();
  if (!token) return null;

  return io(SOCKET_URL, {
    auth: { token },
    transports: ['websocket', 'polling'],
  });
}
