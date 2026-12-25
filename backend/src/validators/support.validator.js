const { z } = require('zod');

const supportChatSchema = z.object({
  message: z.string().trim().min(2, 'Message is required').max(1500),
  orderId: z.string().uuid().optional(),
  orderNumber: z.string().trim().max(40).optional(),
});

const supportAskSchema = z
  .object({
    question: z.string().trim().min(2, 'Question must be at least 2 characters').max(1500).optional(),
    message: z.string().trim().min(2, 'Message must be at least 2 characters').max(1500).optional(),
    orderId: z.string().uuid().optional(),
    orderNumber: z.string().trim().max(40).optional(),
  })
  .refine((data) => Boolean(data.question || data.message), {
    message: 'Either question or message is required',
    path: ['question'],
  })
  .transform(({ question, message, orderId, orderNumber }) => ({
    message: question || message,
    ...(orderId ? { orderId } : {}),
    ...(orderNumber ? { orderNumber } : {}),
  }));

module.exports = {
  supportChatSchema,
  supportAskSchema,
};
