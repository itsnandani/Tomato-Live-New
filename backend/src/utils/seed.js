const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { withTransaction, closePool } = require('../config/db');

const RESTAURANT_SPECS = Object.freeze([
  {
    email: 'spicegarden@tomatolive.dev',
    owner: 'Meera Nair',
    phone: '+919800001001',
    name: 'Spice Garden Kitchen',
    description: 'Slow-cooked North Indian curries, rich dals, and freshly baked tandoori breads.',
    cuisine_type: 'North Indian',
    address: '18 CMH Road, Indiranagar, Bengaluru',
    lat: 12.9784,
    lng: 77.6408,
    prep: 20,
    items: [
      ['Butter Chicken Bowl', 'Creamy tomato gravy with fragrant basmati rice', 'Mains', 34900, false],
      ['Paneer Tikka Masala', 'Char-grilled cottage cheese in rich spiced gravy', 'Mains', 29900, true],
      ['Dal Makhani', 'Overnight-simmered black lentils finished with cultured butter', 'Mains', 24900, true],
      ['Amritsari Kulcha', 'Crisp stuffed tandoor flatbread with tangy chole hint', 'Breads', 11900, true],
      ['Garlic Butter Naan', 'Tandoor-baked flatbread brushed with roasted garlic butter', 'Breads', 8500, true],
      ['Masala Chaas', 'Chilled spiced buttermilk with fresh mint', 'Drinks', 6900, true],
    ],
  },
  {
    email: 'trattoria@tomatolive.dev',
    owner: 'Rohan Kapoor',
    phone: '+919800001002',
    name: 'Roma Hearth Pizzeria',
    description: 'Wood-fired sourdough pizzas, handmade pastas, and classic Italian desserts.',
    cuisine_type: 'Italian',
    address: '77 Koramangala 4th Block, Bengaluru',
    lat: 12.9352,
    lng: 77.6245,
    prep: 25,
    items: [
      ['Margherita DOP', 'San Marzano tomato, fresh mozzarella, sweet basil', 'Pizza', 39900, true],
      ['Smoky Pepperoni Pizza', 'Crisp pepperoni, aged provolone, chili honey drizzle', 'Pizza', 49900, false],
      ['Truffle Mushroom Pasta', 'Fettuccine tossed in creamy wild mushroom sauce', 'Pasta', 42900, true],
      ['Arrabbiata Penne', 'Al dente penne in spicy roasted tomato garlic sauce', 'Pasta', 35900, true],
      ['Garlic Herb Breadsticks', 'Oven-baked sourdough sticks with herb butter dip', 'Sides', 17900, true],
      ['Classic Tiramisu', 'Espresso-soaked savoiardi layered with mascarpone', 'Desserts', 24900, true],
    ],
  },
  {
    email: 'dakshin@tomatolive.dev',
    owner: 'Karthik Subramanian',
    phone: '+919800001003',
    name: 'Dakshin Filter House',
    description: 'Crisp ghee roast dosas, fluffy podi idlis, and brass-tumbler filter coffee.',
    cuisine_type: 'South Indian',
    address: '104 12th Main, HAL 2nd Stage, Bengaluru',
    lat: 12.9719,
    lng: 77.6389,
    prep: 15,
    items: [
      ['Mysore Masala Dosa', 'Crisp crepe layered with red garlic chutney and potato masala', 'Dosa', 16900, true],
      ['Ghee Roast Podi Idli', 'Steamed rice cakes tossed in roasted lentil podi and ghee', 'Tiffin', 13900, true],
      ['Medu Vada Sambar', 'Golden lentil fritters served with aromatic drumstick sambar', 'Tiffin', 11900, true],
      ['Rava Onion Uttapam', 'Savory semolina pancake topped with caramelized onions and chili', 'Dosa', 15900, true],
      ['Bisi Bele Bath', 'Comforting spiced rice and lentil stew with crisp boondi', 'Mains', 18900, true],
      ['Kumbakonam Filter Coffee', 'Traditional decoction coffee frothed with hot milk', 'Drinks', 6500, true],
    ],
  },
  {
    email: 'lanternwok@tomatolive.dev',
    owner: 'Ananya Sen',
    phone: '+919800001004',
    name: 'Lantern Wok Express',
    description: 'High-flame Indo-Chinese wok bowls, handcrafted dim sum, and fiery starters.',
    cuisine_type: 'Chinese',
    address: '29 Church Street, Shanthala Nagar, Bengaluru',
    lat: 12.9756,
    lng: 77.6061,
    prep: 20,
    items: [
      ['Veg Hakka Noodles', 'Wok-tossed noodles with crisp bell peppers, cabbage, and soy', 'Noodles', 22900, true],
      ['Chilli Garlic Fried Rice', 'Smoky jasmine rice tossed with burnt garlic and scallions', 'Rice', 23900, true],
      ['Kung Pao Chicken', 'Diced chicken glazed in savory-spicy peanut chili sauce', 'Mains', 32900, false],
      ['Crispy Honey Chilli Potato', 'Double-fried potato strips coated in toasted sesame glaze', 'Starters', 21900, true],
      ['Steamed Chicken Dim Sum', 'Thin-wrapped dumplings with ginger soy dipping oil', 'Dim Sum', 26900, false],
      ['Hot and Sour Soup', 'Tangy peppered broth with mushrooms, tofu, and scallions', 'Soups', 14900, true],
    ],
  },
  {
    email: 'nizamroyal@tomatolive.dev',
    owner: 'Farhan Siddiqui',
    phone: '+919800001005',
    name: 'Nizam Royal Dastarkhwan',
    description: 'Slow-steamed dum biryanis, velvet kormas, and melt-in-mouth royal kebabs.',
    cuisine_type: 'Mughlai',
    address: '52 Frazer Town Mosque Road, Bengaluru',
    lat: 12.9968,
    lng: 77.6143,
    prep: 30,
    items: [
      ['Hyderabadi Chicken Dum Biryani', 'Saffron-infused basmati layered with spiced chicken and fried onions', 'Biryani', 36900, false],
      ['Mutton Rogan Josh', 'Slow-braised lamb simmered in Kashmiri chili and aromatic yogurt gravy', 'Mains', 44900, false],
      ['Galouti Kebab Platter', 'Tender minced spice patties served with mint chutney and onions', 'Kebabs', 38900, false],
      ['Shahi Paneer Korma', 'Cottage cheese simmered in creamy cashew, saffron, and cardamom gravy', 'Mains', 31900, true],
      ['Khamiri Roti', 'Soft fermented leavened bread baked inside a clay tandoor', 'Breads', 6900, true],
      ['Double Ka Meetha', 'Saffron cardamom bread pudding topped with toasted pistachios', 'Desserts', 17900, true],
    ],
  },
  {
    email: 'ballygunge@tomatolive.dev',
    owner: 'Sourav Chatterjee',
    phone: '+919800001006',
    name: 'Ballygunge Bhojon',
    description: 'Authentic Kolkata homestyle curries, mustard delicacies, and sweet mishti doi.',
    cuisine_type: 'Bengali',
    address: '14 HSR Layout Sector 2, Bengaluru',
    lat: 12.9116,
    lng: 77.6473,
    prep: 25,
    items: [
      ['Kolkata Chicken Kosha', 'Slow-caramelized onion gravy with whole garam masala and tender chicken', 'Mains', 32900, false],
      ['Shorshe Ilish Curry', 'Delicate hilsa fillet simmered in sharp yellow mustard poppy sauce', 'Mains', 47900, false],
      ['Aloo Posto', 'Golden potato cubes tossed in nutty roasted poppy seed paste', 'Mains', 22900, true],
      ['Luchi with Cholar Dal', 'Puffed golden flatbreads paired with sweet spiced Bengal gram dal', 'Combos', 19900, true],
      ['Chingri Malai Curry', 'Tiger prawns braised gently in velvety spiced coconut milk', 'Mains', 46900, false],
      ['Mishti Doi Cup', 'Traditional caramelized sweet yogurt set in earthen style', 'Desserts', 10900, true],
    ],
  },
  {
    email: 'crunchcraft@tomatolive.dev',
    owner: 'Dev Malhotra',
    phone: '+919800001007',
    name: 'CrunchCraft Burgers',
    description: 'Smashed burgers, loaded peri peri fries, crispy wraps, and thick milkshakes.',
    cuisine_type: 'Fast Food',
    address: '88 Jayanagar 4th Block, Bengaluru',
    lat: 12.9255,
    lng: 77.5838,
    prep: 18,
    items: [
      ['Classic Crispy Chicken Burger', 'Buttermilk fried chicken thigh, pickles, and smoky mayo in brioche', 'Burgers', 24900, false],
      ['Double Smashed Paneer Burger', 'Two spiced seared paneer patties with cheddar melt and slaw', 'Burgers', 26900, true],
      ['Peri Peri Loaded Fries', 'Crisp skin-on fries drizzled with cheese sauce and peri peri spice', 'Sides', 16900, true],
      ['Cheesy Jalapeno Nuggets', 'Crunchy golden bites filled with aged cheddar and chopped jalapenos', 'Sides', 19900, true],
      ['Spicy Grilled Chicken Wrap', 'Charred chicken strips, crisp lettuce, and chipotle dressing in tortilla', 'Wraps', 22900, false],
      ['Salted Caramel Thick Shake', 'Creamy vanilla bean ice cream blended with burnt caramel swirl', 'Drinks', 17900, true],
    ],
  },
  {
    email: 'chaatbazaar@tomatolive.dev',
    owner: 'Neha Verma',
    phone: '+919800001008',
    name: 'Chaat Bazaar Junction',
    description: 'Tangy Mumbai pav bhaji, crisp aloo tikkis, dahi puri, and fresh street coolers.',
    cuisine_type: 'Street Food',
    address: '63 Malleshwaram 8th Cross, Bengaluru',
    lat: 13.0031,
    lng: 77.5643,
    prep: 15,
    items: [
      ['Mumbai Butter Pav Bhaji', 'Spiced mashed vegetable bhaji finished with butter and toasted pav', 'Pav Bhaji', 15900, true],
      ['Crispy Aloo Tikki Chaat', 'Crisp potato patties topped with chole, curd, and tamarind chutney', 'Chaat', 12900, true],
      ['Dahi Puri Basket', 'Six crunchy puris stuffed with potatoes, chilled yogurt, and sev', 'Chaat', 11900, true],
      ['Vada Pav Duo', 'Two Mumbai-style batata vadas tucked in soft pav with garlic chutney', 'Snacks', 9900, true],
      ['Raj Kachori Supreme', 'Giant crispy shell bursting with sprouts, dahi, chutneys, and pomegranate', 'Chaat', 14900, true],
      ['Masala Shikanji', 'Refreshing lemon cooler with roasted cumin, black salt, and mint', 'Drinks', 6900, true],
    ],
  },
  {
    email: 'velvetcrumb@tomatolive.dev',
    owner: 'Aisha Khan',
    phone: '+919800001009',
    name: 'Velvet Crumb Patisserie',
    description: 'Small-batch chocolate pastries, baked cheesecakes, molten lava cakes, and cupcakes.',
    cuisine_type: 'Desserts',
    address: '21 Lavelle Road, Bengaluru',
    lat: 12.9711,
    lng: 77.5993,
    prep: 20,
    items: [
      ['Belgian Dark Chocolate Truffle Pastry', 'Rich 70% dark chocolate ganache layered over moist sponge', 'Pastries', 19900, true],
      ['Blueberry Baked Cheesecake', 'Velvety cream cheese slice crowned with tangy blueberry compote', 'Cheesecake', 27900, true],
      ['Warm Choco Lava Cake', 'Oven-warm chocolate cake with a molten fudge center', 'Cakes', 16900, true],
      ['Mango Tres Leches', 'Airy sponge soaked in three milks with Alphonso mango cream', 'Cakes', 23900, true],
      ['Classic Red Velvet Cupcake', 'Cocoa-hinted crimson crumb swirled with cream cheese frosting', 'Cupcakes', 12900, true],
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
      console.log(`  Restaurant: ${RESTAURANT_SPECS.map((r) => r.email).join(', ')}`);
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
