/**
 * Phase 1 (M1) — Admin Role, Authorization & Privilege Escalation Tests
 * Runs against local PostgreSQL; verifies migration 002_add_admin_role.sql.
 */
const bcrypt = require('bcryptjs');
const request = require('supertest');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';

const app = require('../src/app');
const db = require('../src/config/db');
const { authorize, VALID_ROLES } = require('../src/middleware/auth');
const { assertTransitionAllowed } = require('../src/services/orderState');
const { runMigrations } = require('../src/utils/migrate');

let dbAvailable = false;
const ctx = {};
const unique = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

beforeAll(async () => {
  const health = await db.healthCheck();
  if (health.status !== 'ok') {
    console.warn(`PostgreSQL unavailable (${health.message}) — skipping admin role DB tests.`);
    return;
  }
  dbAvailable = true;
  await runMigrations();
});

afterAll(async () => {
  if (dbAvailable && ctx.restaurantToken) {
    await request(app)
      .patch('/api/restaurants/me/status')
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ isOpen: false })
      .catch(() => {});
  }
  await db.closePool();
});

const itDb = (name, fn) =>
  test(name, async () => {
    if (!dbAvailable) return;
    await fn();
  });

describe('Phase 1 (M1) — Admin Role & Privilege Escalation Prevention', () => {
  test('VALID_ROLES includes customer, restaurant, rider, and admin; authorize rejects non-admin', () => {
    expect(VALID_ROLES).toEqual(['customer', 'restaurant', 'rider', 'admin']);

    const guard = authorize('admin');
    const nextAdmin = jest.fn();
    guard({ user: { role: 'admin' } }, {}, nextAdmin);
    expect(nextAdmin).toHaveBeenCalledWith();

    for (const role of ['customer', 'restaurant', 'rider']) {
      const nextDenied = jest.fn();
      guard({ user: { role } }, {}, nextDenied);
      expect(nextDenied.mock.calls[0][0]).toMatchObject({ statusCode: 403, code: 'ROLE_FORBIDDEN' });
    }
  });

  test('order state machine grants admin legal transitions while still rejecting illegal jumps', () => {
    expect(() => assertTransitionAllowed('PLACED', 'CONFIRMED', 'admin')).not.toThrow();
    expect(() => assertTransitionAllowed('CONFIRMED', 'PREPARING', 'admin')).not.toThrow();
    expect(() => assertTransitionAllowed('PLACED', 'DELIVERED', 'admin')).toThrow(/Invalid order status transition/i);
    expect(() => assertTransitionAllowed('PLACED', 'CONFIRMED', 'customer')).toThrow(/cannot transition/i);
  });

  itDb('public registration cannot create admin accounts or escalate role', async () => {
    const id = unique();

    // Even when role: "admin" is injected in registration payload, user is created as customer
    const regCust = await request(app).post('/api/auth/register/customer').send({
      email: `esc_cust_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Escalation Attempt',
      role: 'admin',
    });
    expect(regCust.status).toBe(201);
    expect(regCust.body.data.user.role).toBe('customer');

    const dbUser = await db.query('SELECT role FROM users WHERE id = $1', [regCust.body.data.user.id]);
    expect(dbUser.rows[0].role).toBe('customer');

    ctx.customerToken = regCust.body.data.token;

    // No public /api/auth/register/admin route exists
    const regAdmin = await request(app).post('/api/auth/register/admin').send({
      email: `no_admin_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'No Public Admin',
    });
    expect(regAdmin.status).toBe(404);
  });

  itDb('DB accepts admin role, blocks non-admin from other users orders, and allows admin access & legal transitions', async () => {
    const id = unique();

    // Insert an isolated admin directly (simulating out-of-band operator provisioning)
    const adminEmail = `admin_${id}@test.dev`;
    const adminPassword = 'AdminStrongPassword123!';
    const adminHash = await bcrypt.hash(adminPassword, 10);
    const adminIns = await db.query(
      `INSERT INTO users (email, password_hash, full_name, role, is_active)
       VALUES ($1, $2, 'Platform Admin', 'admin', TRUE)
       RETURNING id, role`,
      [adminEmail, adminHash]
    );
    expect(adminIns.rows[0].role).toBe('admin');

    // Invalid role is still rejected by DB CHECK constraint
    await expect(
      db.query(
        `INSERT INTO users (email, password_hash, full_name, role)
         VALUES ($1, $2, 'Bad Role', 'superadmin')`,
        [`badrole_${id}@test.dev`, adminHash]
      )
    ).rejects.toMatchObject({ code: '23514' });

    // Admin logs in via normal JWT login flow
    const loginRes = await request(app).post('/api/auth/login').send({
      email: adminEmail,
      password: adminPassword,
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.data.user.role).toBe('admin');
    ctx.adminToken = loginRes.body.data.token;

    // Create isolated restaurant, menu item, customer, and order
    const rest = await request(app).post('/api/auth/register/restaurant').send({
      email: `adm_rest_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: 'Adm Rest Owner',
      restaurantName: `Adm Kitchen ${id}`,
      cuisineType: 'North Indian',
      address: '100 CMH Road, Bengaluru',
      latitude: 12.9784,
      longitude: 77.6408,
    });
    expect(rest.status).toBe(201);
    ctx.restaurantToken = rest.body.data.token;
    ctx.restaurantId = rest.body.data.restaurant.id;

    const item = await request(app)
      .post('/api/restaurants/me/menu')
      .set('Authorization', `Bearer ${ctx.restaurantToken}`)
      .send({ name: 'Admin Audit Dish', priceCents: 20000, isVeg: true });
    expect(item.status).toBe(201);

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({
        restaurantId: ctx.restaurantId,
        items: [{ menuItemId: item.body.data.id, quantity: 1 }],
        deliveryAddress: '42 Indiranagar, Bengaluru',
        deliveryLatitude: 12.9716,
        deliveryLongitude: 77.6412,
      });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.data.id;

    // Admin can list all orders (verifies WHERE clause fix when unfiltered!)
    const listAll = await request(app)
      .get('/api/orders')
      .set('Authorization', `Bearer ${ctx.adminToken}`);
    expect(listAll.status).toBe(200);
    expect(listAll.body.data.some((o) => o.id === orderId)).toBe(true);

    // Admin can read order and payment; customer cannot use admin-only transitions
    const getOrder = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${ctx.adminToken}`);
    expect(getOrder.status).toBe(200);

    const custEsc = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({ status: 'CONFIRMED' });
    expect(custEsc.status).toBe(403);

    const adminConfirm = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${ctx.adminToken}`)
      .send({ status: 'CONFIRMED', note: 'Admin override check' });
    expect(adminConfirm.status).toBe(200);
    expect(adminConfirm.body.status).toBe('CONFIRMED');

    // Admin cannot bypass illegal graph transition (CONFIRMED -> DELIVERED)
    const adminIllegal = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${ctx.adminToken}`)
      .send({ status: 'DELIVERED' });
    expect(adminIllegal.status).toBe(400);

    // Existing users were NOT promoted automatically; restaurant cannot initiate customer-only payment
    const payInit = await request(app)
      .post(`/api/payments/orders/${orderId}/initiate`)
      .set('Authorization', `Bearer ${ctx.adminToken}`)
      .send({ provider: 'mock' });
    expect(payInit.status).toBe(403);

    const custInit = await request(app)
      .post(`/api/payments/orders/${orderId}/initiate`)
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({ provider: 'mock' });
    expect(custInit.status).toBe(200);

    const adminReadPay = await request(app)
      .get(`/api/payments/orders/${orderId}`)
      .set('Authorization', `Bearer ${ctx.adminToken}`);
    expect(adminReadPay.status).toBe(200);
  });

  itDb('admin APIs enforce 401/403 RBAC, validate query params, return real stats & filtered lists, and never leak sensitive data', async () => {
    const id = unique();
    const riderReg = await request(app).post('/api/auth/register/rider').send({
      email: `adm_rider_${id}@test.dev`,
      password: 'StrongPassword123',
      fullName: `Adm Rider ${id}`,
      maxActiveOrders: 2,
    });
    expect(riderReg.status).toBe(201);
    const riderToken = riderReg.body.data.token;
    const riderId = riderReg.body.data.rider.id;

    try {
      const adminPaths = [
        '/api/admin/stats',
        '/api/admin/orders',
        '/api/admin/customers',
        '/api/admin/restaurants',
        '/api/admin/riders',
      ];

      // 1. Unauthenticated -> 401
      for (const p of adminPaths) {
        const unauth = await request(app).get(p);
        expect(unauth.status).toBe(401);
      }

      // 2. Non-admin roles (customer, restaurant, rider) -> 403 ROLE_FORBIDDEN
      for (const token of [ctx.customerToken, ctx.restaurantToken, riderToken]) {
        for (const p of adminPaths) {
          const denied = await request(app).get(p).set('Authorization', `Bearer ${token}`);
          expect(denied.status).toBe(403);
          expect(denied.body.error.code).toBe('ROLE_FORBIDDEN');
        }
      }

      // 3. Query validation rejects invalid status / oversized limit / invalid enum
      const badOrderStatus = await request(app)
        .get('/api/admin/orders?status=BOGUS')
        .set('Authorization', `Bearer ${ctx.adminToken}`);
      expect(badOrderStatus.status).toBe(400);

      const badLimit = await request(app)
        .get('/api/admin/customers?limit=999')
        .set('Authorization', `Bearer ${ctx.adminToken}`);
      expect(badLimit.status).toBe(400);

      const badIsOpen = await request(app)
        .get('/api/admin/restaurants?isOpen=maybe')
        .set('Authorization', `Bearer ${ctx.adminToken}`);
      expect(badIsOpen.status).toBe(400);

      // 4. Stats return real PostgreSQL aggregates
      const statsRes = await request(app)
        .get('/api/admin/stats')
        .set('Authorization', `Bearer ${ctx.adminToken}`);
      expect(statsRes.status).toBe(200);
      expect(statsRes.body.success).toBe(true);
      expect(statsRes.body.data.orders.total).toBeGreaterThanOrEqual(1);
      expect(statsRes.body.data.orders.byStatus).toHaveProperty('CONFIRMED');
      expect(statsRes.body.data.customers.total).toBeGreaterThanOrEqual(1);
      expect(statsRes.body.data.restaurants.total).toBeGreaterThanOrEqual(1);
      expect(statsRes.body.data.riders.total).toBeGreaterThanOrEqual(1);

      // 5. Orders search & status filter
      const ordersRes = await request(app)
        .get('/api/admin/orders?status=CONFIRMED&limit=10')
        .set('Authorization', `Bearer ${ctx.adminToken}`);
      expect(ordersRes.status).toBe(200);
      expect(ordersRes.body.data.total).toBeGreaterThanOrEqual(1);
      expect(ordersRes.body.data.items.every((o) => o.status === 'CONFIRMED')).toBe(true);
      expect(ordersRes.body.data.items[0]).not.toHaveProperty('password_hash');

      // 6. Customers omit password_hash, phone, default_address, coords, and raw email (masked!)
      const custRes = await request(app)
        .get('/api/admin/customers?q=Escalation')
        .set('Authorization', `Bearer ${ctx.adminToken}`);
      expect(custRes.status).toBe(200);
      expect(custRes.body.data.items.length).toBeGreaterThanOrEqual(1);
      for (const c of custRes.body.data.items) {
        expect(c).not.toHaveProperty('password_hash');
        expect(c).not.toHaveProperty('password');
        expect(c).not.toHaveProperty('phone');
        expect(c).not.toHaveProperty('default_address');
        expect(c).not.toHaveProperty('latitude');
        expect(c).not.toHaveProperty('longitude');
        expect(c).not.toHaveProperty('email');
        expect(c.email_masked).toMatch(/\*\*\*@/);
      }

      // 7. Restaurants filter by isOpen & omit credentials
      const restRes = await request(app)
        .get('/api/admin/restaurants?isOpen=true&q=Adm')
        .set('Authorization', `Bearer ${ctx.adminToken}`);
      expect(restRes.status).toBe(200);
      expect(restRes.body.data.items.length).toBeGreaterThanOrEqual(1);
      expect(restRes.body.data.items.every((r) => r.is_open === true)).toBe(true);
      expect(restRes.body.data.items[0]).not.toHaveProperty('password_hash');

      // 8. Riders search & omit password_hash, email, phone, and exact GPS coords
      const rdRes = await request(app)
        .get(`/api/admin/riders?q=${encodeURIComponent(`Adm Rider ${id}`)}`)
        .set('Authorization', `Bearer ${ctx.adminToken}`);
      expect(rdRes.status).toBe(200);
      expect(rdRes.body.data.items.length).toBe(1);
      const rd = rdRes.body.data.items[0];
      expect(rd).not.toHaveProperty('password_hash');
      expect(rd).not.toHaveProperty('email');
      expect(rd).not.toHaveProperty('phone');
      expect(rd).not.toHaveProperty('current_latitude');
      expect(rd).not.toHaveProperty('current_longitude');

      // Exercise onlineOnly=true and isAvailable=true SQL parameter paths
      const rdOnline = await request(app)
        .get('/api/admin/riders?onlineOnly=true&isAvailable=true')
        .set('Authorization', `Bearer ${ctx.adminToken}`);
      expect(rdOnline.status).toBe(200);
      expect(rdOnline.body.data.items.every((r) => r.effective_online && r.is_available)).toBe(true);
    } finally {
      await db.query(`UPDATE riders SET is_online = FALSE, is_available = FALSE WHERE id = $1`, [
        riderId,
      ]);
    }
  });

  test('Frontend AdminDashboard & App.jsx enforce admin RBAC guard and use real /api/admin endpoints', () => {
    const fs = require('fs');
    const path = require('path');
    const appSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/App.jsx'), 'utf8');
    const dashSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/AdminDashboard.jsx'),
      'utf8'
    );

    expect(appSrc).toContain('AdminDashboard');
    expect(appSrc).toContain("user.role === 'admin'");
    expect(dashSrc).toContain("user.role === 'admin'");
    expect(dashSrc).toContain('Admin access required');
    expect(dashSrc).toContain('/api/admin/stats');
    expect(dashSrc).toContain('/api/admin/orders');
    expect(dashSrc).toContain('/api/admin/customers');
    expect(dashSrc).toContain('/api/admin/restaurants');
    expect(dashSrc).toContain('/api/admin/riders');
    expect(dashSrc).toContain('/api/orders/${order.id}/status');
    expect(dashSrc).toContain('role="admin"');
  });
});
