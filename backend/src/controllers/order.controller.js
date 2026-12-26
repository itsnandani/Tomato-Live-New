const orderService = require('../services/order.service');
const dispatchService = require('../services/dispatch.service');
const dispatchQueue = require('../queues/dispatch.queue');
const socketManager = require('../sockets/socketManager');
const orderStream = require('../sockets/orderStream');
const asyncHandler = require('../middleware/asyncHandler');
const logger = require('../utils/logger');

const create = asyncHandler(async (req, res) => {
  const idempotencyKey = req.headers['idempotency-key'] || null;
  const { order, idempotentReplay } = await orderService.createOrder(
    req.user,
    req.body,
    idempotencyKey
  );

  if (!idempotentReplay) {
    socketManager.emitToRestaurant(order.restaurant_id, 'order:new', {
      orderId: order.id,
      orderNumber: order.order_number,
      status: order.status,
      totalCents: order.total_cents,
      itemCount: order.items.length,
    });

    // Enqueue order-created lifecycle job onto BullMQ (non-blocking graceful fallback)
    dispatchQueue.enqueueOrderCreated(order).catch((err) => {
      logger.warn('Failed to enqueue order-created job', {
        orderId: order.id,
        error: err.message,
      });
    });
  }

  res.status(idempotentReplay ? 200 : 201).json({
    success: true,
    idempotentReplay,
    data: order,
  });
});

const list = asyncHandler(async (req, res) => {
  const orders = await orderService.listOrdersForUser(req.user, req.query);
  res.json({ success: true, data: orders });
});

const getById = asyncHandler(async (req, res) => {
  const order = await orderService.getOrderById(req.params.id, req.user);
  res.json({ success: true, data: order });
});

const getHistory = asyncHandler(async (req, res) => {
  const history = await orderService.getOrderHistory(req.params.id, req.user);
  res.json({ success: true, data: history });
});

const trackOrderStream = asyncHandler(async (req, res) => {
  // Enforce existence (404) and ownership/role access (403) before opening SSE stream
  const order = await orderService.getOrderById(req.params.id, req.user);

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const snapshot = {
    orderId: order.id,
    orderNumber: order.order_number,
    status: order.status,
    paymentStatus: order.payment_status,
    riderId: order.rider_id || null,
    riderLocation:
      order.rider_id && order.rider_latitude != null && order.rider_longitude != null
        ? {
            latitude: order.rider_latitude,
            longitude: order.rider_longitude,
            recordedAt: order.rider_last_location_at,
          }
        : null,
    eta: order.eta || null,
    updatedAt: order.updated_at,
  };
  res.write(orderStream.formatSseEvent('snapshot', snapshot));

  const unsubscribe = orderStream.addSubscriber(order.id, res);
  const heartbeatMs = Number(process.env.SSE_HEARTBEAT_INTERVAL_MS || 15000);
  const heartbeatTimer = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    try {
      res.write(': heartbeat\n\n');
    } catch {
      cleanup();
    }
  }, Math.max(1000, heartbeatMs));
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeatTimer);
    unsubscribe();
  }

  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
});

async function applyOrderStatusUpdate(req) {
  const order = await orderService.updateOrderStatus(
    req.params.id,
    req.body.status,
    req.user,
    { note: req.body.note, reason: req.body.reason }
  );

  socketManager.emitToOrder(order.id, 'order:status_updated', {
    orderId: order.id,
    status: order.status,
    eta: order.eta,
    order,
  });
  socketManager.emitToRestaurant(order.restaurant_id, 'order:status_updated', {
    orderId: order.id,
    status: order.status,
  });

  // Automatically trigger dispatch engine when restaurant marks order READY_FOR_PICKUP
  let dispatchResult = null;
  if (order.status === 'READY_FOR_PICKUP' && !order.rider_id) {
    try {
      dispatchResult = await dispatchService.dispatchOrder(order.id);
    } catch (err) {
      logger.warn('Auto-dispatch failed after READY_FOR_PICKUP', {
        orderId: order.id,
        error: err.message,
      });
    }
  }

  return { order, dispatchResult };
}

const updateStatus = asyncHandler(async (req, res) => {
  const { order, dispatchResult } = await applyOrderStatusUpdate(req);
  res.json({
    success: true,
    data: order,
    ...(dispatchResult ? { dispatch: dispatchResult } : {}),
  });
});

const updateStatusContract = asyncHandler(async (req, res) => {
  const { order, dispatchResult } = await applyOrderStatusUpdate(req);
  res.json({
    id: order.id,
    status: order.status,
    order_number: order.order_number,
    rider_id: order.rider_id || null,
    updated_at: order.updated_at,
    order,
    ...(dispatchResult ? { dispatch: dispatchResult } : {}),
  });
});

module.exports = {
  create,
  list,
  getById,
  getHistory,
  trackOrderStream,
  updateStatus,
  updateStatusContract,
};
