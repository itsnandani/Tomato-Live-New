/**
 * Phase 3 (G1) — Genuine Concurrent PostgreSQL Dispatch Race Integration Tests
 * Uses Promise.all across real DB connections to verify row locking, capacity limits,
 * unique offer constraints, single assignment per order, and transaction rollback.
 */
const request = require('supertest');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';

const app = require('../src/app');
const db = require('../src/config/db');
const dispatchService = require('../src/services/dispatch.service');
const { runMigrations } = require('../src/utils/migrate');

let dbAvailable = false;
const ctx = {};
const unique = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

async function createReadyOrder(idSuffix) {
  const orderRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${ctx.customerToken}`)
    .send({
      restaurantId: ctx.restaurantId,
      items: [{ menuItemId: ctx.menuItemId, quantity: 1 }],
      deliveryAddress: `10 Race Way ${idSuffix}, Bengaluru`,
      deliveryLatitude: 12.9716,
      deliveryLongitude: 77.6412,
    });
  expect(orderRes.status).toBe(201);
  const orderId = orderRes.body.data.id;

  // Move to DISPATCHING directly via legal restaurant transitions
  await request(app)
    .patch(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${ctx.restaurantToken}`)
    .send({ status: 'CONFIRMED' });
  await request(app)
    .patch(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${ctx.restaurantToken}`)
    .send({ status: 'PREPARING' });
  await db.query(`UPDATE orders SET status = 'READY_FOR_PICKUP' WHERE id = $1`, [orderId]);
  return orderId;
}

beforeAll(async () => {
  const health = await db.healthCheck();
  if (health.status !== 'ok') {
    console.warn(`PostgreSQL unavailable (${health.message}) — skipping dispatch race tests.`);
    return;
  }
  dbAvailable = true;
  await runMigrations();

  const id = unique();
  const cust = await request(app).post('/api/auth/register/customer').send({
    email: `race_cust_${id}@test.dev`,
    password: 'StrongPassword123',
    fullName: 'Race Customer',
  });
  ctx.customerToken = cust.body.data.token;

  const rest = await request(app).post('/api/auth/register/restaurant').send({
    email: `race_rest_${id}@test.dev`,
    password: 'StrongPassword123',
    fullName: 'Race Owner',
    restaurantName: `Race Kitchen ${id}`,
    cuisineType: 'North Indian',
    address: '100 Race Road, Bengaluru',
    latitude: 12.9784,
    longitude: 77.6408,
  });
  ctx.restaurantToken = rest.body.data.token;
  ctx.restaurantId = rest.body.data.restaurant.id;

  const item = await request(app)
    .post('/api/restaurants/me/menu')
    .set('Authorization', `Bearer ${ctx.restaurantToken}`)
    .send({ name: 'Race Bowl', priceCents: 18000, isVeg: true });
  ctx.menuItemId = item.body.data.id;

  const riderA = await request(app).post('/api/auth/register/rider').send({
    email: `race_rA_${id}@test.dev`,
    password: 'StrongPassword123',
    fullName: 'Race Rider A',
    maxActiveOrders: 1,
  });
  ctx.riderAToken = riderA.body.data.token;
  ctx.riderAId = riderA.body.data.rider.id;
  ctx.riderAUserId = riderA.body.data.user.id;

  const riderB = await request(app).post('/api/auth/register/rider').send({
    email: `race_rB_${id}@test.dev`,
    password: 'StrongPassword123',
    fullName: 'Race Rider B',
    maxActiveOrders: 1,
  });
  ctx.riderBToken = riderB.body.data.token;
  ctx.riderBId = riderB.body.data.rider.id;
  ctx.riderBUserId = riderB.body.data.user.id;
});

afterAll(async () => {
  if (dbAvailable && ctx.restaurantToken) {
    await request(app)
      .patch('/api/restaurants/me/status')
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ isOpen: false })
      .catch(() => {});
  }
  if (dbAvailable && ctx.riderAId && ctx.riderBId) {
    await db
      .query(`UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = ANY($1::uuid[])`, [
        [ctx.riderAId, ctx.riderBId],
      ])
      .catch(() => {});
  }
  await db.closePool();
});

const itDb = (name, fn) =>
  test(name, async () => {
    if (!dbAvailable) return;
    await fn();
  });

describe('Phase 3 (G1) — Concurrent Dispatch Race & Constraint Safety', () => {
  itDb('concurrent dispatchOrder calls for one order create strictly one pending offer', async () => {
    // Bring Rider A online right beside the restaurant (keep Rider B offline)
    await request(app)
      .post('/api/riders/location')
      .set('Authorization', `Bearer ${ctx.riderAToken}`)
      .send({ latitude: 12.9785, longitude: 77.6409, isAvailable: true });
    await db.query(`UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = $1`, [
      ctx.riderBId,
    ]);

    const orderId = await createReadyOrder(unique());

    // Fire 5 simultaneous dispatch attempts against PostgreSQL
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => dispatchService.dispatchOrder(orderId))
    );

    const created = outcomes.filter((o) => o.status === 'OFFER_CREATED');
    const alreadyPending = outcomes.filter((o) => o.status === 'OFFER_ALREADY_PENDING');
    expect(created).toHaveLength(1);
    expect(alreadyPending).toHaveLength(4);

    const pendingCount = await db.query(
      `SELECT COUNT(*)::int AS cnt FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId]
    );
    expect(pendingCount.rows[0].cnt).toBe(1);
  });

  itDb('racing multiple accept attempts on the same offer yields strictly one assignment and rejects wrong rider', async () => {
    const orderId = await createReadyOrder(unique());
    const offerRes = await db.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, attempt_number, distance_km, status, expires_at)
       VALUES ($1, $2, 1, 0.25, 'PENDING', NOW() + INTERVAL '30 seconds')
       RETURNING id`,
      [orderId, ctx.riderAId]
    );
    const offerId = offerRes.rows[0].id;

    // 4 concurrent attempts from Rider A + 2 from Rider B (wrong owner)
    const results = await Promise.allSettled([
      dispatchService.acceptOffer(offerId, ctx.riderAId, ctx.riderAUserId),
      dispatchService.acceptOffer(offerId, ctx.riderAId, ctx.riderAUserId),
      dispatchService.acceptOffer(offerId, ctx.riderAId, ctx.riderAUserId),
      dispatchService.acceptOffer(offerId, ctx.riderAId, ctx.riderAUserId),
      dispatchService.acceptOffer(offerId, ctx.riderBId, ctx.riderBUserId),
      dispatchService.acceptOffer(offerId, ctx.riderBId, ctx.riderBUserId),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(5);

    const codes = rejected.map((r) => r.reason.code);
    expect(codes.filter((c) => c === 'OFFER_FORBIDDEN')).toHaveLength(2);
    expect(codes.filter((c) => c === 'OFFER_NOT_PENDING')).toHaveLength(3);

    const ord = await db.query('SELECT status, rider_id FROM orders WHERE id = $1', [orderId]);
    expect(ord.rows[0]).toEqual({ status: 'ASSIGNED', rider_id: ctx.riderAId });

    const rider = await db.query('SELECT active_order_count FROM riders WHERE id = $1', [
      ctx.riderAId,
    ]);
    expect(rider.rows[0].active_order_count).toBe(1);
  });

  itDb('racing simultaneous acceptOffer calls against one rider capacity=1 never exceeds capacity', async () => {
    // Use fresh Rider B with max_active_orders = 1, active_order_count = 0
    await db.query(
      `UPDATE riders SET active_order_count = 0, max_active_orders = 1 WHERE id = $1`,
      [ctx.riderBId]
    );

    const orderIds = await Promise.all([
      createReadyOrder(unique()),
      createReadyOrder(unique()),
      createReadyOrder(unique()),
    ]);

    const offers = [];
    for (const oid of orderIds) {
      const res = await db.query(
        `INSERT INTO dispatch_offers (order_id, rider_id, attempt_number, distance_km, status, expires_at)
         VALUES ($1, $2, 1, 0.4, 'PENDING', NOW() + INTERVAL '30 seconds')
         RETURNING id`,
        [oid, ctx.riderBId]
      );
      offers.push(res.rows[0].id);
    }

    // Fire all 3 acceptOffer calls simultaneously for the SAME capacity-1 rider
    const results = await Promise.allSettled(
      offers.map((offerId) =>
        dispatchService.acceptOffer(offerId, ctx.riderBId, ctx.riderBUserId)
      )
    );

    const succeeded = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(2);
    expect(failed.every((r) => r.reason.code === 'RIDER_CAPACITY_EXCEEDED')).toBe(true);

    const riderAfter = await db.query(
      'SELECT active_order_count, max_active_orders FROM riders WHERE id = $1',
      [ctx.riderBId]
    );
    expect(riderAfter.rows[0].active_order_count).toBe(1);
    expect(riderAfter.rows[0].active_order_count).toBeLessThanOrEqual(
      riderAfter.rows[0].max_active_orders
    );

    const ordCheck = await db.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'ASSIGNED' AND rider_id = $2)::int AS assigned,
              COUNT(*) FILTER (WHERE rider_id IS NULL)::int AS unassigned
       FROM orders WHERE id = ANY($1::uuid[])`,
      [orderIds, ctx.riderBId]
    );
    expect(ordCheck.rows[0]).toEqual({ assigned: 1, unassigned: 2 });
  });

  itDb('enforces DB capacity CHECK constraint, unique pending-offer index, and transaction rollback on acceptOffer failure', async () => {
    // 1. Direct DB CHECK constraint prevents active_order_count > max_active_orders
    await expect(
      db.query(`UPDATE riders SET active_order_count = max_active_orders + 1 WHERE id = $1`, [
        ctx.riderBId,
      ])
    ).rejects.toMatchObject({ code: '23514' });

    // 2. Direct DB partial unique index prevents duplicate PENDING offers per order
    const orderId = await createReadyOrder(unique());
    const offer1 = await db.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, attempt_number, distance_km, status, expires_at)
       VALUES ($1, $2, 1, 0.3, 'PENDING', NOW() + INTERVAL '30 seconds')
       RETURNING id`,
      [orderId, ctx.riderAId]
    );
    await expect(
      db.query(
        `INSERT INTO dispatch_offers (order_id, rider_id, attempt_number, distance_km, status, expires_at)
         VALUES ($1, $2, 2, 0.5, 'PENDING', NOW() + INTERVAL '30 seconds')`,
        [orderId, ctx.riderBId]
      )
    ).rejects.toMatchObject({ code: '23505' });

    // 3. Transaction rollback on injected error during acceptOffer leaves offer PENDING & order unassigned
    await db.query(`UPDATE riders SET active_order_count = 0, max_active_orders = 2 WHERE id = $1`, [
      ctx.riderAId,
    ]);
    const pool = db.getPool();
    const origConnect = pool.connect.bind(pool);
    const spy = jest.spyOn(pool, 'connect').mockImplementation(async () => {
      const client = await origConnect();
      const origQuery = client.query.bind(client);
      client.query = async (sql, params) => {
        if (typeof sql === 'string' && sql.includes('SET active_order_count = active_order_count + 1')) {
          client.query = origQuery;
          throw new Error('Injected failure updating rider active_order_count');
        }
        return origQuery(sql, params);
      };
      return client;
    });

    try {
      await expect(
        dispatchService.acceptOffer(offer1.rows[0].id, ctx.riderAId, ctx.riderAUserId)
      ).rejects.toThrow('Injected failure updating rider active_order_count');
    } finally {
      spy.mockRestore();
    }

    const offerAfter = await db.query('SELECT status FROM dispatch_offers WHERE id = $1', [
      offer1.rows[0].id,
    ]);
    expect(offerAfter.rows[0].status).toBe('PENDING');

    const ordAfter = await db.query('SELECT status, rider_id FROM orders WHERE id = $1', [orderId]);
    expect(ordAfter.rows[0]).toEqual({ status: 'READY_FOR_PICKUP', rider_id: null });

    const riderAfter = await db.query('SELECT active_order_count FROM riders WHERE id = $1', [
      ctx.riderAId,
    ]);
    expect(riderAfter.rows[0].active_order_count).toBe(0);
  });

  itDb('capacity-exceeded acceptance cancels the unusable pending offer and immediately reassigns to another eligible rider', async () => {
    const id = unique();
    const riderC = await request(app).post('/api/auth/register/rider').send({
      email: `race_rC_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Race Rider C',
      maxActiveOrders: 2,
    });
    const riderCId = riderC.body.data.rider.id;
    const riderCToken = riderC.body.data.token;

    try {
      // Ensure Rider A is at full capacity (1/1) and Rider C is online with spare capacity
      await db.query(
        `UPDATE riders SET is_online = TRUE, is_available = TRUE, max_active_orders = 1, active_order_count = 1, last_location_at = NOW(), current_latitude = 12.9785, current_longitude = 77.6409 WHERE id = $1`,
        [ctx.riderAId]
      );
      await db.query(
        `UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = $1`,
        [ctx.riderBId]
      );
      await request(app)
        .post('/api/riders/location')
        .set('Authorization', `Bearer ${riderCToken}`)
        .send({ latitude: 12.979, longitude: 77.641, isAvailable: true });

      const orderId = await createReadyOrder(id);
      const staleOffer = await db.query(
        `INSERT INTO dispatch_offers (order_id, rider_id, attempt_number, distance_km, status, expires_at)
         VALUES ($1, $2, 1, 0.1, 'PENDING', NOW() + INTERVAL '30 seconds')
         RETURNING id`,
        [orderId, ctx.riderAId]
      );

      await expect(
        dispatchService.acceptOffer(staleOffer.rows[0].id, ctx.riderAId, ctx.riderAUserId)
      ).rejects.toMatchObject({ statusCode: 409, code: 'RIDER_CAPACITY_EXCEEDED' });

      // Old offer MUST be CANCELLED (not stuck PENDING!)
      const oldOffer = await db.query('SELECT status FROM dispatch_offers WHERE id = $1', [
        staleOffer.rows[0].id,
      ]);
      expect(oldOffer.rows[0].status).toBe('CANCELLED');

      // Reassignment immediately created a new PENDING offer for Rider C
      const newOffer = await db.query(
        `SELECT id, rider_id, status FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId]
      );
      expect(newOffer.rowCount).toBe(1);
      expect(newOffer.rows[0].rider_id).toBe(riderCId);
    } finally {
      await db.query(`UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = $1`, [
        riderCId,
      ]);
      await db.query(
        `UPDATE riders SET is_online = FALSE, is_available = FALSE, active_order_count = 0, max_active_orders = 2 WHERE id = $1`,
        [ctx.riderAId]
      );
    }
  });

  itDb('concurrent dispatch requests select distinct eligible riders instead of returning NO_RIDERS_AVAILABLE', async () => {
    const id = unique();
    // Isolate from other riders in local DB
    await db.query(
      `UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = ANY($1::uuid[])`,
      [[ctx.riderAId, ctx.riderBId]]
    );

    const riderIds = [];
    for (let i = 0; i < 6; i += 1) {
      const reg = await request(app).post('/api/auth/register/rider').send({
        email: `race_pool_${id}_${i}@test.dev`,
        password: 'StrongPassword123',
        fullName: `Pool Rider ${i}`,
        maxActiveOrders: 1,
      });
      const rid = reg.body.data.rider.id;
      riderIds.push(rid);
      await request(app)
        .post('/api/riders/location')
        .set('Authorization', `Bearer ${reg.body.data.token}`)
        .send({
          latitude: 12.9784 + i * 0.0005,
          longitude: 77.6408 + i * 0.0005,
          isAvailable: true,
        });
    }

    try {
      const orderIds = await Promise.all(
        Array.from({ length: 6 }, (_, i) => createReadyOrder(`${id}_${i}`))
      );

      // Fire all 6 dispatches simultaneously
      const outcomes = await Promise.all(orderIds.map((oid) => dispatchService.dispatchOrder(oid)));
      const created = outcomes.filter((o) => o.status === 'OFFER_CREATED');
      expect(created).toHaveLength(6);

      // Each of the 6 riders received exactly 1 offer (zero lock-all starvation!)
      const chosenRiders = new Set(created.map((o) => o.offer.rider_id));
      expect(chosenRiders.size).toBe(6);
    } finally {
      await db.query(
        `UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = ANY($1::uuid[])`,
        [riderIds]
      );
    }
  });

  itDb('sweepReadyOrdersForDispatch skips cleanly when no riders exist, recovers once a rider comes online, and prevents duplicate offers under concurrent sweeps', async () => {
    const id = unique();
    // Ensure zero test riders from this suite are online
    await db.query(
      `UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = ANY($1::uuid[])`,
      [[ctx.riderAId, ctx.riderBId]]
    );

    // Use a distinct region (Mumbai) so leftover Bengaluru orders in local DB cannot steal or
    // head-of-line block this isolated recovery test.
    const isoRest = await request(app).post('/api/auth/register/restaurant').send({
      email: `race_rec_rest_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Recovery Rest Owner',
      restaurantName: `Recovery Kitchen ${id}`,
      cuisineType: 'Fast Food',
      address: '1 Recovery Road, Mumbai',
      latitude: 19.076,
      longitude: 72.8777,
    });
    const isoRestToken = isoRest.body.data.token;
    const isoRestId = isoRest.body.data.restaurant.id;

    const isoItem = await request(app)
      .post('/api/restaurants/me/menu')
      .set('Authorization', `Bearer ${isoRestToken}`)
      .send({ name: 'Recovery Wrap', priceCents: 15000, isVeg: true });

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({
        restaurantId: isoRestId,
        items: [{ menuItemId: isoItem.body.data.id, quantity: 1 }],
        deliveryAddress: `10 Recovery Way ${id}, Mumbai`,
        deliveryLatitude: 19.077,
        deliveryLongitude: 72.878,
      });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.data.id;

    await request(app)
      .patch(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${isoRestToken}`)
      .send({ status: 'CONFIRMED' });
    await request(app)
      .patch(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${isoRestToken}`)
      .send({ status: 'PREPARING' });
    await db.query(`UPDATE orders SET status = 'READY_FOR_PICKUP' WHERE id = $1`, [orderId]);

    // Immediate dispatch fails gracefully with NO_RIDERS_AVAILABLE
    const initial = await dispatchService.dispatchOrder(orderId);
    expect(initial.status).toBe('NO_RIDERS_AVAILABLE');

    const histBefore = await db.query(
      'SELECT COUNT(*)::int AS cnt FROM order_history WHERE order_id = $1',
      [orderId]
    );

    // Recovery sweep exits immediately without hammering orders/order_history
    const skipSweep = await dispatchService.sweepReadyOrdersForDispatch({ minAgeSeconds: 0 });
    expect(skipSweep.skipped).toBe(true);
    expect(skipSweep.reason).toBe('NO_ELIGIBLE_RIDERS');
    expect(skipSweep.attempted).toBe(0);

    const histAfterSkip = await db.query(
      'SELECT COUNT(*)::int AS cnt FROM order_history WHERE order_id = $1',
      [orderId]
    );
    expect(histAfterSkip.rows[0].cnt).toBe(histBefore.rows[0].cnt);

    // Bring one fresh capacity-1 rider online near the isolated Mumbai restaurant
    const rReg = await request(app).post('/api/auth/register/rider').send({
      email: `race_rec_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Recovery Rider',
      maxActiveOrders: 1,
    });
    const recRiderId = rReg.body.data.rider.id;

    try {
      await request(app)
        .post('/api/riders/location')
        .set('Authorization', `Bearer ${rReg.body.data.token}`)
        .send({ latitude: 19.0761, longitude: 72.8778, isAvailable: true });

      // Race 3 concurrent recovery sweeps — strictly 1 pending offer created, no duplicates,
      // and leftover Bengaluru orders with no nearby rider do not block this recovery!
      const sweepResults = await Promise.all([
        dispatchService.sweepReadyOrdersForDispatch({ minAgeSeconds: 0, limit: 25 }),
        dispatchService.sweepReadyOrdersForDispatch({ minAgeSeconds: 0, limit: 25 }),
        dispatchService.sweepReadyOrdersForDispatch({ minAgeSeconds: 0, limit: 25 }),
      ]);
      const totalOffersCreated = sweepResults.reduce((s, r) => s + r.offersCreated, 0);
      expect(totalOffersCreated).toBe(1);

      const pendingOffers = await db.query(
        `SELECT id, rider_id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId]
      );
      expect(pendingOffers.rowCount).toBe(1);
      expect(pendingOffers.rows[0].rider_id).toBe(recRiderId);

      // Re-running sweep creates 0 duplicates
      const repeatSweep = await dispatchService.sweepReadyOrdersForDispatch({ minAgeSeconds: 0 });
      expect(repeatSweep.offersCreated).toBe(0);
    } finally {
      await db.query(
        `UPDATE orders SET status = 'CANCELLED', version = version + 1 WHERE id = $1 AND status IN ('READY_FOR_PICKUP', 'DISPATCHING')`,
        [orderId]
      );
      await db.query(`UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = $1`, [
        recRiderId,
      ]);
      await request(app)
        .patch('/api/restaurants/me/status')
        .set('Authorization', `Bearer ${isoRestToken}`)
        .send({ isOpen: false })
        .catch(() => {});
    }
  });

  itDb('findNearestEligibleRider never offers to an inactive user account and still selects an active eligible rider', async () => {
    const id = unique();

    // Isolated region (Chennai) so no other local test riders interfere
    const isoRest = await request(app).post('/api/auth/register/restaurant').send({
      email: `race_inact_rest_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Inactive Check Owner',
      restaurantName: `Inactive Check Kitchen ${id}`,
      cuisineType: 'South Indian',
      address: '1 Anna Salai, Chennai',
      latitude: 13.0827,
      longitude: 80.2707,
    });
    expect(isoRest.status).toBe(201);
    const isoRestToken = isoRest.body.data.token;
    const isoRestId = isoRest.body.data.restaurant.id;

    const isoItem = await request(app)
      .post('/api/restaurants/me/menu')
      .set('Authorization', `Bearer ${isoRestToken}`)
      .send({ name: 'Dosa Combo', priceCents: 14000, isVeg: true });
    expect(isoItem.status).toBe(201);

    const inactiveReg = await request(app).post('/api/auth/register/rider').send({
      email: `race_inact_r_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Inactive Rider',
      maxActiveOrders: 2,
    });
    expect(inactiveReg.status).toBe(201);
    const inactiveRiderId = inactiveReg.body.data.rider.id;
    const inactiveUserId = inactiveReg.body.data.user.id;

    const activeReg = await request(app).post('/api/auth/register/rider').send({
      email: `race_act_r_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Active Rider',
      maxActiveOrders: 2,
    });
    expect(activeReg.status).toBe(201);
    const activeRiderId = activeReg.body.data.rider.id;

    try {
      // Place inactive rider closer to restaurant, online, available, and with a fresh GPS ping
      await request(app)
        .post('/api/riders/location')
        .set('Authorization', `Bearer ${inactiveReg.body.data.token}`)
        .send({ latitude: 13.0828, longitude: 80.2708, isAvailable: true });
      await db.query(`UPDATE users SET is_active = FALSE WHERE id = $1`, [inactiveUserId]);

      const order1Res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${ctx.customerToken}`)
        .send({
          restaurantId: isoRestId,
          items: [{ menuItemId: isoItem.body.data.id, quantity: 1 }],
          deliveryAddress: `10 Mount Road ${id}, Chennai`,
          deliveryLatitude: 13.09,
          deliveryLongitude: 80.28,
        });
      expect(order1Res.status).toBe(201);
      const order1Id = order1Res.body.data.id;

      await request(app)
        .patch(`/api/orders/${order1Id}/status`)
        .set('Authorization', `Bearer ${isoRestToken}`)
        .send({ status: 'CONFIRMED' });
      await request(app)
        .patch(`/api/orders/${order1Id}/status`)
        .set('Authorization', `Bearer ${isoRestToken}`)
        .send({ status: 'PREPARING' });
      await db.query(`UPDATE orders SET status = 'READY_FOR_PICKUP' WHERE id = $1`, [order1Id]);

      // Only the inactive rider is nearby -> must NOT receive an offer
      const noRiderResult = await dispatchService.dispatchOrder(order1Id);
      expect(noRiderResult.status).toBe('NO_RIDERS_AVAILABLE');

      const inactiveOffers = await db.query(
        `SELECT id FROM dispatch_offers WHERE order_id = $1 AND rider_id = $2`,
        [order1Id, inactiveRiderId]
      );
      expect(inactiveOffers.rowCount).toBe(0);

      // Bring an active rider online slightly farther away than the inactive rider
      await request(app)
        .post('/api/riders/location')
        .set('Authorization', `Bearer ${activeReg.body.data.token}`)
        .send({ latitude: 13.085, longitude: 80.273, isAvailable: true });

      const assignedResult = await dispatchService.dispatchOrder(order1Id);
      expect(assignedResult.status).toBe('OFFER_CREATED');
      expect(assignedResult.offer.rider_id).toBe(activeRiderId);
      expect(assignedResult.rider.id).toBe(activeRiderId);
      expect(assignedResult.offer.rider_id).not.toBe(inactiveRiderId);

      const offersAfter = await db.query(
        `SELECT rider_id FROM dispatch_offers WHERE order_id = $1`,
        [order1Id]
      );
      expect(offersAfter.rowCount).toBe(1);
      expect(offersAfter.rows[0].rider_id).toBe(activeRiderId);
    } finally {
      await db.query(
        `UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = ANY($1::uuid[])`,
        [[inactiveRiderId, activeRiderId]]
      );
      await request(app)
        .patch('/api/restaurants/me/status')
        .set('Authorization', `Bearer ${isoRestToken}`)
        .send({ isOpen: false })
        .catch(() => {});
    }
  });
});
