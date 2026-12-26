const config = require('../config/env');
const { query } = require('../config/db');
const { ORDER_STATUSES } = require('../validators/order.validator');

function maskEmail(email) {
  if (!email || typeof email !== 'string') return '';
  const atIdx = email.indexOf('@');
  if (atIdx <= 0) return '***';
  const local = email.slice(0, atIdx);
  const domain = email.slice(atIdx + 1);
  return `${local[0]}***@${domain}`;
}

function escapeLike(raw) {
  return String(raw || '').replace(/[\\%_]/g, '\\$&');
}

async function getPlatformStats() {
  const thresholdSeconds = config.dispatch.riderOfflineThresholdSeconds;

  const [orderAggRes, orderStatusRes, custRes, restRes, riderRes] = await Promise.all([
    query(`
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE status NOT IN ('DELIVERED', 'CANCELLED'))::int AS active_count,
             COUNT(*) FILTER (WHERE status = 'DELIVERED')::int AS delivered_count,
             COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled_count,
             COUNT(*) FILTER (WHERE payment_status = 'PAID')::int AS paid_order_count,
             COALESCE(SUM(total_cents) FILTER (WHERE payment_status = 'PAID'), 0)::bigint AS paid_total_cents
      FROM orders
    `),
    query(`
      SELECT status, COUNT(*)::int AS count
      FROM orders
      GROUP BY status
    `),
    query(`
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE u.is_active = TRUE)::int AS active
      FROM customers c
      JOIN users u ON u.id = c.user_id
    `),
    query(`
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE r.is_open = TRUE)::int AS open,
             COUNT(*) FILTER (WHERE u.is_active = TRUE)::int AS active
      FROM restaurants r
      JOIN users u ON u.id = r.user_id
    `),
    query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE u.is_active = TRUE)::int AS active,
              COUNT(*) FILTER (WHERE rd.is_online = TRUE)::int AS online,
              COUNT(*) FILTER (
                WHERE u.is_active = TRUE
                  AND rd.is_online = TRUE
                  AND rd.last_location_at IS NOT NULL
                  AND rd.last_location_at >= NOW() - make_interval(secs => $1)
              )::int AS effective_online,
              COUNT(*) FILTER (WHERE rd.is_available = TRUE)::int AS available
       FROM riders rd
       JOIN users u ON u.id = rd.user_id`,
      [thresholdSeconds]
    ),
  ]);

  const byStatus = {};
  for (const status of ORDER_STATUSES) {
    byStatus[status] = 0;
  }
  for (const row of orderStatusRes.rows) {
    byStatus[row.status] = Number(row.count || 0);
  }

  const ord = orderAggRes.rows[0];
  const cust = custRes.rows[0];
  const rest = restRes.rows[0];
  const rd = riderRes.rows[0];

  return {
    orders: {
      total: Number(ord.total || 0),
      activeCount: Number(ord.active_count || 0),
      deliveredCount: Number(ord.delivered_count || 0),
      cancelledCount: Number(ord.cancelled_count || 0),
      paidOrderCount: Number(ord.paid_order_count || 0),
      paidTotalCents: Number(ord.paid_total_cents || 0),
      byStatus,
    },
    customers: {
      total: Number(cust.total || 0),
      active: Number(cust.active || 0),
    },
    restaurants: {
      total: Number(rest.total || 0),
      open: Number(rest.open || 0),
      active: Number(rest.active || 0),
    },
    riders: {
      total: Number(rd.total || 0),
      active: Number(rd.active || 0),
      online: Number(rd.online || 0),
      effectiveOnline: Number(rd.effective_online || 0),
      available: Number(rd.available || 0),
    },
    offlineThresholdSeconds: thresholdSeconds,
  };
}

async function listAdminOrders({ q, status, limit = 25, offset = 0 } = {}) {
  const conditions = [];
  const params = [];

  if (status) {
    params.push(status);
    conditions.push(`o.status = $${params.length}`);
  }
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    const p = `$${params.length}`;
    conditions.push(
      `(o.order_number ILIKE ${p} ESCAPE '\\' OR r.name ILIKE ${p} ESCAPE '\\' OR cu.full_name ILIKE ${p} ESCAPE '\\')`
    );
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const countRes = await query(
    `SELECT COUNT(*)::int AS total
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     JOIN customers c ON c.id = o.customer_id
     JOIN users cu ON cu.id = c.user_id
     ${whereClause}`,
    params
  );

  const listParams = [...params, limit, offset];
  const limitParam = `$${listParams.length - 1}`;
  const offsetParam = `$${listParams.length}`;

  const res = await query(
    `SELECT o.id, o.order_number, o.status, o.payment_status, o.total_cents,
            o.restaurant_id, r.name AS restaurant_name,
            cu.full_name AS customer_name,
            o.rider_id, ru.full_name AS rider_name,
            (SELECT COUNT(*)::int FROM order_items oi WHERE oi.order_id = o.id) AS item_count,
            o.created_at, o.updated_at
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     JOIN customers c ON c.id = o.customer_id
     JOIN users cu ON cu.id = c.user_id
     LEFT JOIN riders rd ON rd.id = o.rider_id
     LEFT JOIN users ru ON ru.id = rd.user_id
     ${whereClause}
     ORDER BY o.created_at DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams
  );

  return {
    items: res.rows,
    total: Number(countRes.rows[0]?.total || 0),
    limit,
    offset,
  };
}

async function listAdminCustomers({ q, limit = 25, offset = 0 } = {}) {
  const conditions = [];
  const params = [];

  if (q) {
    params.push(`%${escapeLike(q)}%`);
    const p = `$${params.length}`;
    conditions.push(`u.full_name ILIKE ${p} ESCAPE '\\'`);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const countRes = await query(
    `SELECT COUNT(*)::int AS total
     FROM customers c
     JOIN users u ON u.id = c.user_id
     ${whereClause}`,
    params
  );

  const listParams = [...params, limit, offset];
  const limitParam = `$${listParams.length - 1}`;
  const offsetParam = `$${listParams.length}`;

  // Intentionally omit password_hash, phone, default_address, exact coordinates, and raw email.
  const res = await query(
    `SELECT c.id, c.user_id, u.full_name, u.email, u.is_active, c.created_at,
            (SELECT COUNT(*)::int FROM orders o WHERE o.customer_id = c.id) AS order_count
     FROM customers c
     JOIN users u ON u.id = c.user_id
     ${whereClause}
     ORDER BY c.created_at DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams
  );

  return {
    items: res.rows.map((row) => ({
      id: row.id,
      user_id: row.user_id,
      full_name: row.full_name,
      email_masked: maskEmail(row.email),
      is_active: Boolean(row.is_active),
      order_count: Number(row.order_count || 0),
      created_at: row.created_at,
    })),
    total: Number(countRes.rows[0]?.total || 0),
    limit,
    offset,
  };
}

async function listAdminRestaurants({ q, isOpen, limit = 25, offset = 0 } = {}) {
  const conditions = [];
  const params = [];

  if (isOpen === 'true' || isOpen === 'false') {
    params.push(isOpen === 'true');
    conditions.push(`r.is_open = $${params.length}`);
  }
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    const p = `$${params.length}`;
    conditions.push(`(r.name ILIKE ${p} ESCAPE '\\' OR r.cuisine_type ILIKE ${p} ESCAPE '\\')`);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const countRes = await query(
    `SELECT COUNT(*)::int AS total
     FROM restaurants r
     JOIN users u ON u.id = r.user_id
     ${whereClause}`,
    params
  );

  const listParams = [...params, limit, offset];
  const limitParam = `$${listParams.length - 1}`;
  const offsetParam = `$${listParams.length}`;

  const res = await query(
    `SELECT r.id, r.user_id, r.name, r.cuisine_type, r.address,
            r.is_open, u.is_active AS owner_active,
            r.rating, r.prep_time_minutes, r.created_at,
            (SELECT COUNT(*)::int FROM menu_items mi WHERE mi.restaurant_id = r.id) AS menu_item_count,
            (SELECT COUNT(*)::int FROM orders o WHERE o.restaurant_id = r.id) AS order_count
     FROM restaurants r
     JOIN users u ON u.id = r.user_id
     ${whereClause}
     ORDER BY r.created_at DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams
  );

  return {
    items: res.rows.map((row) => ({
      ...row,
      is_open: Boolean(row.is_open),
      owner_active: Boolean(row.owner_active),
      rating: Number(row.rating),
      menu_item_count: Number(row.menu_item_count || 0),
      order_count: Number(row.order_count || 0),
    })),
    total: Number(countRes.rows[0]?.total || 0),
    limit,
    offset,
  };
}

async function listAdminRiders({ q, isAvailable, onlineOnly, limit = 25, offset = 0 } = {}) {
  const thresholdSeconds = config.dispatch.riderOfflineThresholdSeconds;
  const conditions = [];
  const countParams = [];

  if (isAvailable === 'true' || isAvailable === 'false') {
    countParams.push(isAvailable === 'true');
    conditions.push(`rd.is_available = $${countParams.length}`);
  }
  if (onlineOnly === 'true') {
    countParams.push(thresholdSeconds);
    conditions.push(
      `u.is_active = TRUE AND rd.is_online = TRUE AND rd.last_location_at IS NOT NULL AND rd.last_location_at >= NOW() - make_interval(secs => $${countParams.length})`
    );
  }
  if (q) {
    countParams.push(`%${escapeLike(q)}%`);
    const p = `$${countParams.length}`;
    conditions.push(`(u.full_name ILIKE ${p} ESCAPE '\\' OR rd.vehicle_type ILIKE ${p} ESCAPE '\\')`);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const countRes = await query(
    `SELECT COUNT(*)::int AS total
     FROM riders rd
     JOIN users u ON u.id = rd.user_id
     ${whereClause}`,
    countParams
  );

  const listParams = [...countParams, thresholdSeconds, limit, offset];
  const thresholdParam = `$${listParams.length - 2}`;
  const limitParam = `$${listParams.length - 1}`;
  const offsetParam = `$${listParams.length}`;

  // Intentionally omit password_hash, email, phone, and exact rider GPS coordinates.
  const res = await query(
    `SELECT rd.id, rd.user_id, u.full_name, u.is_active,
            rd.vehicle_type, rd.license_plate,
            rd.is_online, rd.is_available,
            rd.active_order_count, rd.max_active_orders,
            rd.last_location_at, rd.created_at,
            (
              u.is_active = TRUE
              AND rd.is_online = TRUE
              AND rd.last_location_at IS NOT NULL
              AND rd.last_location_at >= NOW() - make_interval(secs => ${thresholdParam})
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
     ${whereClause}
     ORDER BY rd.created_at DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams
  );

  return {
    items: res.rows.map((row) => ({
      ...row,
      is_active: Boolean(row.is_active),
      is_online: Boolean(row.is_online),
      effective_online: Boolean(row.effective_online),
      is_available: Boolean(row.is_available),
      pending_offer_count: Number(row.pending_offer_count || 0),
    })),
    total: Number(countRes.rows[0]?.total || 0),
    limit,
    offset,
  };
}

module.exports = {
  maskEmail,
  getPlatformStats,
  listAdminOrders,
  listAdminCustomers,
  listAdminRestaurants,
  listAdminRiders,
};
