const config = require('../config/env');
const { query, withTransaction } = require('../config/db');
const { getRedisClient } = require('../config/redis');
const { isValidCoordinates } = require('../utils/geo');
const { badRequest, notFound } = require('../utils/errors');

const REDIS_LOCATION_PREFIX = 'rider:loc:';

async function updateRiderLocation(riderId, payload) {
  const { latitude, longitude, heading = null, speedKmh = null, accuracyMeters = null, isAvailable } = payload;

  if (!isValidCoordinates(latitude, longitude)) {
    throw badRequest('Invalid GPS coordinates', null, 'INVALID_COORDINATES');
  }

  const result = await withTransaction(async (client) => {
    const existing = await client.query(
      'SELECT id, is_available FROM riders WHERE id = $1 FOR UPDATE',
      [riderId]
    );
    if (existing.rowCount === 0) {
      throw notFound('Rider profile not found');
    }

    const nextAvailable = typeof isAvailable === 'boolean' ? isAvailable : existing.rows[0].is_available;

    const riderRes = await client.query(
      `UPDATE riders
       SET current_latitude = $1,
           current_longitude = $2,
           last_location_at = NOW(),
           is_online = TRUE,
           is_available = $3
       WHERE id = $4
       RETURNING id, vehicle_type, license_plate, is_online, is_available,
                 current_latitude, current_longitude, last_location_at,
                 max_active_orders, active_order_count`,
      [latitude, longitude, nextAvailable, riderId]
    );

    await client.query(
      `INSERT INTO rider_locations (rider_id, latitude, longitude, heading, speed_kmh, accuracy_meters)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [riderId, latitude, longitude, heading, speedKmh, accuracyMeters]
    );

    // Fetch active assigned orders so we can broadcast live location to those order rooms
    const activeOrdersRes = await client.query(
      `SELECT id, restaurant_id, delivery_latitude, delivery_longitude, status, created_at
       FROM orders
       WHERE rider_id = $1 AND status IN ('ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY')`,
      [riderId]
    );

    return {
      rider: riderRes.rows[0],
      activeOrders: activeOrdersRes.rows,
    };
  });

  // Cache hot coordinate in Redis with offline TTL (60s by default)
  const redis = getRedisClient();
  if (redis) {
    try {
      const ttl = config.dispatch.riderOfflineThresholdSeconds;
      await redis.set(
        `${REDIS_LOCATION_PREFIX}${riderId}`,
        JSON.stringify({
          riderId,
          latitude,
          longitude,
          heading,
          speedKmh,
          updatedAt: result.rider.last_location_at,
        }),
        'EX',
        ttl
      );
    } catch (_) {
      // Non-fatal cache write failure
    }
  }

  return result;
}

async function setRiderAvailability(riderId, isAvailable) {
  const res = await query(
    `UPDATE riders
     SET is_available = $1
     WHERE id = $2
     RETURNING id, is_online, is_available, current_latitude, current_longitude, last_location_at, max_active_orders, active_order_count`,
    [Boolean(isAvailable), riderId]
  );

  if (res.rowCount === 0) {
    throw notFound('Rider profile not found');
  }
  return res.rows[0];
}

async function getRiderProfile(riderId) {
  const thresholdSeconds = config.dispatch.riderOfflineThresholdSeconds;
  const res = await query(
    `SELECT rd.*, u.full_name, u.email, u.phone,
            (
              rd.is_online = TRUE
              AND rd.last_location_at IS NOT NULL
              AND rd.last_location_at >= NOW() - make_interval(secs => $2)
            ) AS effective_online,
            CASE
              WHEN rd.last_location_at IS NOT NULL
                THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - rd.last_location_at))))::int
              ELSE NULL
            END AS last_location_age_seconds,
            (
              SELECT COUNT(*)::int FROM dispatch_offers po
              WHERE po.rider_id = rd.id
                AND po.status = 'PENDING'
                AND po.expires_at > NOW()
            ) AS pending_offer_count
     FROM riders rd
     JOIN users u ON u.id = rd.user_id
     WHERE rd.id = $1`,
    [riderId, thresholdSeconds]
  );
  if (res.rowCount === 0) {
    throw notFound('Rider profile not found');
  }
  const rider = res.rows[0];

  return {
    ...rider,
    effective_online: Boolean(rider.effective_online),
    pending_offer_count: Number(rider.pending_offer_count || 0),
    offline_threshold_seconds: thresholdSeconds,
  };
}

/**
 * Mark riders whose last GPS heartbeat is older than the configured threshold (default 60s) as offline.
 */
async function markStaleRidersOffline(thresholdSeconds = config.dispatch.riderOfflineThresholdSeconds) {
  const res = await query(
    `UPDATE riders
     SET is_online = FALSE
     WHERE is_online = TRUE
       AND (last_location_at IS NULL OR last_location_at < NOW() - make_interval(secs => $1))
     RETURNING id, user_id, last_location_at`,
    [thresholdSeconds]
  );
  return res.rows;
}

async function getLocationHistory(riderId, limit = 50) {
  const res = await query(
    `SELECT id, latitude, longitude, heading, speed_kmh, accuracy_meters, recorded_at
     FROM rider_locations
     WHERE rider_id = $1
     ORDER BY recorded_at DESC
     LIMIT $2`,
    [riderId, Math.min(Math.max(1, limit), 200)]
  );
  return res.rows;
}

module.exports = {
  updateRiderLocation,
  setRiderAvailability,
  getRiderProfile,
  markStaleRidersOffline,
  getLocationHistory,
};
