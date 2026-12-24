const express = require('express');
const controller = require('../controllers/dispatch.controller');
const { authenticate, authorize } = require('../middleware/auth');

const router = express.Router();

router.use(authenticate);

router.post('/orders/:orderId/trigger', authorize('restaurant'), controller.triggerDispatch);
router.get('/orders/:orderId/offers', authorize('restaurant', 'customer'), controller.listOrderOffers);
router.get('/offers/pending', authorize('rider'), controller.listPendingOffers);
router.post('/offers/:offerId/accept', authorize('rider'), controller.acceptOffer);
router.post('/offers/:offerId/reject', authorize('rider'), controller.rejectOffer);

module.exports = router;
