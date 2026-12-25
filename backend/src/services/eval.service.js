const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { withTransaction } = require('../config/db');
const { signToken } = require('./auth.service');

const BCRYPT_ROUNDS = 10;

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function nearbyCoordinate(baseLat, baseLng, index) {
  // Deterministic ring within ~350m of `near`, safely clamped to valid WGS84 bounds
  const angle = ((index * 137.5) * Math.PI) / 180;
  const radiusDeg = 0.0005 + (index % 5) * 0.0004;
  return {
    lat: Number(clamp(baseLat + Math.sin(angle) * radiusDeg, -90, 90).toFixed(6)),
    lng: Number(clamp(baseLng + Math.cos(angle) * radiusDeg, -180, 180).toFixed(6)),
  };
}

/**
 * Atomically create real database-backed evaluation actors inside one transaction.
 * If any insert fails, all created users/profiles/locations/menu items are rolled back.
 */
async function createEvalActors(payload) {
  const {
    riders: riderCount,
    restaurants: restaurantCount,
    customers: customerCount,
    near,
    rider_capacity: riderCapacity,
  } = payload;

  const runTag = `${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  // Hash a single unpredictable per-batch password so provisioning stays fast inside one DB transaction
  const batchPasswordHash = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), BCRYPT_ROUNDS);

  return withTransaction(async (client) => {
    const riders = [];
    const restaurants = [];
    const customers = [];

    for (let i = 0; i < riderCount; i += 1) {
      const email = `eval_rider_${runTag}_${i}@eval.local`;
      const coords = nearbyCoordinate(near.lat, near.lng, i);

      const userRes = await client.query(
        `INSERT INTO users (email, password_hash, full_name, role)
         VALUES ($1, $2, $3, 'rider')
         RETURNING id, email, role`,
        [email, batchPasswordHash, `Eval Rider ${i + 1}`]
      );
      const user = userRes.rows[0];

      const riderRes = await client.query(
        `INSERT INTO riders (
           user_id, vehicle_type, license_plate,
           is_available, is_online,
           current_latitude, current_longitude, last_location_at,
           max_active_orders, active_order_count
         )
         VALUES ($1, 'bike', $2, TRUE, TRUE, $3, $4, NOW(), $5, 0)
         RETURNING id, max_active_orders`,
        [user.id, `EV-${runTag.slice(-4).toUpperCase()}-${i + 1}`, coords.lat, coords.lng, riderCapacity]
      );
      const rider = riderRes.rows[0];

      await client.query(
        `INSERT INTO rider_locations (rider_id, latitude, longitude, speed_kmh)
         VALUES ($1, $2, $3, 0)`,
        [rider.id, coords.lat, coords.lng]
      );

      riders.push({
        id: rider.id,
        token: signToken(user),
        capacity: rider.max_active_orders,
      });
    }

    for (let i = 0; i < restaurantCount; i += 1) {
      const email = `eval_rest_${runTag}_${i}@eval.local`;
      const coords = nearbyCoordinate(near.lat, near.lng, i + 50);

      const userRes = await client.query(
        `INSERT INTO users (email, password_hash, full_name, role)
         VALUES ($1, $2, $3, 'restaurant')
         RETURNING id, email, role`,
        [email, batchPasswordHash, `Eval Restaurant Owner ${i + 1}`]
      );
      const user = userRes.rows[0];

      const restRes = await client.query(
        `INSERT INTO restaurants (
           user_id, name, description, cuisine_type,
           address, latitude, longitude, is_open, prep_time_minutes
         )
         VALUES ($1, $2, 'Evaluation restaurant', 'Multi-Cuisine', $3, $4, $5, TRUE, 15)
         RETURNING id`,
        [user.id, `Eval Kitchen ${runTag}-${i + 1}`, `Eval Street ${i + 1}`, coords.lat, coords.lng]
      );
      const restaurant = restRes.rows[0];

      await client.query(
        `INSERT INTO menu_items (restaurant_id, name, description, category, price_cents, is_available, is_veg)
         VALUES ($1, 'Eval Signature Dish', 'Provisioned for evaluation', 'Mains', 20000, TRUE, TRUE)`,
        [restaurant.id]
      );

      restaurants.push({
        id: restaurant.id,
        token: signToken(user),
      });
    }

    for (let i = 0; i < customerCount; i += 1) {
      const email = `eval_cust_${runTag}_${i}@eval.local`;
      const coords = nearbyCoordinate(near.lat, near.lng, i + 100);

      const userRes = await client.query(
        `INSERT INTO users (email, password_hash, full_name, role)
         VALUES ($1, $2, $3, 'customer')
         RETURNING id, email, role`,
        [email, batchPasswordHash, `Eval Customer ${i + 1}`]
      );
      const user = userRes.rows[0];

      const custRes = await client.query(
        `INSERT INTO customers (user_id, default_address, latitude, longitude)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [user.id, `Eval Address ${i + 1}`, coords.lat, coords.lng]
      );

      customers.push({
        id: custRes.rows[0].id,
        token: signToken(user),
      });
    }

    return { riders, restaurants, customers };
  });
}

module.exports = {
  createEvalActors,
  nearbyCoordinate,
};
