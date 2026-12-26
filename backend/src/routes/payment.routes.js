const express = require('express');
const controller = require('../controllers/payment.controller');
const { authenticate, authorize } = require('../middleware/auth');
const validate = require('../middleware/validate');
const {
  initiatePaymentSchema,
  simulatePaymentSchema,
  verifyRazorpayPaymentSchema,
} = require('../validators/payment.validator');

const router = express.Router();

// Public webhook endpoint (protected by HMAC-SHA256 signature verification, NOT JWT)
router.post('/webhook', controller.webhook);
router.post('/webhook/:provider', controller.webhook);

// Authenticated payment routes
router.get('/config', authenticate, controller.getConfig);
router.post(
  '/orders/:orderId/initiate',
  authenticate,
  authorize('customer'),
  validate(initiatePaymentSchema),
  controller.initiate
);
router.post(
  '/orders/:orderId/verify',
  authenticate,
  authorize('customer'),
  validate(verifyRazorpayPaymentSchema),
  controller.verifyRazorpay
);
router.get('/orders/:orderId', authenticate, controller.getByOrder);
router.post(
  '/orders/:orderId/simulate',
  authenticate,
  authorize('customer'),
  validate(simulatePaymentSchema),
  controller.simulate
);

module.exports = router;
