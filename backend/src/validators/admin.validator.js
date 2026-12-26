const { z } = require('zod');
const { ORDER_STATUSES } = require('./order.validator');

const paginationFields = {
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(25),
  offset: z.coerce.number().int().min(0).optional().default(0),
};

const adminOrdersQuerySchema = z.object({
  ...paginationFields,
  status: z.enum(ORDER_STATUSES).optional(),
});

const adminCustomersQuerySchema = z.object({
  ...paginationFields,
});

const adminRestaurantsQuerySchema = z.object({
  ...paginationFields,
  isOpen: z.enum(['true', 'false']).optional(),
});

const adminRidersQuerySchema = z.object({
  ...paginationFields,
  isAvailable: z.enum(['true', 'false']).optional(),
  onlineOnly: z.enum(['true', 'false']).optional(),
});

module.exports = {
  adminOrdersQuerySchema,
  adminCustomersQuerySchema,
  adminRestaurantsQuerySchema,
  adminRidersQuerySchema,
};
