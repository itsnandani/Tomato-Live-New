const { z } = require('zod');

const baseUserSchema = {
  email: z.string().trim().toLowerCase().email('Valid email is required').max(255),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password is too long'),
  fullName: z.string().trim().min(2, 'Full name is required').max(120),
  phone: z
    .string()
    .trim()
    .regex(/^[+0-9()\s-]{7,25}$/, 'Invalid phone number')
    .optional(),
};

const registerCustomerSchema = z.object({
  ...baseUserSchema,
  defaultAddress: z.string().trim().min(5).max(500).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
});

const registerRestaurantSchema = z.object({
  ...baseUserSchema,
  restaurantName: z.string().trim().min(2, 'Restaurant name is required').max(160),
  description: z.string().trim().max(1000).optional().default(''),
  cuisineType: z.string().trim().min(2).max(80).optional().default('Multi-Cuisine'),
  address: z.string().trim().min(5, 'Restaurant address is required').max(500),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  prepTimeMinutes: z.number().int().min(5).max(180).optional().default(25),
});

const registerRiderSchema = z.object({
  ...baseUserSchema,
  vehicleType: z.enum(['bicycle', 'scooter', 'bike', 'car']).optional().default('bike'),
  licensePlate: z.string().trim().max(40).optional(),
  maxActiveOrders: z.number().int().min(1).max(5).optional().default(2),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Valid email is required'),
  password: z.string().min(1, 'Password is required'),
});

module.exports = {
  registerCustomerSchema,
  registerRestaurantSchema,
  registerRiderSchema,
  loginSchema,
};
