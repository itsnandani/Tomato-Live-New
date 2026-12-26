const express = require('express');
const controller = require('../controllers/admin.controller');
const { authenticate, authorize } = require('../middleware/auth');
const validate = require('../middleware/validate');
const {
  adminOrdersQuerySchema,
  adminCustomersQuerySchema,
  adminRestaurantsQuerySchema,
  adminRidersQuerySchema,
} = require('../validators/admin.validator');

const router = express.Router();

// Strictly Admin-only routes
router.use(authenticate, authorize('admin'));

router.get('/stats', controller.getStats);
router.get('/orders', validate(adminOrdersQuerySchema, 'query'), controller.listOrders);
router.get('/customers', validate(adminCustomersQuerySchema, 'query'), controller.listCustomers);
router.get('/restaurants', validate(adminRestaurantsQuerySchema, 'query'), controller.listRestaurants);
router.get('/riders', validate(adminRidersQuerySchema, 'query'), controller.listRiders);

module.exports = router;
