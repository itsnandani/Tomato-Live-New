const express = require('express');
const controller = require('../controllers/auth.controller');
const { authenticate } = require('../middleware/auth');
const validate = require('../middleware/validate');
const {
  registerCustomerSchema,
  registerRestaurantSchema,
  registerRiderSchema,
  loginSchema,
} = require('../validators/auth.validator');

const router = express.Router();

router.post('/register/customer', validate(registerCustomerSchema), controller.registerCustomer);
router.post('/register/restaurant', validate(registerRestaurantSchema), controller.registerRestaurant);
router.post('/register/rider', validate(registerRiderSchema), controller.registerRider);
router.post('/login', validate(loginSchema), controller.login);
router.get('/me', authenticate, controller.me);
router.post('/logout', authenticate, controller.logout);

module.exports = router;
