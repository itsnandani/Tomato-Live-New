const supportService = require('../services/support.service');
const asyncHandler = require('../middleware/asyncHandler');

const chat = asyncHandler(async (req, res) => {
  const result = await supportService.handleSupportChat(req.user, req.body);
  res.json({ success: true, data: result });
});

module.exports = {
  chat,
};
