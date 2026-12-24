const authService = require('../services/auth.service');
const asyncHandler = require('../middleware/asyncHandler');
const { extractToken, revokeToken } = require('../middleware/auth');

const registerCustomer = asyncHandler(async (req, res) => {
  const data = await authService.registerCustomer(req.body);
  res.status(201).json({ success: true, data });
});

const registerRestaurant = asyncHandler(async (req, res) => {
  const data = await authService.registerRestaurant(req.body);
  res.status(201).json({ success: true, data });
});

const registerRider = asyncHandler(async (req, res) => {
  const data = await authService.registerRider(req.body);
  res.status(201).json({ success: true, data });
});

const login = asyncHandler(async (req, res) => {
  const data = await authService.login(req.body);
  res.json({ success: true, data });
});

const me = asyncHandler(async (req, res) => {
  const profile = await authService.getProfile(req.user.id);
  res.json({ success: true, data: profile });
});

const logout = asyncHandler(async (req, res) => {
  const token = extractToken(req);
  const revokedInRedis = await revokeToken(token);
  res.json({
    success: true,
    data: {
      loggedOut: true,
      tokenRevoked: revokedInRedis,
    },
  });
});

module.exports = {
  registerCustomer,
  registerRestaurant,
  registerRider,
  login,
  me,
  logout,
};
