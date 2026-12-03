import { z } from "zod";

export const checkoutSchema = z.object({
  address_id: z.string().uuid(),
  payment_method: z.enum(["card", "bank_transfer", "wallet"]).optional(),
  // Pickup collects from the farm: no delivery charged, and delivery zones
  // don't apply — so a customer outside a farm's areas can still order.
  fulfilment: z.enum(["delivery", "pickup"]).optional(),
});
