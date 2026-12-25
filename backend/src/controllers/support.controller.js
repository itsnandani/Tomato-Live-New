const supportService = require('../services/support.service');
const asyncHandler = require('../middleware/asyncHandler');

const chat = asyncHandler(async (req, res) => {
  const result = await supportService.handleSupportChat(req.user, req.body);
  res.json({ success: true, data: result });
});

const ask = asyncHandler(async (req, res) => {
  const result = await supportService.handleSupportChat(req.user, req.body);
  res.json({
    answer: result.reply,
    reply: result.reply,
    intent: result.intent,
    delay_classification: result.delayClassification,
    order_context: result.orderContext,
    source: result.source,
    disclaimer: result.disclaimer,
  });
});

module.exports = {
  chat,
  ask,
};
