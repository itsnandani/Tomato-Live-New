const config = require('../config/env');
const { query, withTransaction } = require('../config/db');
const { haversineDistanceKm } = require('../utils/geo');
const { badRequest, notFound, forbidden, conflict } = require('../utils/errors');
const logger = require('../utils/logger');
const { fetchOrderFull } = require('./order.service');

// Optional hooks wired at startup to avoid circular requires
let queueHooks = {
  scheduleOfferTimeout: async () => null,
  cancelOfferTimeout: async () => null,
  scheduleReassign: async () => null,
};

let socketHooks = {
  emitToRider: () => {},
  emitToOrder: () => {},
  emitToRestaurant: () => {},
};

function configureDispatchHooks({ queue, socket }) {
  if (queue) queueHooks = { ...queueHooks, ...queue };
  if (socket) socketHooks = { ...socketHooks, ...socket };
}

/**
 * Find the nearest eligible rider for a restaurant location, excluding riders
 * who already rejected or expired on this order.
 */
async function findNearestEligibleRider(client, restaurantLat, restaurantLng, orderId) {
  const thresholdSeconds = config.dispatch.riderOfflineThresholdSeconds;
  const maxRadiusKm = config.dispatch.maxSearchRadiusKm;

  const ridersRes = await client.query(
    `SELECT rd.id, rd.user_id, rd.current_latitude, rd.current_longitude,
            rd.active_order_count, rd.max_active_orders, rd.vehicle_type,
            rd.last_location_at, u.full_name
     FROM riders rd
     JOIN users u ON u.id = rd.user_id
     WHERE rd.is_online = TRUE
       AND rd.is_available = TRUE
       AND rd.active_order_count < rd.max_active_orders
       AND rd.current_latitude IS NOT NULL
       AND rd.current_longitude IS NOT NULL
       AND rd.last_location_at >= NOW() - make_interval(secs => $1)
       AND NOT EXISTS (
         SELECT 1 FROM dispatch_offers dof
         WHERE dof.order_id = $2
           AND dof.rider_id = rd.id
           AND dof.status IN ('REJECTED', 'EXPIRED', 'PENDING')
       )
     FOR UPDATE OF rd SKIP LOCKED`,
    [thresholdSeconds, orderId]
  );

  if (ridersRes.rowCount === 0) return null;

  const candidates = ridersRes.rows
    .map((r) => ({
      ...r,
      distanceKm: haversineDistanceKm(
        Number(restaurantLat),
        Number(restaurantLng),
        Number(r.current_latitude),
        Number(r.current_longitude)
      ),
    }))
    .filter((r) => r.distanceKm <= maxRadiusKm)
    .sort((a, b) => {
      if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
      return a.active_order_count - b.active_order_count;
    });

  return candidates[0] || null;
}

/**
 * Create a 30-second dispatch offer for the nearest eligible rider.
 * Fully transactional and safe against duplicate concurrent offers.
 */
async function dispatchOrder(orderId) {
  const outcome = await withTransaction(async (client) => {
    const orderRes = await client.query(
      `SELECT o.*, r.latitude AS restaurant_latitude, r.longitude AS restaurant_longitude, r.name AS restaurant_name
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1
       FOR UPDATE OF o`,
      [orderId]
    );

    if (orderRes.rowCount === 0) {
      throw notFound('Order not found');
    }

    const order = orderRes.rows[0];

    if (order.rider_id) {
      return { status: 'ALREADY_ASSIGNED', orderId, riderId: order.rider_id };
    }
    if (!['READY_FOR_PICKUP', 'DISPATCHING'].includes(order.status)) {
      return { status: 'NOT_DISPATCHABLE', orderId, orderStatus: order.status };
    }

    // Check for existing active PENDING offer
    const pendingRes = await client.query(
      `SELECT * FROM dispatch_offers
       WHERE order_id = $1 AND status = 'PENDING'
       FOR UPDATE`,
      [orderId]
    );

    if (pendingRes.rowCount > 0) {
      const pending = pendingRes.rows[0];
      if (new Date(pending.expires_at).getTime() > Date.now()) {
        return { status: 'OFFER_ALREADY_PENDING', offer: pending };
      }
      // Expired inline before worker ran — expire it right here
      await client.query(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
        [pending.id]
      );
    }

    // Move order into DISPATCHING state if still READY_FOR_PICKUP
    if (order.status === 'READY_FOR_PICKUP') {
      await client.query(
        `UPDATE orders SET status = 'DISPATCHING', version = version + 1 WHERE id = $1`,
        [orderId]
      );
      await client.query(
        `INSERT INTO order_history (order_id, from_status, to_status, changed_by_role, note)
         VALUES ($1, 'READY_FOR_PICKUP', 'DISPATCHING', 'system', 'Searching for nearest eligible rider')`,
        [orderId]
      );
    }

    const candidate = await findNearestEligibleRider(
      client,
      order.restaurant_latitude,
      order.restaurant_longitude,
      orderId
    );

    if (!candidate) {
      // No eligible rider right now — revert to READY_FOR_PICKUP so future retries can pick it up
      await client.query(
        `UPDATE orders SET status = 'READY_FOR_PICKUP', version = version + 1 WHERE id = $1`,
        [orderId]
      );
      await client.query(
        `INSERT INTO order_history (order_id, from_status, to_status, changed_by_role, note)
         VALUES ($1, 'DISPATCHING', 'READY_FOR_PICKUP', 'system', 'No eligible riders available within search radius')`,
        [orderId]
      );
      return { status: 'NO_RIDERS_AVAILABLE', orderId };
    }

    const attemptRes = await client.query(
      'SELECT COALESCE(MAX(attempt_number), 0)::int + 1 AS next_attempt FROM dispatch_offers WHERE order_id = $1',
      [orderId]
    );
    const attemptNumber = attemptRes.rows[0].next_attempt;
    const ttlSeconds = config.dispatch.offerTtlSeconds;

    const offerRes = await client.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, attempt_number, distance_km, status, expires_at)
       VALUES ($1, $2, $3, $4, 'PENDING', NOW() + make_interval(secs => $5))
       RETURNING *`,
      [orderId, candidate.id, attemptNumber, candidate.distanceKm, ttlSeconds]
    );

    const offer = offerRes.rows[0];
    return {
      status: 'OFFER_CREATED',
      offer,
      rider: candidate,
      order: {
        id: order.id,
        orderNumber: order.order_number,
        restaurantId: order.restaurant_id,
        restaurantName: order.restaurant_name,
        deliveryAddress: order.delivery_address,
        totalCents: order.total_cents,
      },
    };
  });

  if (outcome.status === 'OFFER_CREATED') {
    const ttlMs = config.dispatch.offerTtlSeconds * 1000;
    await queueHooks.scheduleOfferTimeout(outcome.offer.id, outcome.order.id, ttlMs);

    socketHooks.emitToRider(outcome.offer.rider_id, 'dispatch:offer', {
      offerId: outcome.offer.id,
      orderId: outcome.order.id,
      orderNumber: outcome.order.orderNumber,
      restaurantName: outcome.order.restaurantName,
      deliveryAddress: outcome.order.deliveryAddress,
      distanceKm: Number(outcome.offer.distance_km),
      totalCents: outcome.order.totalCents,
      attemptNumber: outcome.offer.attempt_number,
      expiresAt: outcome.offer.expires_at,
    });

    socketHooks.emitToOrder(outcome.order.id, 'order:status_updated', {
      orderId: outcome.order.id,
      status: 'DISPATCHING',
      note: 'Dispatch offer sent to nearby rider',
    });

    logger.info('Dispatch offer created', {
      offerId: outcome.offer.id,
      orderId: outcome.order.id,
      riderId: outcome.offer.rider_id,
      distanceKm: Number(outcome.offer.distance_km),
      attempt: outcome.offer.attempt_number,
    });
  } else if (outcome.status === 'NO_RIDERS_AVAILABLE') {
    socketHooks.emitToOrder(orderId, 'order:status_updated', {
      orderId,
      status: 'READY_FOR_PICKUP',
      note: 'Waiting for an available rider nearby',
    });
  }

  return outcome;
}

/**
 * Rider accepts a pending dispatch offer inside a strict transaction.
 * Locks offer, order, and rider rows to prevent double-assignment or exceeding capacity.
 */
async function acceptOffer(offerId, riderId, actorUserId) {
  const result = await withTransaction(async (client) => {
    const offerRes = await client.query(
      'SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE',
      [offerId]
    );
    if (offerRes.rowCount === 0) {
      throw notFound('Dispatch offer not found');
    }

    const offer = offerRes.rows[0];
    if (offer.rider_id !== riderId) {
      throw forbidden('This dispatch offer does not belong to you', 'OFFER_FORBIDDEN');
    }
    if (offer.status !== 'PENDING') {
      throw conflict(`Offer can no longer be accepted (status: ${offer.status})`, 'OFFER_NOT_PENDING');
    }
    if (new Date(offer.expires_at).getTime() <= Date.now()) {
      await client.query(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
        [offerId]
      );
      throw conflict('Dispatch offer has expired', 'OFFER_EXPIRED');
    }

    const orderRes = await client.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [offer.order_id]
    );
    if (orderRes.rowCount === 0) {
      throw notFound('Order not found');
    }
    const order = orderRes.rows[0];
    if (order.rider_id) {
      throw conflict('Order has already been assigned to another rider', 'ORDER_ALREADY_ASSIGNED');
    }
    if (!['READY_FOR_PICKUP', 'DISPATCHING'].includes(order.status)) {
      throw conflict(`Order cannot be assigned in status '${order.status}'`, 'ORDER_NOT_ASSIGNABLE');
    }

    const riderRes = await client.query(
      'SELECT * FROM riders WHERE id = $1 FOR UPDATE',
      [riderId]
    );
    const rider = riderRes.rows[0];
    if (!rider) {
      throw notFound('Rider profile not found');
    }
    if (rider.active_order_count >= rider.max_active_orders) {
      throw conflict(
        `Rider capacity reached (${rider.active_order_count}/${rider.max_active_orders})`,
        'RIDER_CAPACITY_EXCEEDED'
      );
    }

    // Commit assignment atomically
    await client.query(
      `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $1`,
      [offerId]
    );

    const prevStatus = order.status;
    await client.query(
      `UPDATE orders
       SET rider_id = $1, status = 'ASSIGNED', version = version + 1
       WHERE id = $2`,
      [riderId, order.id]
    );

    await client.query(
      `UPDATE riders
       SET active_order_count = active_order_count + 1
       WHERE id = $1`,
      [riderId]
    );

    await client.query(
      `INSERT INTO order_history (order_id, from_status, to_status, changed_by_user_id, changed_by_role, note)
       VALUES ($1, $2, 'ASSIGNED', $3, 'rider', 'Rider accepted dispatch offer')`,
      [order.id, prevStatus, actorUserId || null]
    );

    const fullOrder = await fetchOrderFull(client, order.id);
    return { offerId, order: fullOrder };
  });

  await queueHooks.cancelOfferTimeout(offerId);

  socketHooks.emitToOrder(result.order.id, 'dispatch:assigned', {
    orderId: result.order.id,
    riderId,
    riderName: result.order.rider_name,
    status: 'ASSIGNED',
    eta: result.order.eta,
  });
  socketHooks.emitToOrder(result.order.id, 'order:status_updated', {
    orderId: result.order.id,
    status: 'ASSIGNED',
    order: result.order,
  });
  socketHooks.emitToRestaurant(result.order.restaurant_id, 'dispatch:assigned', {
    orderId: result.order.id,
    riderId,
    riderName: result.order.rider_name,
  });

  return result;
}

/**
 * Rider rejects a pending offer and triggers immediate automatic reassignment.
 */
async function rejectOffer(offerId, riderId) {
  const result = await withTransaction(async (client) => {
    const offerRes = await client.query(
      'SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE',
      [offerId]
    );
    if (offerRes.rowCount === 0) {
      throw notFound('Dispatch offer not found');
    }

    const offer = offerRes.rows[0];
    if (offer.rider_id !== riderId) {
      throw forbidden('This dispatch offer does not belong to you', 'OFFER_FORBIDDEN');
    }
    if (offer.status !== 'PENDING') {
      throw badRequest(`Offer is already '${offer.status}'`, null, 'OFFER_NOT_PENDING');
    }

    await client.query(
      `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = NOW() WHERE id = $1`,
      [offerId]
    );

    return offer;
  });

  await queueHooks.cancelOfferTimeout(offerId);

  // Immediately try reassigning to next nearest eligible rider
  const reassignment = await dispatchOrder(result.order_id);

  return {
    offerId,
    status: 'REJECTED',
    orderId: result.order_id,
    reassignment,
  };
}

/**
 * Expire a pending offer after timeout and automatically reassign.
 * Safe to invoke multiple times (idempotent).
 */
async function expireOfferAndReassign(offerId, { forceExpire = false } = {}) {
  const expiredOffer = await withTransaction(async (client) => {
    const offerRes = await client.query(
      'SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE',
      [offerId]
    );
    if (offerRes.rowCount === 0) return null;

    const offer = offerRes.rows[0];
    if (offer.status !== 'PENDING') return null;

    if (!forceExpire && new Date(offer.expires_at).getTime() > Date.now()) {
      return null;
    }

    await client.query(
      `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
      [offerId]
    );
    return offer;
  });

  if (!expiredOffer) {
    return { expired: false, offerId };
  }

  socketHooks.emitToRider(expiredOffer.rider_id, 'dispatch:expired', {
    offerId: expiredOffer.id,
    orderId: expiredOffer.order_id,
  });

  const reassignment = await dispatchOrder(expiredOffer.order_id);
  logger.info('Dispatch offer expired and reassigned', {
    offerId,
    orderId: expiredOffer.order_id,
    reassignmentStatus: reassignment.status,
  });

  return {
    expired: true,
    offerId,
    orderId: expiredOffer.order_id,
    reassignment,
  };
}

async function listPendingOffersForRider(riderId) {
  const res = await query(
    `SELECT dof.*, o.order_number, o.delivery_address, o.total_cents, o.status AS order_status,
            r.name AS restaurant_name, r.address AS restaurant_address
     FROM dispatch_offers dof
     JOIN orders o ON o.id = dof.order_id
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE dof.rider_id = $1
       AND dof.status = 'PENDING'
       AND dof.expires_at > NOW()
     ORDER BY dof.created_at DESC`,
    [riderId]
  );
  return res.rows;
}

async function listOffersForOrder(orderId) {
  const res = await query(
    `SELECT dof.*, u.full_name AS rider_name
     FROM dispatch_offers dof
     JOIN riders rd ON rd.id = dof.rider_id
     JOIN users u ON u.id = rd.user_id
     WHERE dof.order_id = $1
     ORDER BY dof.attempt_number ASC`,
    [orderId]
  );
  return res.rows;
}

async function sweepExpiredOffers() {
  const res = await query(
    `SELECT id FROM dispatch_offers
     WHERE status = 'PENDING' AND expires_at <= NOW()
     LIMIT 50`
  );
  const results = [];
  for (const row of res.rows) {
    results.push(await expireOfferAndReassign(row.id));
  }
  return results;
}

module.exports = {
  configureDispatchHooks,
  dispatchOrder,
  acceptOffer,
  rejectOffer,
  expireOfferAndReassign,
  listPendingOffersForRider,
  listOffersForOrder,
  sweepExpiredOffers,
};
