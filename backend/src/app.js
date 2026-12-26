const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const swaggerUi = require('swagger-ui-express');

const config = require('./config/env');
const db = require('./config/db');
const redis = require('./config/redis');
const dispatchQueue = require('./queues/dispatch.queue');
const swaggerSpec = require('./config/swagger');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');

const authRoutes = require('./routes/auth.routes');
const customerRoutes = require('./routes/customer.routes');
const restaurantRoutes = require('./routes/restaurant.routes');
const orderRoutes = require('./routes/order.routes');
const riderRoutes = require('./routes/rider.routes');
const dispatchRoutes = require('./routes/dispatch.routes');
const paymentRoutes = require('./routes/payment.routes');
const supportRoutes = require('./routes/support.routes');
const evalRoutes = require('./routes/eval.routes');
const adminRoutes = require('./routes/admin.routes');

const app = express();

// Trust first reverse proxy (Render / Railway / Vercel) for accurate client IP & rate limiting
app.set('trust proxy', 1);

// Security headers (allow Swagger UI inline assets)
app.use(
  helmet({
    contentSecurityPolicy: false,
  })
);

// CORS
const allowedOrigins = config.corsOrigins;
app.use(
  cors({
    origin(origin, callback) {
      const normalized = origin ? origin.replace(/\/+$/, '') : '';
      if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(normalized)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
    exposedHeaders: ['X-Request-Id'],
  })
);

// Preserve rawBody for HMAC webhook signature verification
app.use(
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: false }));

// Rate limiting (relaxed in test mode)
if (!config.isTest) {
  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 500,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      error: { code: 'RATE_LIMITED', message: 'Too many requests, please try again later.' },
    },
  });
  app.use('/api', apiLimiter);
}

// Health check
app.get('/health', async (_req, res) => {
  const [pgHealth, redisHealth, queueHealth] = await Promise.all([
    db.healthCheck(),
    redis.healthCheck(),
    dispatchQueue.getQueueStats(),
  ]);
  const healthy = pgHealth.status === 'ok';
  res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'degraded',
    service: 'tomato-live-backend',
    timestamp: new Date().toISOString(),
    dependencies: {
      postgres: pgHealth,
      redis: redisHealth,
      bullmq: queueHealth,
    },
  });
});

// Swagger / OpenAPI Documentation (/docs and preserved /api-docs alias)
const swaggerHandler = swaggerUi.setup(swaggerSpec, { customSiteTitle: 'Tomato Live API Docs' });
app.get('/api-docs.json', (_req, res) => res.json(swaggerSpec));
app.get('/docs.json', (_req, res) => res.json(swaggerSpec));
app.use('/api-docs', swaggerUi.serve, swaggerHandler);
app.use('/docs', swaggerUi.serve, swaggerHandler);

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/customers', customerRoutes);
app.use('/api/restaurants', restaurantRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/riders', riderRoutes);
app.use('/api/dispatch', dispatchRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/eval', evalRoutes);
app.use('/api/admin', adminRoutes);

app.get('/', (_req, res) => {
  res.json({
    name: 'Tomato Live API',
    version: '1.0.0',
    docs: '/api-docs',
    health: '/health',
  });
});

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
