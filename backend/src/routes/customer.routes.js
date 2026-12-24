const express = require('express');
const controller = require('../controllers/customer.controller');
const { authenticate, authorize } = require('../middleware/auth');
const validate = require('../middleware/validate');
const { updateCustomerProfileSchema } = require('../validators/customer.validator');

const router = express.Router();

router.use(authenticate, authorize('customer'));

router.get('/me', controller.getProfile);
router.patch('/me', validate(updateCustomerProfileSchema), controller.updateProfile);

module.exports = router;
