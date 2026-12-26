const express = require('express');
const controller = require('../controllers/order.controller');
const { authenticate, authorize } = require('../middleware/auth');
const validate = require('../middleware/validate');
const {
  createOrderSchema,
  updateOrderStatusSchema,
  listOrdersQuerySchema,
} = require('../validators/order.validator');

const router = express.Router();

router.use(authenticate);

router.post('/', authorize('customer'), validate(createOrderSchema), controller.create);
router.get('/', validate(listOrdersQuerySchema, 'query'), controller.list);
router.get('/:id', controller.getById);
router.get('/:id/track', controller.trackOrderStream);
router.get('/:id/history', controller.getHistory);
router.patch('/:id/status', validate(updateOrderStatusSchema), controller.updateStatus);
router.post('/:id/status', validate(updateOrderStatusSchema), controller.updateStatusContract);

module.exports = router;
