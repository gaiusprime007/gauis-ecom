import { z } from "zod";

/** One gallery entry, as returned by POST /media/upload. */
const mediaItemSchema = z.object({
  url: z.string().url(),
  storage_key: z.string().max(255).optional(),
  kind: z.enum(["image", "video"]).default("image"),
  thumbnail_url: z.string().url().optional(),
});

export const productMediaSchema = z.array(mediaItemSchema).max(12);

export const createProductSchema = z.object({
  category_id: z.string().uuid(),
  name: z.string().min(2).max(255),
  description: z.string().max(5000).optional(),
  price: z.number().positive(),
  discount_price: z.number().positive().optional(),
  unit: z.string().max(50).optional(),
  image_url: z.string().url().optional(),
  is_active: z.boolean().optional(),
  is_organic: z.boolean().optional(),
  media: productMediaSchema.optional(),
});

export const updateProductSchema = z.object({
  category_id: z.string().uuid().optional(),
  name: z.string().min(2).max(255).optional(),
  description: z.string().max(5000).optional(),
  price: z.number().positive().optional(),
  discount_price: z.number().positive().optional(),
  unit: z.string().max(50).optional(),
  image_url: z.string().url().optional(),
  is_active: z.boolean().optional(),
  is_organic: z.boolean().optional(),
  media: productMediaSchema.optional(),
});
