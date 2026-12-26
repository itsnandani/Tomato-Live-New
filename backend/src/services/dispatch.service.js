const config = require('../config/env');
const { query, withTransaction } = require('../config/db');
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

// Cooldown (seconds) before a rider whose offer EXPIRED can be retried on the same order.
// Gives immediate failover to other eligible riders while preventing permanent order stranding
// in single-rider/low-density zones. Expired riders remain deprioritized behind fresh riders.
// Explicit REJECTED offers are never retried, and live PENDING offers are always excluded.
const EXPIRED_OFFER_COOLDOWN_SECONDS = 60;

/**
 * Find the nearest eligible rider for a restaurant location.
 * - Always excludes riders with explicit REJECTED or live PENDING offers on this order.
 * - Excludes EXPIRED riders only during a 60s cooldown so immediate failover picks another rider,
 *   then allows them back as a deprioritized fallback when no fresh rider is available.
 * - Respects both committed active_order_count and unexpired pending offers.
 * Uses DB-side Haversine ordering with LIMIT 1 and FOR UPDATE OF rd SKIP LOCKED
 * so each concurrent dispatch locks ONLY the single chosen rider row instead of
 * locking the entire eligible rider table.
 */
async function findNearestEligibleRider(
  client,
  restaurantLat,
  restaurantLng,
  orderId,
  excludedRiderIds = []
) {
  const thresholdSeconds = config.dispatch.riderOfflineThresholdSeconds;
  const maxRadiusKm = config.dispatch.maxSearchRadiusKm;
  const restLat = Number(restaurantLat);
  const restLng = Number(restaurantLng);

  const ridersRes = await client.query(
    `SELECT rd.id, rd.user_id, rd.current_latitude, rd.current_longitude,
            rd.active_order_count, rd.max_active_orders, rd.vehicle_type,
            rd.last_location_at, u.full_name,
            (
              6371.0 * 2.0 * ASIN(
                SQRT(
                  LEAST(1.0,
                    GREATEST(0.0,
                      POWER(SIN(RADIANS(rd.current_latitude - $3::double precision) / 2.0), 2) +
                      COS(RADIANS($3::double precision)) * COS(RADIANS(rd.current_latitude)) *
                      POWER(SIN(RADIANS(rd.current_longitude - $4::double precision) / 2.0), 2)
                    )
                  )
                )
              )
            ) AS distance_km
     FROM riders rd
     JOIN users u ON u.id = rd.user_id
     WHERE u.is_active = TRUE
       AND rd.is_online = TRUE
       AND rd.is_available = TRUE
       AND rd.active_order_count < rd.max_active_orders
       AND rd.current_latitude IS NOT NULL
       AND rd.current_longitude IS NOT NULL
       AND rd.last_location_at >= NOW() - make_interval(secs => $1)
       AND NOT (rd.id = ANY($6::uuid[]))
       AND NOT EXISTS (
         SELECT 1 FROM dispatch_offers dof
         WHERE dof.order_id = $2
           AND dof.rider_id = rd.id
           AND (
             dof.status IN ('REJECTED', 'PENDING')
             OR (
               dof.status = 'EXPIRED'
               AND COALESCE(dof.responded_at, dof.expires_at, dof.created_at) >= NOW() - make_interval(secs => $7)
             )
           )
       )
       AND (
         rd.active_order_count + (
           SELECT COUNT(*)::int FROM dispatch_offers po
           WHERE po.rider_id = rd.id
             AND po.status = 'PENDING'
             AND po.expires_at > NOW()
         )
       ) < rd.max_active_orders
       AND (
         6371.0 * 2.0 * ASIN(
           SQRT(
             LEAST(1.0,
               GREATEST(0.0,
                 POWER(SIN(RADIANS(rd.current_latitude - $3::double precision) / 2.0), 2) +
                 COS(RADIANS($3::double precision)) * COS(RADIANS(rd.current_latitude)) *
                 POWER(SIN(RADIANS(rd.current_longitude - $4::double precision) / 2.0), 2)
               )
             )
           )
         )
       ) <= $5::double precision
     ORDER BY
       EXISTS (
         SELECT 1 FROM dispatch_offers ex_r
         WHERE ex_r.order_id = $2
           AND ex_r.rider_id = rd.id
           AND ex_r.status = 'EXPIRED'
       ) ASC,
       distance_km ASC,
       rd.active_order_count ASC,
       rd.id ASC
     LIMIT 1
     FOR UPDATE OF rd SKIP LOCKED`,
    [thresholdSeconds, orderId, restLat, restLng, maxRadiusKm, excludedRiderIds, EXPIRED_OFFER_COOLDOWN_SECONDS]
  );

  if (ridersRes.rowCount === 0) return null;

  const row = ridersRes.rows[0];
  return {
    ...row,
    distanceKm: Number(Number(row.distance_km).toFixed(3)),
  };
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

    // Re-verify active pending-offer count AFTER acquiring the exclusive FOR UPDATE lock on rd.
    // Closes the READ COMMITTED snapshot-to-LockRows race window where another transaction
    // committed an offer just before our LockRows acquired the rider row.
    const excludedRiderIds = [];
    let candidate = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const picked = await findNearestEligibleRider(
        client,
        order.restaurant_latitude,
        order.restaurant_longitude,
        orderId,
        excludedRiderIds
      );
      if (!picked) break;

      const pendingCountRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM dispatch_offers
         WHERE rider_id = $1
           AND status = 'PENDING'
           AND expires_at > NOW()`,
        [picked.id]
      );
      if (picked.active_order_count + pendingCountRes.rows[0].cnt < picked.max_active_orders) {
        candidate = picked;
        break;
      }
      excludedRiderIds.push(picked.id);
    }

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
      // Release the unusable pending offer atomically (commit CANCELLED) so the order
      // is NOT blocked until the 30s TTL expires, then trigger immediate reassignment.
      await client.query(
        `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = NOW() WHERE id = $1`,
        [offerId]
      );
      return {
        capacityExceeded: true,
        offerId,
        orderId: order.id,
        activeOrderCount: rider.active_order_count,
        maxActiveOrders: rider.max_active_orders,
      };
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
    return { capacityExceeded: false, offerId, order: fullOrder };
  });

  await queueHooks.cancelOfferTimeout(offerId);

  if (result.capacityExceeded) {
    try {
      await dispatchOrder(result.orderId);
    } catch (err) {
      logger.warn('Reassignment after capacity-exceeded offer release failed', {
        offerId,
        orderId: result.orderId,
        error: err.message,
      });
    }
    throw conflict(
      `Rider capacity reached (${result.activeOrderCount}/${result.maxActiveOrders})`,
      'RIDER_CAPACITY_EXCEEDED'
    );
  }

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

async function hasAnyEligibleRider(thresholdSeconds) {
  const riderCheck = await query(
    `SELECT 1 FROM riders rd
     JOIN users u ON u.id = rd.user_id
     WHERE rd.is_online = TRUE
       AND rd.is_available = TRUE
       AND u.is_active = TRUE
       AND rd.active_order_count < rd.max_active_orders
       AND rd.current_latitude IS NOT NULL
       AND rd.current_longitude IS NOT NULL
       AND rd.last_location_at >= NOW() - make_interval(secs => $1)
       AND (
         rd.active_order_count + (
           SELECT COUNT(*)::int FROM dispatch_offers po
           WHERE po.rider_id = rd.id
             AND po.status = 'PENDING'
             AND po.expires_at > NOW()
         )
       ) < rd.max_active_orders
     LIMIT 1`,
    [thresholdSeconds]
  );
  return riderCheck.rowCount > 0;
}

/**
 * Periodically recover unassigned READY_FOR_PICKUP orders (e.g. after a transient
 * NO_RIDERS_AVAILABLE or capacity-exceeded offer release).
 * Guards against hammering the DB when zero eligible riders exist, filters to orders
 * that actually have an eligible rider within search radius (preventing head-of-line
 * blocking across regions), caps batch size, and delegates to dispatchOrder so locking,
 * uniqueness, and capacity invariants hold.
 */
async function sweepReadyOrdersForDispatch({ limit = 25, minAgeSeconds = 15 } = {}) {
  const thresholdSeconds = config.dispatch.riderOfflineThresholdSeconds;
  const maxRadiusKm = config.dispatch.maxSearchRadiusKm;
  const safeLimit = Math.min(Math.max(1, Number(limit) || 25), 100);
  const safeMinAge = Math.max(0, Number(minAgeSeconds) || 0);

  // Fast exit when zero online/available riders have capacity (avoids churning orders/order_history)
  if (!(await hasAnyEligibleRider(thresholdSeconds))) {
    return { skipped: true, reason: 'NO_ELIGIBLE_RIDERS', attempted: 0, offersCreated: 0 };
  }

  const ordersRes = await query(
    `SELECT o.id
     FROM orders o
     JOIN restaurants rest ON rest.id = o.restaurant_id
     WHERE o.status = 'READY_FOR_PICKUP'
       AND o.rider_id IS NULL
       AND o.updated_at <= NOW() - make_interval(secs => $1)
       AND NOT EXISTS (
         SELECT 1 FROM dispatch_offers dof
         WHERE dof.order_id = o.id AND dof.status = 'PENDING'
       )
       AND EXISTS (
         SELECT 1 FROM riders rd
         JOIN users u ON u.id = rd.user_id
         WHERE rd.is_online = TRUE
           AND rd.is_available = TRUE
           AND u.is_active = TRUE
           AND rd.active_order_count < rd.max_active_orders
           AND rd.current_latitude IS NOT NULL
           AND rd.current_longitude IS NOT NULL
           AND rd.last_location_at >= NOW() - make_interval(secs => $2)
           AND NOT EXISTS (
             SELECT 1 FROM dispatch_offers ex
             WHERE ex.order_id = o.id
               AND ex.rider_id = rd.id
               AND (
                 ex.status IN ('REJECTED', 'PENDING')
                 OR (
                   ex.status = 'EXPIRED'
                   AND COALESCE(ex.responded_at, ex.expires_at, ex.created_at) >= NOW() - make_interval(secs => $5)
                 )
               )
           )
           AND (
             rd.active_order_count + (
               SELECT COUNT(*)::int FROM dispatch_offers po
               WHERE po.rider_id = rd.id
                 AND po.status = 'PENDING'
                 AND po.expires_at > NOW()
             )
           ) < rd.max_active_orders
           AND (
             6371.0 * 2.0 * ASIN(
               SQRT(
                 LEAST(1.0,
                   GREATEST(0.0,
                     POWER(SIN(RADIANS(rd.current_latitude - rest.latitude) / 2.0), 2) +
                     COS(RADIANS(rest.latitude)) * COS(RADIANS(rd.current_latitude)) *
                     POWER(SIN(RADIANS(rd.current_longitude - rest.longitude) / 2.0), 2)
                   )
                 )
               )
             )
           ) <= $3::double precision
       )
     ORDER BY o.updated_at ASC
     LIMIT $4`,
    [safeMinAge, thresholdSeconds, maxRadiusKm, safeLimit, EXPIRED_OFFER_COOLDOWN_SECONDS]
  );

  let offersCreated = 0;
  const outcomes = [];
  for (const row of ordersRes.rows) {
    const outcome = await dispatchOrder(row.id);
    if (outcome.status === 'OFFER_CREATED') {
      offersCreated += 1;
    }
    outcomes.push({ orderId: row.id, status: outcome.status });
    if (outcome.status === 'NO_RIDERS_AVAILABLE') {
      // Stop only when global fleet capacity is exhausted (don't starve another region)
      if (!(await hasAnyEligibleRider(thresholdSeconds))) {
        break;
      }
    }
  }

  return {
    skipped: false,
    attempted: outcomes.length,
    offersCreated,
    outcomes,
  };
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
  sweepReadyOrdersForDispatch,
};
