const config = require('../config/env');
const { query } = require('../config/db');
const { notFound, forbidden } = require('../utils/errors');

async function listRestaurants({ search, cuisine, onlyOpen } = {}) {
  const conditions = [];
  const params = [];

  if (onlyOpen === 'true' || onlyOpen === true) {
    conditions.push('r.is_open = TRUE');
  }
  if (cuisine) {
    params.push(cuisine);
    conditions.push(`LOWER(r.cuisine_type) = LOWER($${params.length})`);
  }
  if (search) {
    params.push(`%${search}%`);
    conditions.push(`(r.name ILIKE $${params.length} OR r.description ILIKE $${params.length} OR r.cuisine_type ILIKE $${params.length})`);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await query(
    `SELECT r.id, r.name, r.description, r.cuisine_type, r.address, r.latitude, r.longitude,
            r.is_open, r.rating, r.prep_time_minutes,
            (SELECT COUNT(*)::int FROM menu_items m WHERE m.restaurant_id = r.id AND m.is_available = TRUE) AS available_items_count
     FROM restaurants r
     ${whereClause}
     ORDER BY r.is_open DESC, r.rating DESC, r.name ASC`,
    params
  );

  return res.rows;
}

async function getRestaurantWithMenu(restaurantId) {
  const restRes = await query(
    `SELECT id, name, description, cuisine_type, address, latitude, longitude, is_open, rating, prep_time_minutes, created_at
     FROM restaurants
     WHERE id = $1`,
    [restaurantId]
  );

  if (restRes.rowCount === 0) {
    throw notFound('Restaurant not found');
  }

  const menuRes = await query(
    `SELECT id, restaurant_id, name, description, category, price_cents, is_available, is_veg, image_url, created_at
     FROM menu_items
     WHERE restaurant_id = $1
     ORDER BY category ASC, name ASC`,
    [restaurantId]
  );

  return {
    ...restRes.rows[0],
    maxDeliveryRadiusKm: config.orders.maxDeliveryRadiusKm,
    menuItems: menuRes.rows,
  };
}

async function createMenuItem(restaurantId, data) {
  const res = await query(
    `INSERT INTO menu_items (restaurant_id, name, description, category, price_cents, is_veg, is_available, image_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, restaurant_id, name, description, category, price_cents, is_veg, is_available, image_url, created_at`,
    [
      restaurantId,
      data.name,
      data.description || '',
      data.category || 'Mains',
      data.priceCents,
      Boolean(data.isVeg),
      data.isAvailable !== false,
      data.imageUrl || null,
    ]
  );
  return res.rows[0];
}

async function updateMenuItem(restaurantId, itemId, data) {
  const existing = await query('SELECT id, restaurant_id FROM menu_items WHERE id = $1', [itemId]);
  if (existing.rowCount === 0) {
    throw notFound('Menu item not found');
  }
  if (existing.rows[0].restaurant_id !== restaurantId) {
    throw forbidden('You can only modify menu items belonging to your restaurant');
  }

  const fieldMap = {
    name: 'name',
    description: 'description',
    category: 'category',
    priceCents: 'price_cents',
    isVeg: 'is_veg',
    isAvailable: 'is_available',
    imageUrl: 'image_url',
  };

  const updates = [];
  const params = [];
  for (const [key, col] of Object.entries(fieldMap)) {
    if (data[key] !== undefined) {
      params.push(data[key] === '' ? null : data[key]);
      updates.push(`${col} = $${params.length}`);
    }
  }

  if (updates.length === 0) {
    const res = await query('SELECT * FROM menu_items WHERE id = $1', [itemId]);
    return res.rows[0];
  }

  params.push(itemId);
  const res = await query(
    `UPDATE menu_items SET ${updates.join(', ')} WHERE id = $${params.length} RETURNING *`,
    params
  );
  return res.rows[0];
}

async function deleteMenuItem(restaurantId, itemId) {
  const existing = await query('SELECT id, restaurant_id FROM menu_items WHERE id = $1', [itemId]);
  if (existing.rowCount === 0) {
    throw notFound('Menu item not found');
  }
  if (existing.rows[0].restaurant_id !== restaurantId) {
    throw forbidden('You can only delete menu items belonging to your restaurant');
  }
  await query('DELETE FROM menu_items WHERE id = $1', [itemId]);
  return { deleted: true, id: itemId };
}

async function setRestaurantOpen(restaurantId, isOpen) {
  const res = await query(
    `UPDATE restaurants SET is_open = $1 WHERE id = $2
     RETURNING id, name, is_open, updated_at`,
    [Boolean(isOpen), restaurantId]
  );
  if (res.rowCount === 0) {
    throw notFound('Restaurant not found');
  }
  return res.rows[0];
}

async function updateRestaurantProfile(restaurantId, data) {
  const fieldMap = {
    name: 'name',
    description: 'description',
    cuisineType: 'cuisine_type',
    address: 'address',
    prepTimeMinutes: 'prep_time_minutes',
    isOpen: 'is_open',
  };
  const updates = [];
  const params = [];
  for (const [key, col] of Object.entries(fieldMap)) {
    if (data[key] !== undefined) {
      params.push(data[key]);
      updates.push(`${col} = $${params.length}`);
    }
  }
  if (updates.length === 0) {
    return getRestaurantWithMenu(restaurantId);
  }
  params.push(restaurantId);
  const res = await query(
    `UPDATE restaurants SET ${updates.join(', ')} WHERE id = $${params.length}
     RETURNING id, name, description, cuisine_type, address, latitude, longitude, is_open, rating, prep_time_minutes, updated_at`,
    params
  );
  if (res.rowCount === 0) {
    throw notFound('Restaurant not found');
  }
  return res.rows[0];
}

module.exports = {
  listRestaurants,
  getRestaurantWithMenu,
  createMenuItem,
  updateMenuItem,
  deleteMenuItem,
  setRestaurantOpen,
  updateRestaurantProfile,
};
