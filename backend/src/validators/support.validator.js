const { z } = require('zod');

const supportChatSchema = z.object({
  message: z.string().trim().min(2, 'Message is required').max(1500),
  orderId: z.string().uuid().optional(),
  orderNumber: z.string().trim().max(40).optional(),
});

module.exports = {
  supportChatSchema,
};
