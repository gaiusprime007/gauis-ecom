import { z } from "zod";

export const updateProfileSchema = z.object({
  first_name: z.string().max(80).optional(),
  last_name: z.string().max(80).optional(),
  email: z.string().email().max(160).optional(),
  farm_name: z.string().max(120).optional(),
  region: z.string().max(80).optional(), // farm's operating region
  // The farm sets its own delivery charge; it is applied per farm in a
  // basket and becomes the order's delivery_fee.
  delivery_fee: z.coerce.number().min(0).max(10000).optional(),
});
