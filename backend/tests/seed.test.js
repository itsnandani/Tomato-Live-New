/**
 * Seed Script Safety & Showcase Mode Tests
 * Runs against REAL PostgreSQL inside rolled-back transactions so ZERO existing rows
 * are modified or left behind (and never connects to production Neon).
 */
const bcrypt = require('bcryptjs');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';

const db = require('../src/config/db');
const { seed, resolveSeedMode, RESTAURANT_SPECS } = require('../src/utils/seed');
const restaurantService = require('../src/services/restaurant.service');
const authService = require('../src/services/auth.service');
const { runMigrations } = require('../src/utils/migrate');

let dbAvailable = false;

beforeAll(async () => {
  const health = await db.healthCheck();
  if (health.status !== 'ok') {
    console.warn(`PostgreSQL unavailable (${health.message}) — skipping seed DB tests.`);
    return;
  }
  dbAvailable = true;
  await runMigrations();
});

afterAll(async () => {
  await db.closePool();
});

const itDb = (name, fn) =>
  test(name, async () => {
    if (!dbAvailable) return;
    await fn();
  });

/**
 * Helper: execute fn inside a real PostgreSQL transaction that ALWAYS rolls back,
 * temporarily routing pool.query calls to that same transaction client so real
 * services (restaurantService, authService) see uncommitted rows cleanly.
 */
async function withRolledBackDb(fn) {
  const pool = db.getPool();
  const client = await pool.connect();
  const origPoolQuery = pool.query.bind(pool);
  pool.query = (sql, params) => client.query(sql, params);
  try {
    await client.query('BEGIN');
    await fn(client);
  } finally {
    pool.query = origPoolQuery;
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

const EXPECTED_RESTAURANT_COUNT = RESTAURANT_SPECS.length;
const EXPECTED_TOTAL_MENU_ITEMS = RESTAURANT_SPECS.reduce((sum, r) => sum + r.items.length, 0);
const REQUIRED_CUISINES = [
  'North Indian',
  'South Indian',
  'Chinese',
  'Italian',
  'Mughlai',
  'Bengali',
  'Fast Food',
  'Street Food',
  'Desserts',
];

describe('Seed Script — Production Showcase Mode & Dev Preservation', () => {
  test('RESTAURANT_SPECS defines 9 distinct showcase restaurants covering all required cuisines with 5-8 items each', () => {
    expect(RESTAURANT_SPECS).toHaveLength(9);
    const names = new Set(RESTAURANT_SPECS.map((r) => r.name));
    const emails = new Set(RESTAURANT_SPECS.map((r) => r.email));
    const cuisines = RESTAURANT_SPECS.map((r) => r.cuisine_type);
    expect(names.size).toBe(9);
    expect(emails.size).toBe(9);
    for (const cuisine of REQUIRED_CUISINES) {
      expect(cuisines).toContain(cuisine);
    }
    for (const spec of RESTAURANT_SPECS) {
      expect(spec.items.length).toBeGreaterThanOrEqual(5);
      expect(spec.items.length).toBeLessThanOrEqual(8);
    }
    expect(EXPECTED_TOTAL_MENU_ITEMS).toBe(53);
  });

  test('resolveSeedMode defaults to showcase in production or SEED_DEMO_MODE=showcase, dev otherwise', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevDemoMode = process.env.SEED_DEMO_MODE;
    try {
      delete process.env.SEED_DEMO_MODE;
      process.env.NODE_ENV = 'production';
      expect(resolveSeedMode()).toBe('showcase');

      process.env.NODE_ENV = 'development';
      expect(resolveSeedMode()).toBe('dev');

      process.env.SEED_DEMO_MODE = 'showcase';
      expect(resolveSeedMode()).toBe('showcase');

      expect(resolveSeedMode({ mode: 'dev' })).toBe('dev');
      expect(resolveSeedMode({ mode: 'showcase' })).toBe('showcase');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevDemoMode === undefined) delete process.env.SEED_DEMO_MODE;
      else process.env.SEED_DEMO_MODE = prevDemoMode;
    }
  });

  itDb('showcase mode creates 9 open restaurants (5-8 available items each, 53 total) with inactive random-hash owners, no customer/rider, preserves zomato, and is insert-only on repeat', async () => {
    await withRolledBackDb(async (client) => {
      // Simulate clean Neon state inside this uncommitted transaction:
      // remove only the demo emails inside this rolled-back tx (never committed!)
      const demoEmails = [
        'customer@tomatolive.dev',
        'rider1@tomatolive.dev',
        'rider2@tomatolive.dev',
        ...RESTAURANT_SPECS.map((r) => r.email),
      ];
      await client.query('DELETE FROM users WHERE email = ANY($1::text[])', [demoEmails]);

      // Ensure an existing "zomato" restaurant record exists in this transaction snapshot
      let zomatoRow = (await client.query(`SELECT * FROM restaurants WHERE name = 'zomato' LIMIT 1`)).rows[0];
      if (!zomatoRow) {
        const zUser = await client.query(
          `INSERT INTO users (email, password_hash, full_name, role, is_active)
           VALUES ('zomato_isolated_check@test.dev', $1, 'Zomato Owner', 'restaurant', TRUE)
           RETURNING id`,
          [await bcrypt.hash('NotADemoPass123!', 10)]
        );
        zomatoRow = (
          await client.query(
            `INSERT INTO restaurants (user_id, name, cuisine_type, address, latitude, longitude, is_open)
             VALUES ($1, 'zomato', 'Indian', 'MG Road', 12.9716, 77.5946, TRUE)
             RETURNING *`,
            [zUser.rows[0].id]
          )
        ).rows[0];
      }

      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      let firstSummary;
      let secondSummary;
      try {
        firstSummary = await seed({ mode: 'showcase', client });

        // Capture output and confirm no credentials/demo password ever printed
        const loggedText = logSpy.mock.calls.flat().join(' ');
        expect(loggedText).not.toMatch(/DemoPass|password:|@tomatolive\.dev/i);

        // First run inserts exactly 9 owners, 9 restaurants, 53 menu items, 0 customers/riders
        expect(firstSummary).toEqual({
          mode: 'showcase',
          usersInserted: EXPECTED_RESTAURANT_COUNT,
          customersInserted: 0,
          restaurantsInserted: EXPECTED_RESTAURANT_COUNT,
          restaurantsExisting: 0,
          menuItemsInserted: EXPECTED_TOTAL_MENU_ITEMS,
          ridersInserted: 0,
        });

        // No demo customer or rider accounts were created
        const custCheck = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM users WHERE email = ANY($1::text[])`,
          [['customer@tomatolive.dev', 'rider1@tomatolive.dev', 'rider2@tomatolive.dev']]
        );
        expect(custCheck.rows[0].cnt).toBe(0);

        // Showcase owners all have is_active = FALSE and unique random bcrypt hashes
        const ownerRes = await client.query(
          `SELECT id, email, password_hash, full_name, is_active FROM users WHERE email = ANY($1::text[]) ORDER BY email ASC`,
          [RESTAURANT_SPECS.map((r) => r.email)]
        );
        expect(ownerRes.rowCount).toBe(EXPECTED_RESTAURANT_COUNT);
        expect(ownerRes.rows.every((u) => u.is_active === false)).toBe(true);
        expect(new Set(ownerRes.rows.map((u) => u.password_hash)).size).toBe(
          EXPECTED_RESTAURANT_COUNT
        );
        for (const owner of ownerRes.rows) {
          expect(await bcrypt.compare('DemoPass@123', owner.password_hash)).toBe(false);
        }

        // Showcase owner login MUST be rejected with 401 ACCOUNT_INACTIVE
        for (const r of RESTAURANT_SPECS) {
          await expect(
            authService.login({ email: r.email, password: 'DemoPass@123' })
          ).rejects.toMatchObject({ statusCode: 401, code: 'ACCOUNT_INACTIVE' });
        }

        // Public listing shows all 9 showcase restaurants AND zomato
        const publicList = await restaurantService.listRestaurants({ onlyOpen: true });
        for (const spec of RESTAURANT_SPECS) {
          const found = publicList.find((row) => row.name === spec.name);
          expect(found).toBeTruthy();
          expect(found.cuisine_type).toBe(spec.cuisine_type);
          expect(found.is_open).toBe(true);
          expect(found.available_items_count).toBe(spec.items.length);

          const menuData = await restaurantService.getRestaurantWithMenu(found.id);
          expect(menuData.menuItems).toHaveLength(spec.items.length);
          expect(menuData.menuItems.every((m) => m.is_available === true)).toBe(true);
        }
        expect(publicList.some((row) => row.id === zomatoRow.id)).toBe(true);

        // Modify one showcase owner's full_name (while keeping expected restaurant name),
        // then re-run showcase mode to prove insert-only ON CONFLICT DO NOTHING never overwrites existing records
        const targetOwnerEmail = RESTAURANT_SPECS[0].email;
        await client.query(`UPDATE users SET full_name = 'Custom Preserved Owner' WHERE email = $1`, [
          targetOwnerEmail,
        ]);

        secondSummary = await seed({ mode: 'showcase', client });
        expect(secondSummary).toEqual({
          mode: 'showcase',
          usersInserted: 0,
          customersInserted: 0,
          restaurantsInserted: 0,
          restaurantsExisting: EXPECTED_RESTAURANT_COUNT,
          menuItemsInserted: 0,
          ridersInserted: 0,
        });

        const preservedOwner = await client.query(
          `SELECT u.full_name, r.name AS rest_name, (SELECT COUNT(*)::int FROM menu_items m WHERE m.restaurant_id = r.id) AS item_cnt
           FROM users u JOIN restaurants r ON r.user_id = u.id
           WHERE u.email = $1`,
          [targetOwnerEmail]
        );
        expect(preservedOwner.rows[0].full_name).toBe('Custom Preserved Owner');
        expect(preservedOwner.rows[0].rest_name).toBe(RESTAURANT_SPECS[0].name);
        expect(preservedOwner.rows[0].item_cnt).toBe(RESTAURANT_SPECS[0].items.length);

        // Existing zomato restaurant row remained completely untouched
        const zomatoAfter = (await client.query('SELECT * FROM restaurants WHERE id = $1', [zomatoRow.id])).rows[0];
        expect(zomatoAfter).toEqual(zomatoRow);
      } finally {
        logSpy.mockRestore();
      }
    });
  });

  itDb('showcase mode aborts transaction when expected email belongs to a customer role (no partial records)', async () => {
    await withRolledBackDb(async (client) => {
      const demoEmails = [
        'customer@tomatolive.dev',
        'rider1@tomatolive.dev',
        'rider2@tomatolive.dev',
        ...RESTAURANT_SPECS.map((r) => r.email),
      ];
      await client.query('DELETE FROM users WHERE email = ANY($1::text[])', [demoEmails]);

      // Conflict on the SECOND showcase email so the FIRST restaurant insert must roll back
      const secondEmail = RESTAURANT_SPECS[1].email;
      await client.query(
        `INSERT INTO users (email, password_hash, full_name, role, is_active)
         VALUES ($1, $2, 'Existing Customer', 'customer', TRUE)`,
        [secondEmail, await bcrypt.hash('ExistingCustPass123!', 10)]
      );

      await client.query('SAVEPOINT sp_role_conflict');
      await expect(seed({ mode: 'showcase', client, silent: true })).rejects.toThrow(
        /non-restaurant user|already belongs to a 'customer' account/i
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_role_conflict');

      // First showcase restaurant must NOT exist after rollback
      const firstCheck = await client.query('SELECT id FROM users WHERE email = $1', [
        RESTAURANT_SPECS[0].email,
      ]);
      expect(firstCheck.rowCount).toBe(0);

      // Existing customer row remains completely untouched
      const custCheck = await client.query(
        'SELECT full_name, role, is_active FROM users WHERE email = $1',
        [secondEmail]
      );
      expect(custCheck.rows[0]).toEqual({
        full_name: 'Existing Customer',
        role: 'customer',
        is_active: true,
      });
    });
  });

  itDb('showcase mode aborts transaction when existing restaurant account is active (leaves it unchanged)', async () => {
    await withRolledBackDb(async (client) => {
      const demoEmails = RESTAURANT_SPECS.map((r) => r.email);
      await client.query('DELETE FROM users WHERE email = ANY($1::text[])', [demoEmails]);

      const secondSpec = RESTAURANT_SPECS[1];
      const uRes = await client.query(
        `INSERT INTO users (email, password_hash, full_name, role, is_active)
         VALUES ($1, $2, 'Live Active Owner', 'restaurant', TRUE)
         RETURNING id`,
        [secondSpec.email, await bcrypt.hash('ActiveOwnerPass123!', 10)]
      );
      await client.query(
        `INSERT INTO restaurants (user_id, name, cuisine_type, address, latitude, longitude, is_open)
         VALUES ($1, $2, 'Italian', 'MG Road', 12.93, 77.62, TRUE)`,
        [uRes.rows[0].id, secondSpec.name]
      );

      await client.query('SAVEPOINT sp_active_conflict');
      await expect(seed({ mode: 'showcase', client, silent: true })).rejects.toThrow(
        /is active and will not be reused or deactivated/i
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_active_conflict');

      // First showcase restaurant was rolled back
      const firstCheck = await client.query('SELECT id FROM users WHERE email = $1', [
        RESTAURANT_SPECS[0].email,
      ]);
      expect(firstCheck.rowCount).toBe(0);

      // Active account stayed active and unmodified
      const activeCheck = await client.query(
        'SELECT full_name, is_active FROM users WHERE email = $1',
        [secondSpec.email]
      );
      expect(activeCheck.rows[0]).toEqual({
        full_name: 'Live Active Owner',
        is_active: true,
      });
    });
  });

  itDb('showcase mode aborts transaction when inactive owner email is linked to a different restaurant', async () => {
    await withRolledBackDb(async (client) => {
      const demoEmails = RESTAURANT_SPECS.map((r) => r.email);
      await client.query('DELETE FROM users WHERE email = ANY($1::text[])', [demoEmails]);

      const secondSpec = RESTAURANT_SPECS[1];
      const uRes = await client.query(
        `INSERT INTO users (email, password_hash, full_name, role, is_active)
         VALUES ($1, $2, 'Different Owner', 'restaurant', FALSE)
         RETURNING id`,
        [secondSpec.email, await bcrypt.hash('SomeRandomPass123!', 10)]
      );
      await client.query(
        `INSERT INTO restaurants (user_id, name, cuisine_type, address, latitude, longitude, is_open)
         VALUES ($1, 'Unrelated Bistro', 'French', 'Lavelle Road', 12.97, 77.60, TRUE)`,
        [uRes.rows[0].id]
      );

      await client.query('SAVEPOINT sp_diff_rest');
      await expect(seed({ mode: 'showcase', client, silent: true })).rejects.toThrow(
        /already linked to a different restaurant/i
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_diff_rest');

      // First showcase restaurant rolled back; Unrelated Bistro untouched
      const firstCheck = await client.query('SELECT id FROM users WHERE email = $1', [
        RESTAURANT_SPECS[0].email,
      ]);
      expect(firstCheck.rowCount).toBe(0);

      const bistroCheck = await client.query(
        'SELECT name FROM restaurants WHERE user_id = $1',
        [uRes.rows[0].id]
      );
      expect(bistroCheck.rows[0].name).toBe('Unrelated Bistro');
    });
  });

  itDb('showcase mode safely backfills only the 2 missing menu items and preserves existing & custom items', async () => {
    await withRolledBackDb(async (client) => {
      const demoEmails = RESTAURANT_SPECS.map((r) => r.email);
      await client.query('DELETE FROM users WHERE email = ANY($1::text[])', [demoEmails]);

      const firstSpec = RESTAURANT_SPECS[0];
      const uRes = await client.query(
        `INSERT INTO users (email, password_hash, full_name, role, is_active)
         VALUES ($1, $2, $3, 'restaurant', FALSE)
         RETURNING id`,
        [firstSpec.email, await bcrypt.hash('HiddenRandomPass123!', 10), firstSpec.owner]
      );
      const rRes = await client.query(
        `INSERT INTO restaurants (user_id, name, cuisine_type, address, latitude, longitude, is_open)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE)
         RETURNING id`,
        [uRes.rows[0].id, firstSpec.name, firstSpec.cuisine_type, firstSpec.address, firstSpec.lat, firstSpec.lng]
      );
      const restId = rRes.rows[0].id;

      // Seed 2 of the 4 expected items (with customized price on item 1) + 1 custom item
      const [item0, item1] = firstSpec.items;
      await client.query(
        `INSERT INTO menu_items (restaurant_id, name, description, category, price_cents, is_veg, is_available)
         VALUES ($1, $2, 'Custom description kept', $3, 99900, $4, TRUE)`,
        [restId, item0[0], item0[2], item0[4]]
      );
      await client.query(
        `INSERT INTO menu_items (restaurant_id, name, description, category, price_cents, is_veg, is_available)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE)`,
        [restId, item1[0].toLowerCase(), item1[1], item1[2], item1[3], item1[4]]
      );
      await client.query(
        `INSERT INTO menu_items (restaurant_id, name, description, category, price_cents, is_veg, is_available)
         VALUES ($1, 'Chef Special Thali', 'Custom dish', 'Specials', 55000, TRUE, TRUE)`,
        [restId]
      );

      // Run showcase mode: backfills missing items for restaurant 1 + all items for the other 8 restaurants
      const firstRun = await seed({ mode: 'showcase', client, silent: true });
      expect(firstRun.usersInserted).toBe(EXPECTED_RESTAURANT_COUNT - 1);
      expect(firstRun.restaurantsInserted).toBe(EXPECTED_RESTAURANT_COUNT - 1);
      expect(firstRun.restaurantsExisting).toBe(1);
      expect(firstRun.menuItemsInserted).toBe(EXPECTED_TOTAL_MENU_ITEMS - 2);

      // Restaurant 1 now has 2 existing + 1 custom + (expected - 2) backfilled items
      const itemsRes = await client.query(
        'SELECT name, description, price_cents FROM menu_items WHERE restaurant_id = $1 ORDER BY name ASC',
        [restId]
      );
      expect(itemsRes.rowCount).toBe(firstSpec.items.length + 1);

      // Existing customized item was NOT overwritten
      const customized = itemsRes.rows.find((m) => m.name === item0[0]);
      expect(customized.price_cents).toBe(99900);
      expect(customized.description).toBe('Custom description kept');

      // Custom dish remained untouched
      expect(itemsRes.rows.some((m) => m.name === 'Chef Special Thali')).toBe(true);

      // Second run inserts zero items
      const secondRun = await seed({ mode: 'showcase', client, silent: true });
      expect(secondRun.menuItemsInserted).toBe(0);
      expect(secondRun.restaurantsInserted).toBe(0);
      expect(secondRun.usersInserted).toBe(0);
    });
  });

  itDb('dev mode preserves existing behavior (active demo customer, 9 restaurants with 53 items, 2 riders)', async () => {
    await withRolledBackDb(async (client) => {
      const demoEmails = [
        'customer@tomatolive.dev',
        'rider1@tomatolive.dev',
        'rider2@tomatolive.dev',
        ...RESTAURANT_SPECS.map((r) => r.email),
      ];
      await client.query('DELETE FROM users WHERE email = ANY($1::text[])', [demoEmails]);

      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const summary = await seed({ mode: 'dev', client });
        expect(summary.mode).toBe('dev');

        const usersRes = await client.query(
          `SELECT email, role, is_active FROM users WHERE email = ANY($1::text[])`,
          [demoEmails]
        );
        expect(usersRes.rowCount).toBe(3 + EXPECTED_RESTAURANT_COUNT);
        expect(usersRes.rows.every((u) => u.is_active === true)).toBe(true);

        const custLogin = await authService.login({
          email: 'customer@tomatolive.dev',
          password: 'DemoPass@123',
        });
        expect(custLogin.token).toBeTruthy();

        const ridersRes = await client.query(
          `SELECT r.is_online, r.is_available FROM riders r JOIN users u ON u.id = r.user_id
           WHERE u.email = ANY($1::text[])`,
          [['rider1@tomatolive.dev', 'rider2@tomatolive.dev']]
        );
        expect(ridersRes.rowCount).toBe(2);
        expect(ridersRes.rows.every((r) => r.is_online && r.is_available)).toBe(true);

        const menuRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM menu_items m
           JOIN restaurants r ON r.id = m.restaurant_id
           JOIN users u ON u.id = r.user_id
           WHERE u.email = ANY($1::text[])`,
          [RESTAURANT_SPECS.map((r) => r.email)]
        );
        expect(menuRes.rows[0].cnt).toBe(EXPECTED_TOTAL_MENU_ITEMS);
      } finally {
        logSpy.mockRestore();
      }
    });
  });
});
