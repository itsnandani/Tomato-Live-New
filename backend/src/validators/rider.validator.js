const { z } = require('zod');

const updateLocationSchema = z.object({
  latitude: z.number().min(-90, 'Latitude must be >= -90').max(90, 'Latitude must be <= 90'),
  longitude: z.number().min(-180, 'Longitude must be >= -180').max(180, 'Longitude must be <= 180'),
  heading: z.number().min(0).max(360).optional().nullable(),
  speedKmh: z.number().min(0).max(250).optional().nullable(),
  accuracyMeters: z.number().min(0).max(10000).optional().nullable(),
  isAvailable: z.boolean().optional(),
});

const updateAvailabilitySchema = z.object({
  isAvailable: z.boolean(),
});

const respondOfferSchema = z.object({
  action: z.enum(['accept', 'reject']).optional(),
});

module.exports = {
  updateLocationSchema,
  updateAvailabilitySchema,
  respondOfferSchema,
};
