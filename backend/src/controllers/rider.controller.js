const riderService = require('../services/rider.service');
const socketManager = require('../sockets/socketManager');
const asyncHandler = require('../middleware/asyncHandler');

const getProfile = asyncHandler(async (req, res) => {
  const profile = await riderService.getRiderProfile(req.user.riderId);
  res.json({ success: true, data: profile });
});

async function applyRiderLocationUpdate(req) {
  const result = await riderService.updateRiderLocation(req.user.riderId, req.body);
  socketManager.broadcastRiderLocation(req.user.riderId, result.rider, result.activeOrders);
  return result;
}

const updateLocation = asyncHandler(async (req, res) => {
  const result = await applyRiderLocationUpdate(req);
  res.json({
    success: true,
    data: {
      rider: result.rider,
      activeOrderIds: result.activeOrders.map((o) => o.id),
    },
  });
});

const updateLocationContract = asyncHandler(async (req, res) => {
  const result = await applyRiderLocationUpdate(req);
  res.json({
    ok: true,
    rider_id: result.rider.id,
    latitude: Number(result.rider.current_latitude),
    longitude: Number(result.rider.current_longitude),
    status: result.rider.is_online ? 'online' : 'offline',
    is_online: Boolean(result.rider.is_online),
    is_available: Boolean(result.rider.is_available),
    last_location_at: result.rider.last_location_at,
    active_order_ids: result.activeOrders.map((o) => o.id),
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
  updateLocationContract,
  updateAvailability,
  getHistory,
};
