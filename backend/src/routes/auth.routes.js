const express = require('express');
const controller = require('../controllers/auth.controller');
const { authenticate } = require('../middleware/auth');
const validate = require('../middleware/validate');
const {
  createAuthLoginLimiter,
  createAuthRegisterLimiter,
  maybeMiddleware,
} = require('../middleware/rateLimiters');
const {
  registerCustomerSchema,
  registerRestaurantSchema,
  registerRiderSchema,
  loginSchema,
} = require('../validators/auth.validator');

const router = express.Router();

const loginLimiter = maybeMiddleware(createAuthLoginLimiter());
const registerLimiter = maybeMiddleware(createAuthRegisterLimiter());

router.post('/register/customer', registerLimiter, validate(registerCustomerSchema), controller.registerCustomer);
router.post('/register/restaurant', registerLimiter, validate(registerRestaurantSchema), controller.registerRestaurant);
router.post('/register/rider', registerLimiter, validate(registerRiderSchema), controller.registerRider);
router.post('/login', loginLimiter, validate(loginSchema), controller.login);
router.get('/me', authenticate, controller.me);
router.post('/logout', authenticate, controller.logout);

module.exports = router;
