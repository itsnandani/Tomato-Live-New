const express = require('express');
const controller = require('../controllers/rider.controller');
const dispatchController = require('../controllers/dispatch.controller');
const { authenticate, authorize } = require('../middleware/auth');
const validate = require('../middleware/validate');
const { forbidden } = require('../utils/errors');
const {
  updateLocationSchema,
  updateAvailabilitySchema,
  riderIdParamSchema,
  riderOfferParamsSchema,
} = require('../validators/rider.validator');

const router = express.Router();

function requireRiderOwnership(req, _res, next) {
  if (!req.user?.riderId || req.params.id !== req.user.riderId) {
    return next(
      forbidden('You can only access or modify your own rider resources', 'RIDER_ACCESS_DENIED')
    );
  }
  return next();
}

router.use(authenticate, authorize('rider'));

// Existing self-scoped rider routes (preserved for frontend)
router.get('/me', controller.getProfile);
router.post('/location', validate(updateLocationSchema), controller.updateLocation);
router.patch('/availability', validate(updateAvailabilitySchema), controller.updateAvailability);
router.get('/locations/history', controller.getHistory);

// Competition contract rider-scoped routes (strict ownership enforced)
router.post(
  '/:id/location',
  validate(riderIdParamSchema, 'params'),
  requireRiderOwnership,
  validate(updateLocationSchema),
  controller.updateLocationContract
);
router.get(
  '/:id/offers',
  validate(riderIdParamSchema, 'params'),
  requireRiderOwnership,
  dispatchController.listOffersContract
);
router.post(
  '/:id/offers/:offerId/accept',
  validate(riderOfferParamsSchema, 'params'),
  requireRiderOwnership,
  dispatchController.acceptOfferContract
);

module.exports = router;
