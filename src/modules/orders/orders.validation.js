import { z } from "zod";

export const updateOrderStatusSchema = z.object({
  // The delivery lifecycle (see ORDER_FLOW in orders.service.js). "shipped"
  // is gone — it is now "picked_up".
  status: z.enum([
    "pending",
    "confirmed",
    "processing",
    "packaged",
    "picked_up",
    "en_route",
    "arrived",
    "delivered",
    "cancelled",
  ]),
});
