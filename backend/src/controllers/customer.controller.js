const customerService = require('../services/customer.service');
const asyncHandler = require('../middleware/asyncHandler');

const getProfile = asyncHandler(async (req, res) => {
  const profile = await customerService.getCustomerProfile(req.user.id);
  res.json({ success: true, data: profile });
});

const updateProfile = asyncHandler(async (req, res) => {
  const profile = await customerService.updateCustomerProfile(req.user.id, req.body);
  res.json({ success: true, data: profile });
});

module.exports = {
  getProfile,
  updateProfile,
};
