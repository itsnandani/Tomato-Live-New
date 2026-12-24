const bcrypt = require('bcryptjs');
const { withTransaction, closePool } = require('../config/db');

async function seed() {
  const passwordHash = await bcrypt.hash('DemoPass@123', 10);

  await withTransaction(async (client) => {
    // 1. Demo Customer
    const custUser = await client.query(
      `INSERT INTO users (email, password_hash, full_name, phone, role)
       VALUES ($1, $2, $3, $4, 'customer')
       ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name
       RETURNING id`,
      ['customer@tomatolive.dev', passwordHash, 'Aarav Sharma', '+919876543210']
    );
    await client.query(
      `INSERT INTO customers (user_id, default_address, latitude, longitude)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO NOTHING`,
      [custUser.rows[0].id, '42 Indiranagar 100ft Rd, Bengaluru', 12.9716, 77.6412]
    );

    // 2. Demo Restaurants
    const restaurantSpecs = [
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
    ];

    for (const r of restaurantSpecs) {
      const rUser = await client.query(
        `INSERT INTO users (email, password_hash, full_name, phone, role)
         VALUES ($1, $2, $3, $4, 'restaurant')
         ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name
         RETURNING id`,
        [r.email, passwordHash, r.owner, r.phone]
      );

      const restRes = await client.query(
        `INSERT INTO restaurants (user_id, name, description, cuisine_type, address, latitude, longitude, is_open, prep_time_minutes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8)
         ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [rUser.rows[0].id, r.name, r.description, r.cuisine_type, r.address, r.lat, r.lng, r.prep]
      );

      const restaurantId = restRes.rows[0].id;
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
        }
      }
    }

    // 3. Demo Riders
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
        [rider.email, passwordHash, rider.name, rider.phone]
      );

      await client.query(
        `INSERT INTO riders (user_id, vehicle_type, license_plate, is_available, is_online, current_latitude, current_longitude, last_location_at, max_active_orders)
         VALUES ($1, $2, $3, TRUE, TRUE, $4, $5, NOW(), 2)
         ON CONFLICT (user_id) DO NOTHING`,
        [rdUser.rows[0].id, rider.vehicle, rider.plate, rider.lat, rider.lng]
      );
    }
  });

  console.log('Seed complete! Demo accounts (password: DemoPass@123):');
  console.log('  Customer:   customer@tomatolive.dev');
  console.log('  Restaurant: spicegarden@tomatolive.dev, trattoria@tomatolive.dev');
  console.log('  Rider:      rider1@tomatolive.dev, rider2@tomatolive.dev');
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

module.exports = { seed };
