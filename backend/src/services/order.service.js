const config = require('../config/env');
const { query, withTransaction } = require('../config/db');
const { sha256Hex, generateOrderNumber } = require('../utils/crypto');
const { badRequest, notFound, forbidden, conflict } = require('../utils/errors');
const { assertTransitionAllowed, ACTIVE_RIDER_STATUSES } = require('./orderState');
const { calculateOrderEta } = require('./eta.service');
const { haversineDistanceKm, isValidCoordinates } = require('../utils/geo');

function buildRequestHash(customerId, payload) {
  const canonical = {
    customerId,
    restaurantId: payload.restaurantId,
    items: [...payload.items]
      .sort((a, b) => a.menuItemId.localeCompare(b.menuItemId))
      .map((i) => ({ menuItemId: i.menuItemId, quantity: i.quantity })),
    deliveryAddress: payload.deliveryAddress,
    deliveryLatitude: Number(payload.deliveryLatitude.toFixed(6)),
    deliveryLongitude: Number(payload.deliveryLongitude.toFixed(6)),
    specialInstructions: payload.specialInstructions || '',
  };
  return sha256Hex(canonical);
}

async function fetchOrderFull(clientOrDb, orderId) {
  const orderRes = await clientOrDb.query(
    `SELECT o.*,
            r.name AS restaurant_name, r.address AS restaurant_address,
            r.latitude AS restaurant_latitude, r.longitude AS restaurant_longitude,
            r.prep_time_minutes,
            cu.full_name AS customer_name, cu.phone AS customer_phone,
            ru.full_name AS rider_name, ru.phone AS rider_phone,
            rd.vehicle_type AS rider_vehicle_type, rd.license_plate AS rider_license_plate,
            rd.current_latitude AS rider_latitude, rd.current_longitude AS rider_longitude,
            rd.last_location_at AS rider_last_location_at, rd.is_online AS rider_is_online,
            p.id AS payment_id, p.provider AS payment_provider, p.provider_payment_id, p.status AS payment_record_status
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     JOIN customers c ON c.id = o.customer_id
     JOIN users cu ON cu.id = c.user_id
     LEFT JOIN riders rd ON rd.id = o.rider_id
     LEFT JOIN users ru ON ru.id = rd.user_id
     LEFT JOIN payments p ON p.order_id = o.id
     WHERE o.id = $1`,
    [orderId]
  );

  if (orderRes.rowCount === 0) return null;
  const order = orderRes.rows[0];

  const [itemsRes, historyRes] = await Promise.all([
    clientOrDb.query(
      `SELECT id, menu_item_id, item_name, unit_price_cents, quantity, line_total_cents
       FROM order_items WHERE order_id = $1 ORDER BY created_at ASC`,
      [orderId]
    ),
    clientOrDb.query(
      `SELECT id, from_status, to_status, changed_by_user_id, changed_by_role, note, created_at
       FROM order_history WHERE order_id = $1 ORDER BY created_at ASC`,
      [orderId]
    ),
  ]);

  const eta = calculateOrderEta(
    order,
    {
      latitude: order.restaurant_latitude,
      longitude: order.restaurant_longitude,
      prep_time_minutes: order.prep_time_minutes,
    },
    order.rider_id
      ? {
          current_latitude: order.rider_latitude,
          current_longitude: order.rider_longitude,
        }
      : null
  );

  return {
    ...order,
    items: itemsRes.rows,
    history: historyRes.rows,
    eta,
  };
}

function assertOrderAccess(order, user) {
  if (user.role === 'admin') return true;
  if (user.role === 'customer' && order.customer_id === user.customerId) return true;
  if (user.role === 'restaurant' && order.restaurant_id === user.restaurantId) return true;
  if (user.role === 'rider' && order.rider_id === user.riderId) return true;
  throw forbidden('You do not have access to this order', 'ORDER_ACCESS_DENIED');
}

async function createOrder(user, payload, idempotencyKeyRaw = null) {
  const idempotencyKey = idempotencyKeyRaw ? String(idempotencyKeyRaw).trim() : null;
  if (idempotencyKey && idempotencyKey.length > 128) {
    throw badRequest('Idempotency-Key must be at most 128 characters');
  }

  const requestHash = buildRequestHash(user.customerId, payload);

  try {
    const result = await withTransaction(async (client) => {
      // Idempotency check inside transaction
      if (idempotencyKey) {
        const existingRes = await client.query(
          `SELECT id, request_hash FROM orders
           WHERE customer_id = $1 AND idempotency_key = $2`,
          [user.customerId, idempotencyKey]
        );
        if (existingRes.rowCount > 0) {
          const existing = existingRes.rows[0];
          if (existing.request_hash && existing.request_hash !== requestHash) {
            throw conflict(
              'Idempotency-Key was already used with a different order payload',
              'IDEMPOTENCY_KEY_REUSED'
            );
          }
          const order = await fetchOrderFull(client, existing.id);
          return { order, idempotentReplay: true };
        }
      }

      // Check restaurant exists & is open
      const restRes = await client.query(
        'SELECT id, name, is_open, latitude, longitude, prep_time_minutes FROM restaurants WHERE id = $1',
        [payload.restaurantId]
      );
      if (restRes.rowCount === 0) {
        throw notFound('Restaurant not found');
      }
      const restaurant = restRes.rows[0];
      if (!restaurant.is_open) {
        throw badRequest('Restaurant is currently closed', null, 'RESTAURANT_CLOSED');
      }

      if (!isValidCoordinates(payload.deliveryLatitude, payload.deliveryLongitude)) {
        throw badRequest('Valid delivery coordinates are required', null, 'INVALID_COORDINATES');
      }
      const restLat = Number(restaurant.latitude);
      const restLng = Number(restaurant.longitude);
      if (isValidCoordinates(restLat, restLng)) {
        const distanceKm = haversineDistanceKm(
          restLat,
          restLng,
          payload.deliveryLatitude,
          payload.deliveryLongitude
        );
        const maxDeliveryRadiusKm = config.orders.maxDeliveryRadiusKm;
        if (distanceKm > maxDeliveryRadiusKm) {
          throw badRequest(
            `Delivery destination is ${distanceKm.toFixed(1)} km from ${restaurant.name} (maximum serviceable radius is ${maxDeliveryRadiusKm} km)`,
            { distanceKm, maxDeliveryRadiusKm },
            'OUT_OF_DELIVERY_RANGE'
          );
        }
      }

      // Merge duplicate menuItemIds in the request
      const qtyByItem = new Map();
      for (const item of payload.items) {
        qtyByItem.set(item.menuItemId, (qtyByItem.get(item.menuItemId) || 0) + item.quantity);
      }
      const itemIds = [...qtyByItem.keys()];

      const menuRes = await client.query(
        `SELECT id, name, price_cents, is_available, restaurant_id
         FROM menu_items
         WHERE id = ANY($1::uuid[])`,
        [itemIds]
      );

      if (menuRes.rowCount !== itemIds.length) {
        throw badRequest('One or more menu items were not found', null, 'MENU_ITEM_NOT_FOUND');
      }

      let subtotalCents = 0;
      const orderLines = [];
      for (const menuItem of menuRes.rows) {
        if (menuItem.restaurant_id !== payload.restaurantId) {
          throw badRequest(
            `Menu item '${menuItem.name}' does not belong to the selected restaurant`,
            null,
            'CROSS_RESTAURANT_ITEM'
          );
        }
        if (!menuItem.is_available) {
          throw badRequest(
            `Menu item '${menuItem.name}' is currently unavailable`,
            null,
            'MENU_ITEM_UNAVAILABLE'
          );
        }
        const qty = qtyByItem.get(menuItem.id);
        const lineTotal = menuItem.price_cents * qty;
        subtotalCents += lineTotal;
        orderLines.push({
          menuItemId: menuItem.id,
          name: menuItem.name,
          unitPriceCents: menuItem.price_cents,
          quantity: qty,
          lineTotalCents: lineTotal,
        });
      }

      const deliveryFeeCents = config.dispatch.deliveryFeeCents;
      const taxCents = Math.round((subtotalCents * config.dispatch.taxRateBps) / 10000);
      const totalCents = subtotalCents + deliveryFeeCents + taxCents;

      const etaPreview = calculateOrderEta(
        {
          status: 'PLACED',
          delivery_latitude: payload.deliveryLatitude,
          delivery_longitude: payload.deliveryLongitude,
          created_at: new Date().toISOString(),
        },
        restaurant,
        null
      );

      const orderRes = await client.query(
        `INSERT INTO orders (
           order_number, customer_id, restaurant_id, status, payment_status,
           delivery_address, delivery_latitude, delivery_longitude,
           subtotal_cents, delivery_fee_cents, tax_cents, total_cents,
           special_instructions, idempotency_key, request_hash, estimated_delivery_at
         ) VALUES (
           $1, $2, $3, 'PLACED', 'PENDING',
           $4, $5, $6,
           $7, $8, $9, $10,
           $11, $12, $13, $14
         )
         RETURNING id`,
        [
          generateOrderNumber(),
          user.customerId,
          payload.restaurantId,
          payload.deliveryAddress,
          payload.deliveryLatitude,
          payload.deliveryLongitude,
          subtotalCents,
          deliveryFeeCents,
          taxCents,
          totalCents,
          payload.specialInstructions || '',
          idempotencyKey,
          requestHash,
          etaPreview.estimatedDeliveryAt,
        ]
      );

      const orderId = orderRes.rows[0].id;

      for (const line of orderLines) {
        await client.query(
          `INSERT INTO order_items (order_id, menu_item_id, item_name, unit_price_cents, quantity, line_total_cents)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [orderId, line.menuItemId, line.name, line.unitPriceCents, line.quantity, line.lineTotalCents]
        );
      }

      await client.query(
        `INSERT INTO order_history (order_id, from_status, to_status, changed_by_user_id, changed_by_role, note)
         VALUES ($1, NULL, 'PLACED', $2, 'customer', 'Order placed by customer')`,
        [orderId, user.id]
      );

      const order = await fetchOrderFull(client, orderId);
      return { order, idempotentReplay: false };
    });

    return result;
  } catch (err) {
    // Handle concurrent duplicate Idempotency-Key race gracefully via unique index
    if (err.code === '23505' && idempotencyKey) {
      const existing = await query(
        `SELECT id, request_hash FROM orders
         WHERE customer_id = $1 AND idempotency_key = $2`,
        [user.customerId, idempotencyKey]
      );
      if (existing.rowCount > 0) {
        if (existing.rows[0].request_hash !== requestHash) {
          throw conflict(
            'Idempotency-Key was already used with a different order payload',
            'IDEMPOTENCY_KEY_REUSED'
          );
        }
        const order = await fetchOrderFull({ query }, existing.rows[0].id);
        return { order, idempotentReplay: true };
      }
    }
    throw err;
  }
}

async function listOrdersForUser(user, { status, limit = 25, offset = 0 } = {}) {
  const conditions = [];
  const params = [];

  if (user.role === 'customer') {
    params.push(user.customerId);
    conditions.push(`o.customer_id = $${params.length}`);
  } else if (user.role === 'restaurant') {
    params.push(user.restaurantId);
    conditions.push(`o.restaurant_id = $${params.length}`);
  } else if (user.role === 'rider') {
    params.push(user.riderId);
    conditions.push(`o.rider_id = $${params.length}`);
  } else if (user.role !== 'admin') {
    throw forbidden('You do not have access to list orders', 'ORDER_ACCESS_DENIED');
  }

  if (status) {
    params.push(status);
    conditions.push(`o.status = $${params.length}`);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(limit);
  const limitParam = `$${params.length}`;
  params.push(offset);
  const offsetParam = `$${params.length}`;

  const res = await query(
    `SELECT o.*, r.name AS restaurant_name, r.address AS restaurant_address,
            cu.full_name AS customer_name, ru.full_name AS rider_name,
            (SELECT COALESCE(json_agg(json_build_object(
               'id', oi.id,
               'menu_item_id', oi.menu_item_id,
               'item_name', oi.item_name,
               'unit_price_cents', oi.unit_price_cents,
               'quantity', oi.quantity,
               'line_total_cents', oi.line_total_cents
             )), '[]'::json) FROM order_items oi WHERE oi.order_id = o.id) AS items
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     JOIN customers c ON c.id = o.customer_id
     JOIN users cu ON cu.id = c.user_id
     LEFT JOIN riders rd ON rd.id = o.rider_id
     LEFT JOIN users ru ON ru.id = rd.user_id
     ${whereClause}
     ORDER BY o.created_at DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    params
  );

  return res.rows;
}

async function getOrderById(orderId, user) {
  const order = await fetchOrderFull({ query }, orderId);
  if (!order) {
    throw notFound('Order not found');
  }
  assertOrderAccess(order, user);
  return order;
}

async function getOrderHistory(orderId, user) {
  const orderRes = await query(
    'SELECT id, customer_id, restaurant_id, rider_id FROM orders WHERE id = $1',
    [orderId]
  );
  if (orderRes.rowCount === 0) {
    throw notFound('Order not found');
  }
  assertOrderAccess(orderRes.rows[0], user);

  const histRes = await query(
    `SELECT id, from_status, to_status, changed_by_user_id, changed_by_role, note, created_at
     FROM order_history
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId]
  );
  return histRes.rows;
}

async function updateOrderStatus(orderId, nextStatus, actor, { note, reason } = {}) {
  return withTransaction(async (client) => {
    const res = await client.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    if (res.rowCount === 0) {
      throw notFound('Order not found');
    }

    const order = res.rows[0];
    if (actor.role !== 'system') {
      assertOrderAccess(order, actor);
    }

    assertTransitionAllowed(order.status, nextStatus, actor.role);

    const prevStatus = order.status;
    await client.query(
      `UPDATE orders
       SET status = $1::varchar,
           cancelled_reason = CASE WHEN $1::text = 'CANCELLED' THEN COALESCE($2::text, cancelled_reason) ELSE cancelled_reason END,
           version = version + 1
       WHERE id = $3`,
      [nextStatus, reason || note || null, orderId]
    );

    // Free rider capacity when an assigned order completes or gets cancelled
    if (
      order.rider_id &&
      ACTIVE_RIDER_STATUSES.has(prevStatus) &&
      (nextStatus === 'DELIVERED' || nextStatus === 'CANCELLED')
    ) {
      await client.query(
        `UPDATE riders
         SET active_order_count = GREATEST(active_order_count - 1, 0)
         WHERE id = $1`,
        [order.rider_id]
      );
    }

    // Cancel any open dispatch offer if the order is cancelled
    if (nextStatus === 'CANCELLED') {
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'CANCELLED', responded_at = NOW()
         WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId]
      );
    }

    await client.query(
      `INSERT INTO order_history (order_id, from_status, to_status, changed_by_user_id, changed_by_role, note)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        orderId,
        prevStatus,
        nextStatus,
        actor.id || null,
        actor.role,
        note || reason || `Status updated to ${nextStatus}`,
      ]
    );

    return fetchOrderFull(client, orderId);
  });
}

module.exports = {
  createOrder,
  listOrdersForUser,
  getOrderById,
  getOrderHistory,
  updateOrderStatus,
  fetchOrderFull,
  assertOrderAccess,
};
