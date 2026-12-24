const { z } = require('zod');

const updateCustomerProfileSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters').max(120).optional(),
    phone: z
      .string()
      .trim()
      .regex(/^[+0-9()\s-]{7,25}$/, 'Invalid phone number')
      .optional()
      .nullable()
      .or(z.literal('')),
    defaultAddress: z.string().trim().min(5, 'Address must be at least 5 characters').max(500).optional().nullable(),
    latitude: z.number().min(-90).max(90).optional().nullable(),
    longitude: z.number().min(-180).max(180).optional().nullable(),
  })
  .refine(
    (data) => Object.keys(data).length > 0,
    'Provide at least one profile field to update'
  );

module.exports = {
  updateCustomerProfileSchema,
};
