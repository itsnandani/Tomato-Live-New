const { z } = require('zod');

const createMenuItemSchema = z.object({
  name: z.string().trim().min(2).max(160),
  description: z.string().trim().max(800).optional().default(''),
  category: z.string().trim().min(2).max(80).optional().default('Mains'),
  priceCents: z.number().int().min(0).max(10000000),
  isVeg: z.boolean().optional().default(false),
  isAvailable: z.boolean().optional().default(true),
  imageUrl: z.string().url().optional().or(z.literal('')).nullable(),
});

const updateMenuItemSchema = createMenuItemSchema.partial();

const toggleOpenSchema = z.object({
  isOpen: z.boolean(),
});

const updateRestaurantProfileSchema = z
  .object({
    name: z.string().trim().min(2).max(160).optional(),
    description: z.string().trim().max(1000).optional(),
    cuisineType: z.string().trim().min(2).max(80).optional(),
    address: z.string().trim().min(5).max(500).optional(),
    prepTimeMinutes: z.number().int().min(5).max(180).optional(),
    isOpen: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, 'Provide at least one field to update');

module.exports = {
  createMenuItemSchema,
  updateMenuItemSchema,
  toggleOpenSchema,
  updateRestaurantProfileSchema,
};
