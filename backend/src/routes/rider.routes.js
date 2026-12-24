const express = require('express');
const controller = require('../controllers/rider.controller');
const { authenticate, authorize } = require('../middleware/auth');
const validate = require('../middleware/validate');
const {
  updateLocationSchema,
  updateAvailabilitySchema,
} = require('../validators/rider.validator');

const router = express.Router();

router.use(authenticate, authorize('rider'));

router.get('/me', controller.getProfile);
router.post('/location', validate(updateLocationSchema), controller.updateLocation);
router.patch('/availability', validate(updateAvailabilitySchema), controller.updateAvailability);
router.get('/locations/history', controller.getHistory);

module.exports = router;
