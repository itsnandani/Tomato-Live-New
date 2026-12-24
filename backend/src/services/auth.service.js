const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('../config/env');
const { query, withTransaction } = require('../config/db');
const { conflict, unauthorized, notFound } = require('../utils/errors');

const BCRYPT_ROUNDS = 10;

function signToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      email: user.email,
      jti: crypto.randomUUID(),
    },
    config.jwt.secret,
    { expiresIn: config.jwt.expiresIn }
  );
}

function sanitizeUserResponse(row) {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    phone: row.phone,
    role: row.role,
    customerId: row.customer_id || null,
    restaurantId: row.restaurant_id || null,
    riderId: row.rider_id || null,
    createdAt: row.created_at,
  };
}

async function ensureEmailAvailable(client, email) {
  const existing = await client.query('SELECT id FROM users WHERE email = $1', [email]);
  if (existing.rowCount > 0) {
    throw conflict('An account with this email already exists', 'EMAIL_EXISTS');
  }
}

async function registerCustomer(payload) {
  const passwordHash = await bcrypt.hash(payload.password, BCRYPT_ROUNDS);

  const result = await withTransaction(async (client) => {
    await ensureEmailAvailable(client, payload.email);

    const userRes = await client.query(
      `INSERT INTO users (email, password_hash, full_name, phone, role)
       VALUES ($1, $2, $3, $4, 'customer')
       RETURNING id, email, full_name, phone, role, created_at`,
      [payload.email, passwordHash, payload.fullName, payload.phone || null]
    );
    const user = userRes.rows[0];

    const custRes = await client.query(
      `INSERT INTO customers (user_id, default_address, latitude, longitude)
       VALUES ($1, $2, $3, $4)
       RETURNING id, default_address, latitude, longitude`,
      [user.id, payload.defaultAddress || null, payload.latitude ?? null, payload.longitude ?? null]
    );

    return sanitizeUserResponse({ ...user, customer_id: custRes.rows[0].id });
  });

  return {
    token: signToken(result),
    user: result,
  };
}

async function registerRestaurant(payload) {
  const passwordHash = await bcrypt.hash(payload.password, BCRYPT_ROUNDS);

  const result = await withTransaction(async (client) => {
    await ensureEmailAvailable(client, payload.email);

    const userRes = await client.query(
      `INSERT INTO users (email, password_hash, full_name, phone, role)
       VALUES ($1, $2, $3, $4, 'restaurant')
       RETURNING id, email, full_name, phone, role, created_at`,
      [payload.email, passwordHash, payload.fullName, payload.phone || null]
    );
    const user = userRes.rows[0];

    const restRes = await client.query(
      `INSERT INTO restaurants (user_id, name, description, cuisine_type, address, latitude, longitude, prep_time_minutes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, name, cuisine_type, address, latitude, longitude, is_open, prep_time_minutes`,
      [
        user.id,
        payload.restaurantName,
        payload.description || '',
        payload.cuisineType || 'Multi-Cuisine',
        payload.address,
        payload.latitude,
        payload.longitude,
        payload.prepTimeMinutes || 25,
      ]
    );

    return {
      user: sanitizeUserResponse({ ...user, restaurant_id: restRes.rows[0].id }),
      restaurant: restRes.rows[0],
    };
  });

  return {
    token: signToken(result.user),
    user: result.user,
    restaurant: result.restaurant,
  };
}

async function registerRider(payload) {
  const passwordHash = await bcrypt.hash(payload.password, BCRYPT_ROUNDS);

  const result = await withTransaction(async (client) => {
    await ensureEmailAvailable(client, payload.email);

    const userRes = await client.query(
      `INSERT INTO users (email, password_hash, full_name, phone, role)
       VALUES ($1, $2, $3, $4, 'rider')
       RETURNING id, email, full_name, phone, role, created_at`,
      [payload.email, passwordHash, payload.fullName, payload.phone || null]
    );
    const user = userRes.rows[0];

    const riderRes = await client.query(
      `INSERT INTO riders (user_id, vehicle_type, license_plate, max_active_orders)
       VALUES ($1, $2, $3, $4)
       RETURNING id, vehicle_type, license_plate, is_available, is_online, max_active_orders, active_order_count`,
      [user.id, payload.vehicleType || 'bike', payload.licensePlate || null, payload.maxActiveOrders || 2]
    );

    return {
      user: sanitizeUserResponse({ ...user, rider_id: riderRes.rows[0].id }),
      rider: riderRes.rows[0],
    };
  });

  return {
    token: signToken(result.user),
    user: result.user,
    rider: result.rider,
  };
}

async function login({ email, password }) {
  const res = await query(
    `SELECT u.id, u.email, u.password_hash, u.full_name, u.phone, u.role, u.is_active, u.created_at,
            c.id AS customer_id,
            r.id AS restaurant_id,
            rd.id AS rider_id
     FROM users u
     LEFT JOIN customers c ON c.user_id = u.id
     LEFT JOIN restaurants r ON r.user_id = u.id
     LEFT JOIN riders rd ON rd.user_id = u.id
     WHERE u.email = $1`,
    [email]
  );

  if (res.rowCount === 0) {
    throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const row = res.rows[0];
  if (!row.is_active) {
    throw unauthorized('Account is deactivated', 'ACCOUNT_INACTIVE');
  }

  const passwordValid = await bcrypt.compare(password, row.password_hash);
  if (!passwordValid) {
    throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const user = sanitizeUserResponse(row);
  return {
    token: signToken(user),
    user,
  };
}

async function getProfile(userId) {
  const res = await query(
    `SELECT u.id, u.email, u.full_name, u.phone, u.role, u.created_at,
            c.id AS customer_id, c.default_address, c.latitude AS customer_lat, c.longitude AS customer_lng,
            r.id AS restaurant_id, r.name AS restaurant_name, r.cuisine_type, r.is_open, r.address AS restaurant_address, r.latitude AS restaurant_lat, r.longitude AS restaurant_lng, r.prep_time_minutes,
            rd.id AS rider_id, rd.vehicle_type, rd.license_plate, rd.is_online, rd.is_available, rd.current_latitude, rd.current_longitude, rd.last_location_at, rd.max_active_orders, rd.active_order_count
     FROM users u
     LEFT JOIN customers c ON c.user_id = u.id
     LEFT JOIN restaurants r ON r.user_id = u.id
     LEFT JOIN riders rd ON rd.user_id = u.id
     WHERE u.id = $1`,
    [userId]
  );

  if (res.rowCount === 0) {
    throw notFound('User profile not found');
  }

  const row = res.rows[0];
  const base = sanitizeUserResponse(row);

  if (row.role === 'customer') {
    base.customer = {
      id: row.customer_id,
      defaultAddress: row.default_address,
      latitude: row.customer_lat,
      longitude: row.customer_lng,
    };
  } else if (row.role === 'restaurant') {
    base.restaurant = {
      id: row.restaurant_id,
      name: row.restaurant_name,
      cuisineType: row.cuisine_type,
      isOpen: row.is_open,
      address: row.restaurant_address,
      latitude: row.restaurant_lat,
      longitude: row.restaurant_lng,
      prepTimeMinutes: row.prep_time_minutes,
    };
  } else if (row.role === 'rider') {
    base.rider = {
      id: row.rider_id,
      vehicleType: row.vehicle_type,
      licensePlate: row.license_plate,
      isOnline: row.is_online,
      isAvailable: row.is_available,
      currentLatitude: row.current_latitude,
      currentLongitude: row.current_longitude,
      lastLocationAt: row.last_location_at,
      maxActiveOrders: row.max_active_orders,
      activeOrderCount: row.active_order_count,
    };
  }

  return base;
}

module.exports = {
  signToken,
  registerCustomer,
  registerRestaurant,
  registerRider,
  login,
  getProfile,
};
