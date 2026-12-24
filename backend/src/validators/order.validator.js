const { z } = require('zod');

const ORDER_STATUSES = [
  'PLACED',
  'CONFIRMED',
  'PREPARING',
  'READY_FOR_PICKUP',
  'DISPATCHING',
  'ASSIGNED',
  'PICKED_UP',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
];

const createOrderSchema = z.object({
  restaurantId: z.string().uuid('Valid restaurantId UUID is required'),
  items: z
    .array(
      z.object({
        menuItemId: z.string().uuid('Valid menuItemId UUID is required'),
        quantity: z.number().int().min(1).max(50),
      })
    )
    .min(1, 'At least one item is required')
    .max(50),
  deliveryAddress: z.string().trim().min(5, 'Delivery address is required').max(500),
  deliveryLatitude: z.number().min(-90).max(90),
  deliveryLongitude: z.number().min(-180).max(180),
  specialInstructions: z.string().trim().max(500).optional().default(''),
});

const updateOrderStatusSchema = z.object({
  status: z.enum(ORDER_STATUSES),
  note: z.string().trim().max(300).optional(),
  reason: z.string().trim().max(300).optional(),
});

const listOrdersQuerySchema = z.object({
  status: z.enum(ORDER_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(25),
  offset: z.coerce.number().int().min(0).optional().default(0),
});

module.exports = {
  ORDER_STATUSES,
  createOrderSchema,
  updateOrderStatusSchema,
  listOrdersQuerySchema,
};
