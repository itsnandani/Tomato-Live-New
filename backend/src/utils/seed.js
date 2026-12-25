const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { withTransaction, closePool } = require('../config/db');

const RESTAURANT_SPECS = Object.freeze([
  {
    email: 'spicegarden@tomatolive.dev',
    owner: 'Meera Nair',
    phone: '+919800001001',
    name: 'Spice Garden Kitchen',
    description: 'Slow-cooked North & South Indian classics with freshly ground masalas.',
    cuisine_type: 'Indian',
    address: '18 CMH Road, Indiranagar, Bengaluru',
    lat: 12.9784,
    lng: 77.6408,
    prep: 20,
    items: [
      ['Butter Chicken Bowl', 'Creamy tomato gravy with fragrant basmati rice', 'Mains', 34900, false],
      ['Paneer Tikka Masala', 'Char-grilled cottage cheese in rich spiced gravy', 'Mains', 29900, true],
      ['Garlic Butter Naan', 'Tandoor-baked flatbread brushed with roasted garlic butter', 'Breads', 8500, true],
      ['Masala Chaas', 'Chilled spiced buttermilk with fresh mint', 'Drinks', 6900, true],
    ],
  },
  {
    email: 'trattoria@tomatolive.dev',
    owner: 'Rohan Kapoor',
    phone: '+919800001002',
    name: 'Roma Hearth Pizzeria',
    description: 'Wood-fired sourdough pizzas, handmade pastas, and tiramisu.',
    cuisine_type: 'Italian',
    address: '77 Koramangala 4th Block, Bengaluru',
    lat: 12.9352,
    lng: 77.6245,
    prep: 25,
    items: [
      ['Margherita DOP', 'San Marzano tomato, fresh mozzarella, sweet basil', 'Pizza', 39900, true],
      ['Smoky Pepperoni Pizza', 'Crisp pepperoni, aged provolone, chili honey drizzle', 'Pizza', 49900, false],
      ['Truffle Mushroom Pasta', 'Fettuccine tossed in creamy wild mushroom sauce', 'Pasta', 42900, true],
      ['Classic Tiramisu', 'Espresso-soaked savoiardi layered with mascarpone', 'Desserts', 24900, true],
    ],
  },
]);

function resolveSeedMode(options = {}) {
  if (options.mode === 'showcase' || options.mode === 'dev') {
    return options.mode;
  }
  if (process.env.SEED_DEMO_MODE === 'showcase' || process.env.NODE_ENV === 'production') {
    return 'showcase';
  }
  return 'dev';
}

async function runSeedWithClient(client, mode) {
  const isShowcase = mode === 'showcase';
  const summary = {
    mode,
    usersInserted: 0,
    customersInserted: 0,
    restaurantsInserted: 0,
    restaurantsExisting: 0,
    menuItemsInserted: 0,
    ridersInserted: 0,
  };

  // Development mode keeps the exact existing demo customer seed
  const devPasswordHash = isShowcase ? null : await bcrypt.hash('DemoPass@123', 10);

  if (!isShowcase) {
    const custUser = await client.query(
      `INSERT INTO users (email, password_hash, full_name, phone, role)
       VALUES ($1, $2, $3, $4, 'customer')
       ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name
       RETURNING id`,
      ['customer@tomatolive.dev', devPasswordHash, 'Aarav Sharma', '+919876543210']
    );
    await client.query(
      `INSERT INTO customers (user_id, default_address, latitude, longitude)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO NOTHING`,
      [custUser.rows[0].id, '42 Indiranagar 100ft Rd, Bengaluru', 12.9716, 77.6412]
    );
  }

  // Restaurants + menu items
  for (const r of RESTAURANT_SPECS) {
    let userId;

    if (isShowcase) {
      // Unique unguessable random password per showcase owner; never logged or returned.
      // Combined with is_active = FALSE, owner accounts cannot log in or mutate data.
      const randomPassword = crypto.randomBytes(32).toString('base64url');
      const randomHash = await bcrypt.hash(randomPassword, 10);
      const insertedUser = await client.query(
        `INSERT INTO users (email, password_hash, full_name, phone, role, is_active)
         VALUES ($1, $2, $3, $4, 'restaurant', FALSE)
         ON CONFLICT (email) DO NOTHING
         RETURNING id`,
        [r.email, randomHash, r.owner, r.phone]
      );
      if (insertedUser.rowCount > 0) {
        userId = insertedUser.rows[0].id;
        summary.usersInserted += 1;
      } else {
        const existingUserRes = await client.query(
          'SELECT id, role, is_active FROM users WHERE email = $1',
          [r.email]
        );
        const existingUser = existingUserRes.rows[0];
        if (existingUser.role !== 'restaurant') {
          throw new Error(
            `Showcase seed aborted: expected restaurant owner email already belongs to a '${existingUser.role}' account`
          );
        }
        if (existingUser.is_active) {
          throw new Error(
            `Showcase seed aborted: existing restaurant account for '${r.name}' is active and will not be reused or deactivated`
          );
        }
        userId = existingUser.id;
      }
    } else {
      const rUser = await client.query(
        `INSERT INTO users (email, password_hash, full_name, phone, role)
         VALUES ($1, $2, $3, $4, 'restaurant')
         ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name
         RETURNING id`,
        [r.email, devPasswordHash, r.owner, r.phone]
      );
      userId = rUser.rows[0].id;
    }

    let restaurantId;
    if (isShowcase) {
      const insertedRest = await client.query(
        `INSERT INTO restaurants (user_id, name, description, cuisine_type, address, latitude, longitude, is_open, prep_time_minutes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8)
         ON CONFLICT (user_id) DO NOTHING
         RETURNING id`,
        [userId, r.name, r.description, r.cuisine_type, r.address, r.lat, r.lng, r.prep]
      );
      if (insertedRest.rowCount > 0) {
        restaurantId = insertedRest.rows[0].id;
        summary.restaurantsInserted += 1;
      } else {
        const existingRestRes = await client.query(
          'SELECT id, name FROM restaurants WHERE user_id = $1',
          [userId]
        );
        const existingRest = existingRestRes.rows[0];
        if (existingRest.name.trim().toLowerCase() !== r.name.trim().toLowerCase()) {
          throw new Error(
            `Showcase seed aborted: existing showcase owner user is already linked to a different restaurant ('${existingRest.name}')`
          );
        }
        restaurantId = existingRest.id;
        summary.restaurantsExisting += 1;
      }
    } else {
      const restRes = await client.query(
        `INSERT INTO restaurants (user_id, name, description, cuisine_type, address, latitude, longitude, is_open, prep_time_minutes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8)
         ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [userId, r.name, r.description, r.cuisine_type, r.address, r.lat, r.lng, r.prep]
      );
      restaurantId = restRes.rows[0].id;
    }

    if (isShowcase) {
      // Backfill only missing expected showcase items using NOT EXISTS
      // (menu_items has no unique constraint on (restaurant_id, name)).
      // Never updates, deletes, or overwrites existing/custom menu items.
      for (const [name, desc, category, price, isVeg] of r.items) {
        const ins = await client.query(
          `INSERT INTO menu_items (restaurant_id, name, description, category, price_cents, is_veg, is_available)
           SELECT $1::uuid, $2::varchar, $3::text, $4::varchar, $5::integer, $6::boolean, TRUE
           WHERE NOT EXISTS (
             SELECT 1 FROM menu_items
             WHERE restaurant_id = $1::uuid AND LOWER(name) = LOWER($2::varchar)
           )`,
          [restaurantId, name, desc, category, price, isVeg]
        );
        summary.menuItemsInserted += ins.rowCount;
      }
    } else {
      const existing = await client.query(
        'SELECT COUNT(*)::int AS cnt FROM menu_items WHERE restaurant_id = $1',
        [restaurantId]
      );

      if (existing.rows[0].cnt === 0) {
        for (const [name, desc, category, price, isVeg] of r.items) {
          await client.query(
            `INSERT INTO menu_items (restaurant_id, name, description, category, price_cents, is_veg, is_available)
             VALUES ($1, $2, $3, $4, $5, $6, TRUE)`,
            [restaurantId, name, desc, category, price, isVeg]
          );
          summary.menuItemsInserted += 1;
        }
      }
    }
  }

  // Development mode keeps the exact existing demo riders seed
  if (!isShowcase) {
    const riders = [
      {
        email: 'rider1@tomatolive.dev',
        name: 'Vikram Singh',
        phone: '+919900002001',
        vehicle: 'bike',
        plate: 'KA-01-TL-1042',
        lat: 12.9752,
        lng: 77.6382,
      },
      {
        email: 'rider2@tomatolive.dev',
        name: 'Priya Menon',
        phone: '+919900002002',
        vehicle: 'scooter',
        plate: 'KA-05-TL-2218',
        lat: 12.9698,
        lng: 77.6331,
      },
    ];

    for (const rider of riders) {
      const rdUser = await client.query(
        `INSERT INTO users (email, password_hash, full_name, phone, role)
         VALUES ($1, $2, $3, $4, 'rider')
         ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name
         RETURNING id`,
        [rider.email, devPasswordHash, rider.name, rider.phone]
      );

      await client.query(
        `INSERT INTO riders (user_id, vehicle_type, license_plate, is_available, is_online, current_latitude, current_longitude, last_location_at, max_active_orders)
         VALUES ($1, $2, $3, TRUE, TRUE, $4, $5, NOW(), 2)
         ON CONFLICT (user_id) DO NOTHING`,
        [rdUser.rows[0].id, rider.vehicle, rider.plate, rider.lat, rider.lng]
      );
    }
  }

  return summary;
}

async function seed(options = {}) {
  const mode = resolveSeedMode(options);
  const summary = options.client
    ? await runSeedWithClient(options.client, mode)
    : await withTransaction((client) => runSeedWithClient(client, mode));

  if (!options.silent) {
    if (mode === 'showcase') {
      console.log('Showcase seed complete (insert-only, owner logins disabled, no credentials printed):');
      console.log(`  Showcase users inserted:       ${summary.usersInserted}`);
      console.log(`  Showcase restaurants inserted: ${summary.restaurantsInserted} (existing preserved: ${summary.restaurantsExisting})`);
      console.log(`  Menu items inserted:           ${summary.menuItemsInserted}`);
    } else {
      console.log('Seed complete! Demo accounts (password: DemoPass@123):');
      console.log('  Customer:   customer@tomatolive.dev');
      console.log('  Restaurant: spicegarden@tomatolive.dev, trattoria@tomatolive.dev');
      console.log('  Rider:      rider1@tomatolive.dev, rider2@tomatolive.dev');
    }
  }

  return summary;
}

if (require.main === module) {
  seed()
    .then(() => closePool())
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Seed failed:', err.message);
      closePool().finally(() => process.exit(1));
    });
}

module.exports = { seed, resolveSeedMode, RESTAURANT_SPECS };
