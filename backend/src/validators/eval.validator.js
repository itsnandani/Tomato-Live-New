const { z } = require('zod');

const createEvalActorsSchema = z
  .object({
    riders: z.number().int().min(0, 'riders must be >= 0').max(50, 'riders must be <= 50').default(0),
    restaurants: z
      .number()
      .int()
      .min(0, 'restaurants must be >= 0')
      .max(50, 'restaurants must be <= 50')
      .default(0),
    customers: z
      .number()
      .int()
      .min(0, 'customers must be >= 0')
      .max(50, 'customers must be <= 50')
      .default(0),
    near: z.object({
      lat: z.number().min(-90, 'lat must be >= -90').max(90, 'lat must be <= 90'),
      lng: z.number().min(-180, 'lng must be >= -180').max(180, 'lng must be <= 180'),
    }),
    rider_capacity: z
      .number()
      .int()
      .min(1, 'rider_capacity must be >= 1')
      .max(5, 'rider_capacity must be <= 5')
      .default(2),
  })
  .refine((data) => data.riders + data.restaurants + data.customers >= 1, {
    message: 'At least one actor (riders, restaurants, or customers) must be requested',
    path: ['riders'],
  });

module.exports = {
  createEvalActorsSchema,
};
