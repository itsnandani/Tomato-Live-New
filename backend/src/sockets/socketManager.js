const { Server } = require('socket.io');
const { createAdapter } = require('@socket.io/redis-adapter');
const config = require('../config/env');
const { query } = require('../config/db');
const { createPubSubClients } = require('../config/redis');
const { resolveUserFromToken } = require('../middleware/auth');
const riderService = require('../services/rider.service');
const { calculateOrderEta } = require('../services/eta.service');
const { isValidCoordinates } = require('../utils/geo');
const orderStream = require('./orderStream');
const logger = require('../utils/logger');

let ioInstance = null;
let adapterClients = null;
let adapterAttachPromise = null;

function extractSocketToken(socket) {
  const authToken = socket.handshake?.auth?.token;
  if (authToken && typeof authToken === 'string') {
    return authToken.replace(/^Bearer\s+/i, '').trim();
  }
  const authHeader = socket.handshake?.headers?.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }
  return null;
}

async function canAccessOrder(orderId, user) {
  const res = await query(
    'SELECT id, customer_id, restaurant_id, rider_id FROM orders WHERE id = $1',
    [orderId]
  );
  if (res.rowCount === 0) return false;
  const order = res.rows[0];
  if (user.role === 'admin') return true;
  if (user.role === 'customer' && order.customer_id === user.customerId) return true;
  if (user.role === 'restaurant' && order.restaurant_id === user.restaurantId) return true;
  if (user.role === 'rider' && order.rider_id === user.riderId) return true;
  return false;
}

function initSocketServer(httpServer) {
  ioInstance = new Server(httpServer, {
    cors: {
      origin(origin, callback) {
        const normalized = origin ? origin.replace(/\/+$/, '') : '';
        if (!origin || config.corsOrigins.includes('*') || config.corsOrigins.includes(normalized)) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      credentials: true,
    },
    transports: ['websocket', 'polling'],
  });

  // Strict JWT authentication on handshake
  ioInstance.use(async (socket, next) => {
    try {
      const token = extractSocketToken(socket);
      if (!token) {
        return next(new Error('UNAUTHORIZED: Missing authentication token'));
      }
      const user = await resolveUserFromToken(token);
      socket.user = user;
      next();
    } catch (err) {
      next(new Error(`UNAUTHORIZED: ${err.message}`));
    }
  });

  ioInstance.on('connection', (socket) => {
    const { user } = socket;
    socket.join(`user:${user.id}`);

    if (user.role === 'rider' && user.riderId) {
      socket.join(`rider:${user.riderId}`);
    } else if (user.role === 'restaurant' && user.restaurantId) {
      socket.join(`restaurant:${user.restaurantId}`);
    }

    logger.debug('Socket connected', { socketId: socket.id, userId: user.id, role: user.role });

    socket.on('order:join', async (payload, ack) => {
      try {
        const orderId = typeof payload === 'string' ? payload : payload?.orderId;
        if (!orderId || typeof orderId !== 'string') {
          if (typeof ack === 'function') ack({ ok: false, error: 'orderId is required' });
          return;
        }

        const allowed = await canAccessOrder(orderId, user);
        if (!allowed) {
          socket.emit('error:unauthorized', { event: 'order:join', orderId });
          if (typeof ack === 'function') ack({ ok: false, error: 'Access denied to this order room' });
          return;
        }

        await socket.join(`order:${orderId}`);
        socket.emit('order:joined', { orderId });
        if (typeof ack === 'function') ack({ ok: true, orderId });
      } catch (err) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Failed to join order room' });
      }
    });

    socket.on('order:leave', async (payload) => {
      const orderId = typeof payload === 'string' ? payload : payload?.orderId;
      if (orderId) {
        await socket.leave(`order:${orderId}`);
      }
    });

    socket.on('rider:location_update', async (payload, ack) => {
      try {
        if (user.role !== 'rider' || !user.riderId) {
          if (typeof ack === 'function') ack({ ok: false, error: 'Only riders can push live GPS updates' });
          return;
        }
        const lat = Number(payload?.latitude);
        const lng = Number(payload?.longitude);
        if (!isValidCoordinates(lat, lng)) {
          if (typeof ack === 'function') ack({ ok: false, error: 'Invalid GPS coordinates' });
          return;
        }

        const updated = await riderService.updateRiderLocation(user.riderId, {
          latitude: lat,
          longitude: lng,
          heading: payload.heading ?? null,
          speedKmh: payload.speedKmh ?? null,
          accuracyMeters: payload.accuracyMeters ?? null,
        });

        broadcastRiderLocation(user.riderId, updated.rider, updated.activeOrders);
        if (typeof ack === 'function') ack({ ok: true, lastLocationAt: updated.rider.last_location_at });
      } catch (err) {
        if (typeof ack === 'function') ack({ ok: false, error: err.message });
      }
    });

    socket.on('disconnect', (reason) => {
      logger.debug('Socket disconnected', { socketId: socket.id, userId: user.id, reason });
    });
  });

  return ioInstance;
}

function getIO() {
  return ioInstance;
}

function emitToOrder(orderId, event, payload) {
  if (!orderId) return;
  if (ioInstance) {
    ioInstance.to(`order:${orderId}`).emit(event, payload);
  }
  orderStream.publishOrderEvent(orderId, event, payload);
}

function emitToRider(riderId, event, payload) {
  if (ioInstance && riderId) {
    ioInstance.to(`rider:${riderId}`).emit(event, payload);
  }
}

function emitToRestaurant(restaurantId, event, payload) {
  if (ioInstance && restaurantId) {
    ioInstance.to(`restaurant:${restaurantId}`).emit(event, payload);
  }
}

function broadcastRiderLocation(riderId, rider, activeOrders = []) {
  for (const order of activeOrders) {
    const eta = calculateOrderEta(order, null, rider);
    emitToOrder(order.id, 'order:rider_location', {
      orderId: order.id,
      riderId,
      latitude: rider.current_latitude,
      longitude: rider.current_longitude,
      recordedAt: rider.last_location_at,
    });
    emitToOrder(order.id, 'order:eta_updated', {
      orderId: order.id,
      eta,
    });
  }
}

async function attachRedisAdapter({ clientsFactory = createPubSubClients } = {}) {
  if (!ioInstance) return false;
  if (adapterClients) return true;
  if (adapterAttachPromise) return adapterAttachPromise;

  adapterAttachPromise = (async () => {
    const clients = await clientsFactory('socket-io-adapter');
    if (!clients) return false;
    ioInstance.adapter(createAdapter(clients.pub, clients.sub));
    adapterClients = clients;
    logger.info('Socket.IO Redis adapter attached');
    return true;
  })()
    .catch((err) => {
      logger.warn('Failed to attach Socket.IO Redis adapter; using in-memory adapter', {
        error: err.message,
      });
      return false;
    })
    .finally(() => {
      adapterAttachPromise = null;
    });

  return adapterAttachPromise;
}

function isRedisAdapterAttached() {
  return Boolean(adapterClients);
}

async function closeSocketServer() {
  orderStream.closeAllStreams();
  await orderStream.closeRedisPubSub();
  if (adapterClients) {
    const { pub, sub } = adapterClients;
    adapterClients = null;
    try { await sub.quit(); } catch { sub.disconnect(); }
    try { await pub.quit(); } catch { pub.disconnect(); }
  }
  if (ioInstance) {
    await new Promise((resolve) => ioInstance.close(resolve));
    ioInstance = null;
  }
}

module.exports = {
  initSocketServer,
  attachRedisAdapter,
  isRedisAdapterAttached,
  getIO,
  emitToOrder,
  emitToRider,
  emitToRestaurant,
  broadcastRiderLocation,
  closeSocketServer,
};
