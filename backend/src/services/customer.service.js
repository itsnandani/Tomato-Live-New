const { query, withTransaction } = require('../config/db');
const { notFound } = require('../utils/errors');

async function getCustomerProfile(userId) {
  const res = await query(
    `SELECT u.id AS user_id, u.email, u.full_name, u.phone, u.role, u.created_at,
            c.id AS customer_id, c.default_address, c.latitude, c.longitude, c.updated_at,
            (SELECT COUNT(*)::int FROM orders o WHERE o.customer_id = c.id) AS total_orders,
            (SELECT COALESCE(SUM(o.total_cents), 0)::int FROM orders o WHERE o.customer_id = c.id AND o.status != 'CANCELLED') AS total_spent_cents
     FROM users u
     JOIN customers c ON c.user_id = u.id
     WHERE u.id = $1`,
    [userId]
  );

  if (res.rowCount === 0) {
    throw notFound('Customer profile not found');
  }

  const row = res.rows[0];
  return {
    id: row.user_id,
    customerId: row.customer_id,
    email: row.email,
    fullName: row.full_name,
    phone: row.phone,
    role: row.role,
    defaultAddress: row.default_address,
    latitude: row.latitude,
    longitude: row.longitude,
    totalOrders: row.total_orders,
    totalSpentCents: row.total_spent_cents,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function updateCustomerProfile(userId, data) {
  await withTransaction(async (client) => {
    const userUpdates = [];
    const userParams = [];
    if (data.fullName !== undefined) {
      userParams.push(data.fullName);
      userUpdates.push(`full_name = $${userParams.length}`);
    }
    if (data.phone !== undefined) {
      userParams.push(data.phone === '' ? null : data.phone);
      userUpdates.push(`phone = $${userParams.length}`);
    }
    if (userUpdates.length > 0) {
      userParams.push(userId);
      await client.query(
        `UPDATE users SET ${userUpdates.join(', ')} WHERE id = $${userParams.length}`,
        userParams
      );
    }

    const custUpdates = [];
    const custParams = [];
    if (data.defaultAddress !== undefined) {
      custParams.push(data.defaultAddress);
      custUpdates.push(`default_address = $${custParams.length}`);
    }
    if (data.latitude !== undefined) {
      custParams.push(data.latitude);
      custUpdates.push(`latitude = $${custParams.length}`);
    }
    if (data.longitude !== undefined) {
      custParams.push(data.longitude);
      custUpdates.push(`longitude = $${custParams.length}`);
    }
    if (custUpdates.length > 0) {
      custParams.push(userId);
      await client.query(
        `UPDATE customers SET ${custUpdates.join(', ')} WHERE user_id = $${custParams.length}`,
        custParams
      );
    }
  });

  return getCustomerProfile(userId);
}

module.exports = {
  getCustomerProfile,
  updateCustomerProfile,
};
