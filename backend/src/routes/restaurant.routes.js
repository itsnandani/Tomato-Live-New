const express = require('express');
const controller = require('../controllers/restaurant.controller');
const { authenticate, authorize } = require('../middleware/auth');
const validate = require('../middleware/validate');
const {
  createMenuItemSchema,
  updateMenuItemSchema,
  toggleOpenSchema,
  updateRestaurantProfileSchema,
} = require('../validators/restaurant.validator');

const router = express.Router();

// Restaurant owner self-management (must precede /:id)
router.get('/me/profile', authenticate, authorize('restaurant'), controller.getMyRestaurant);
router.patch('/me/profile', authenticate, authorize('restaurant'), validate(updateRestaurantProfileSchema), controller.updateProfile);
router.patch('/me/status', authenticate, authorize('restaurant'), validate(toggleOpenSchema), controller.toggleOpen);
router.post('/me/menu', authenticate, authorize('restaurant'), validate(createMenuItemSchema), controller.createMenuItem);
router.patch('/me/menu/:itemId', authenticate, authorize('restaurant'), validate(updateMenuItemSchema), controller.updateMenuItem);
router.delete('/me/menu/:itemId', authenticate, authorize('restaurant'), controller.deleteMenuItem);

// Public browsing
router.get('/', controller.list);
router.get('/:id', controller.getById);

module.exports = router;
