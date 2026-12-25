const dispatchService = require('../services/dispatch.service');
const orderService = require('../services/order.service');
const asyncHandler = require('../middleware/asyncHandler');

const triggerDispatch = asyncHandler(async (req, res) => {
  // Verify restaurant owns this order
  await orderService.getOrderById(req.params.orderId, req.user);
  const outcome = await dispatchService.dispatchOrder(req.params.orderId);
  res.json({ success: true, data: outcome });
});

const listPendingOffers = asyncHandler(async (req, res) => {
  const offers = await dispatchService.listPendingOffersForRider(req.user.riderId);
  res.json({ success: true, data: offers });
});

const listOffersContract = asyncHandler(async (req, res) => {
  const offers = await dispatchService.listPendingOffersForRider(req.user.riderId);
  res.json({
    offers: offers.map((o) => ({
      offer_id: o.id,
      order_id: o.order_id,
      expires_at: o.expires_at,
      distance_km: Number(o.distance_km),
      status: o.status,
    })),
  });
});

const acceptOffer = asyncHandler(async (req, res) => {
  const result = await dispatchService.acceptOffer(
    req.params.offerId,
    req.user.riderId,
    req.user.id
  );
  res.json({ success: true, data: result });
});

const acceptOfferContract = asyncHandler(async (req, res) => {
  const result = await dispatchService.acceptOffer(
    req.params.offerId,
    req.user.riderId,
    req.user.id
  );
  res.json({
    offer_id: result.offerId,
    order_id: result.order.id,
    rider_id: result.order.rider_id,
    status: result.order.status,
    order: result.order,
  });
});

const rejectOffer = asyncHandler(async (req, res) => {
  const result = await dispatchService.rejectOffer(
    req.params.offerId,
    req.user.riderId
  );
  res.json({ success: true, data: result });
});

const listOrderOffers = asyncHandler(async (req, res) => {
  await orderService.getOrderById(req.params.orderId, req.user);
  const offers = await dispatchService.listOffersForOrder(req.params.orderId);
  res.json({ success: true, data: offers });
});

module.exports = {
  triggerDispatch,
  listPendingOffers,
  listOffersContract,
  acceptOffer,
  acceptOfferContract,
  rejectOffer,
  listOrderOffers,
};
