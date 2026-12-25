const config = require('./env');

const swaggerSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Fresh, independent backend API for Tomato Live — real-time food delivery, idempotent ordering, ' +
      'Haversine dispatch engine with 30s offers, Socket.IO live tracking, HMAC-verified payment webhooks, and grounded AI support.',
  },
  servers: [
    {
      url: config.publicApiUrl,
      description: config.isProduction ? 'Production Server' : 'Local Development Server',
    },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: false },
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
            },
          },
        },
      },
    },
  },
  tags: [
    { name: 'Health', description: 'Service, PostgreSQL, Redis, and BullMQ health checks' },
    { name: 'Auth', description: 'Customer, Restaurant, and Rider authentication' },
    { name: 'Customers', description: 'Customer profile and default delivery address management' },
    { name: 'Restaurants', description: 'Restaurant browsing and menu management' },
    { name: 'Orders', description: 'Idempotent order placement, history, and state transitions' },
    { name: 'Riders', description: 'Live GPS location updates, availability, and offline detection' },
    { name: 'Dispatch', description: 'Nearest-rider matching, 30s offers, accept/reject, timeout reassignment' },
    { name: 'Payments', description: 'Provider-independent payments and HMAC-verified idempotent webhooks' },
    { name: 'Support', description: 'AI customer support grounded in real order records' },
  ],
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Check API, PostgreSQL, and Redis health',
        responses: { 200: { description: 'Health status' } },
      },
    },
    '/api/auth/register/customer': {
      post: {
        tags: ['Auth'],
        summary: 'Register a new customer account',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'fullName'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                  fullName: { type: 'string' },
                  phone: { type: 'string' },
                  defaultAddress: { type: 'string' },
                  latitude: { type: 'number' },
                  longitude: { type: 'number' },
                },
              },
            },
          },
        },
        responses: { 201: { description: 'Customer registered' }, 409: { description: 'Email already exists' } },
      },
    },
    '/api/auth/register/restaurant': {
      post: {
        tags: ['Auth'],
        summary: 'Register a new restaurant owner account',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'fullName', 'restaurantName', 'address', 'latitude', 'longitude'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                  fullName: { type: 'string' },
                  restaurantName: { type: 'string' },
                  cuisineType: { type: 'string' },
                  address: { type: 'string' },
                  latitude: { type: 'number' },
                  longitude: { type: 'number' },
                  prepTimeMinutes: { type: 'integer' },
                },
              },
            },
          },
        },
        responses: { 201: { description: 'Restaurant registered' } },
      },
    },
    '/api/auth/register/rider': {
      post: {
        tags: ['Auth'],
        summary: 'Register a new delivery rider account',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'fullName'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                  fullName: { type: 'string' },
                  vehicleType: { type: 'string', enum: ['bicycle', 'scooter', 'bike', 'car'] },
                  licensePlate: { type: 'string' },
                  maxActiveOrders: { type: 'integer', minimum: 1, maximum: 5 },
                },
              },
            },
          },
        },
        responses: { 201: { description: 'Rider registered' } },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate and receive a JWT token',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { 200: { description: 'Login successful' }, 401: { description: 'Invalid credentials' } },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Get authenticated user profile',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Profile payload' } },
      },
    },
    '/api/auth/logout': {
      post: {
        tags: ['Auth'],
        summary: 'Logout and revoke the current JWT token in Redis (when connected)',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Logged out successfully' } },
      },
    },
    '/api/customers/me': {
      get: {
        tags: ['Customers'],
        summary: 'Get authenticated customer profile, address, and order stats',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Customer profile' } },
      },
      patch: {
        tags: ['Customers'],
        summary: 'Update customer profile and default delivery address',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Updated customer profile' } },
      },
    },
    '/api/restaurants/me/profile': {
      patch: {
        tags: ['Restaurants'],
        summary: 'Update restaurant profile details (restaurant role)',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Updated restaurant profile' } },
      },
    },
    '/api/restaurants': {
      get: {
        tags: ['Restaurants'],
        summary: 'List restaurants with optional filters',
        parameters: [
          { name: 'search', in: 'query', schema: { type: 'string' } },
          { name: 'cuisine', in: 'query', schema: { type: 'string' } },
          { name: 'onlyOpen', in: 'query', schema: { type: 'boolean' } },
        ],
        responses: { 200: { description: 'List of restaurants' } },
      },
    },
    '/api/restaurants/{id}': {
      get: {
        tags: ['Restaurants'],
        summary: 'Get restaurant details and menu',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { 200: { description: 'Restaurant and menu items' } },
      },
    },
    '/api/restaurants/me/menu': {
      post: {
        tags: ['Restaurants'],
        summary: 'Add a menu item (restaurant role)',
        security: [{ bearerAuth: [] }],
        responses: { 201: { description: 'Menu item created' } },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order with Idempotency-Key support (customer role)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'Idempotency-Key', in: 'header', schema: { type: 'string' } }],
        responses: { 201: { description: 'Order created' }, 200: { description: 'Idempotent replay' } },
      },
      get: {
        tags: ['Orders'],
        summary: 'List orders scoped to the authenticated user role',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'List of orders' } },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get order details with items, history, and ETA',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { 200: { description: 'Order details' }, 403: { description: 'Access denied' } },
      },
    },
    '/api/orders/{id}/status': {
      patch: {
        tags: ['Orders'],
        summary: 'Transition order status according to role state machine',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { 200: { description: 'Order status updated' } },
      },
    },
    '/api/orders/{id}/history': {
      get: {
        tags: ['Orders'],
        summary: 'Get audit history for an order',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { 200: { description: 'Order history list' } },
      },
    },
    '/api/riders/location': {
      post: {
        tags: ['Riders'],
        summary: 'Update rider live GPS coordinates (rider role)',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Location updated and broadcast' } },
      },
    },
    '/api/riders/availability': {
      patch: {
        tags: ['Riders'],
        summary: 'Toggle rider availability (rider role)',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Availability updated' } },
      },
    },
    '/api/riders/me': {
      get: {
        tags: ['Riders'],
        summary: 'Get rider profile with effective online status',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Rider profile' } },
      },
    },
    '/api/dispatch/orders/{orderId}/trigger': {
      post: {
        tags: ['Dispatch'],
        summary: 'Trigger nearest-rider dispatch for a ready order (restaurant role)',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Dispatch outcome' } },
      },
    },
    '/api/dispatch/offers/pending': {
      get: {
        tags: ['Dispatch'],
        summary: 'List pending 30s offers for authenticated rider',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Pending offers' } },
      },
    },
    '/api/dispatch/offers/{offerId}/accept': {
      post: {
        tags: ['Dispatch'],
        summary: 'Accept a dispatch offer transactionally (rider role)',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Offer accepted and order assigned' } },
      },
    },
    '/api/dispatch/offers/{offerId}/reject': {
      post: {
        tags: ['Dispatch'],
        summary: 'Reject a dispatch offer and trigger immediate reassignment',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Offer rejected' } },
      },
    },
    '/api/payments/orders/{orderId}/initiate': {
      post: {
        tags: ['Payments'],
        summary: 'Initiate a provider-independent payment for an order',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Payment record created' } },
      },
    },
    '/api/payments/orders/{orderId}': {
      get: {
        tags: ['Payments'],
        summary: 'Get payment status for an order',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Payment record' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Receive HMAC-SHA256 signed idempotent payment webhook',
        parameters: [
          {
            name: 'x-webhook-signature',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        responses: { 200: { description: 'Webhook processed or idempotently acknowledged' }, 401: { description: 'Invalid signature' } },
      },
    },
    '/api/payments/orders/{orderId}/simulate': {
      post: {
        tags: ['Payments'],
        summary: 'Dev-only mock payment webhook simulation',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Simulated webhook result' } },
      },
    },
    '/api/support/chat': {
      post: {
        tags: ['Support'],
        summary: 'Ask AI customer support grounded in real order DB data',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Support answer and delay classification' } },
      },
    },
  },
};

module.exports = swaggerSpec;
