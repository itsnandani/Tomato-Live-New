const adminService = require('../services/admin.service');
const asyncHandler = require('../middleware/asyncHandler');

const getStats = asyncHandler(async (_req, res) => {
  const stats = await adminService.getPlatformStats();
  res.json({ success: true, data: stats });
});

const listOrders = asyncHandler(async (req, res) => {
  const result = await adminService.listAdminOrders(req.query);
  res.json({ success: true, data: result });
});

const listCustomers = asyncHandler(async (req, res) => {
  const result = await adminService.listAdminCustomers(req.query);
  res.json({ success: true, data: result });
});

const listRestaurants = asyncHandler(async (req, res) => {
  const result = await adminService.listAdminRestaurants(req.query);
  res.json({ success: true, data: result });
});

const listRiders = asyncHandler(async (req, res) => {
  const result = await adminService.listAdminRiders(req.query);
  res.json({ success: true, data: result });
});

module.exports = {
  getStats,
  listOrders,
  listCustomers,
  listRestaurants,
  listRiders,
};
