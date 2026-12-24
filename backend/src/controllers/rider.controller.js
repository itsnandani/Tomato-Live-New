const riderService = require('../services/rider.service');
const socketManager = require('../sockets/socketManager');
const asyncHandler = require('../middleware/asyncHandler');

const getProfile = asyncHandler(async (req, res) => {
  const profile = await riderService.getRiderProfile(req.user.riderId);
  res.json({ success: true, data: profile });
});

const updateLocation = asyncHandler(async (req, res) => {
  const result = await riderService.updateRiderLocation(req.user.riderId, req.body);
  socketManager.broadcastRiderLocation(req.user.riderId, result.rider, result.activeOrders);
  res.json({
    success: true,
    data: {
      rider: result.rider,
      activeOrderIds: result.activeOrders.map((o) => o.id),
    },
  });
});

const updateAvailability = asyncHandler(async (req, res) => {
  const rider = await riderService.setRiderAvailability(
    req.user.riderId,
    req.body.isAvailable
  );
  res.json({ success: true, data: rider });
});

const getHistory = asyncHandler(async (req, res) => {
  const limit = Number(req.query.limit || 50);
  const history = await riderService.getLocationHistory(req.user.riderId, limit);
  res.json({ success: true, data: history });
});

module.exports = {
  getProfile,
  updateLocation,
  updateAvailability,
  getHistory,
};
