import { z } from "zod";

/** Delivery (default) or pickup from the farm. Pickup charges no delivery. */
const fulfilment = z.enum(["delivery", "pickup"]).optional();

export const initializeSchema = z.object({
  // The client no longer says what to charge — the server prices the caller's
  // own cart for `address_id`, exactly like the /charge endpoints. A caller
  // could previously name any figure here and be charged it.
  //   amount: z.number().positive(),              // major units (GH₵)
  address_id: z.string().uuid(),
  fulfilment,
  email: z.string().email().optional(),          // falls back to a placeholder
  order_id: z.string().uuid().optional(),
  method: z.enum(["card", "bank_transfer", "wallet"]).optional(),
});

export const verifySchema = z.object({
  reference: z.string().min(4),
});

// Amounts are never accepted from the client. The server derives every figure
// from the caller's own cart and the delivery address, so `address_id` (plus
// the channel, which sets the gateway fee) is all the client gets to choose.
//
// Replaced the previous client-supplied `subtotal` / `delivery_fee` / `amount`
// fields:
//   subtotal: z.number().nonnegative(),
//   delivery_fee: z.number().nonnegative().default(0),
//   amount: z.number().positive(),
export const estimateSchema = z.object({
  address_id: z.string().uuid(),
  fulfilment,
  method: z.enum(["card", "bank_transfer", "wallet"]).default("card"),
});

export const cardChargeSchema = z.object({
  address_id: z.string().uuid(),
  fulfilment,
  email: z.string().email().optional(),
  order_id: z.string().uuid().optional(),
  card: z.object({
    number: z.string().min(12).max(19),
    cvv: z.string().min(3).max(4),
    expiry_month: z.string().length(2),
    expiry_year: z.string().min(2).max(4),
  }),
});

export const momoChargeSchema = z.object({
  address_id: z.string().uuid(),
  fulfilment,
  email: z.string().email().optional(),
  order_id: z.string().uuid().optional(),
  phone: z.string().min(9),
  provider: z.enum(["mtn", "vod", "atl"]),
});

export const bankTransferChargeSchema = z.object({
  address_id: z.string().uuid(),
  fulfilment,
  email: z.string().email().optional(),
  order_id: z.string().uuid().optional(),
});

export const referenceSchema = z.object({
  reference: z.string().min(4),
});

export const pinSchema = referenceSchema.extend({ pin: z.string().min(4).max(4) });
export const otpSchema = referenceSchema.extend({ otp: z.string().min(4).max(8) });
export const phoneSchema = referenceSchema.extend({ phone: z.string().min(9) });
export const birthdaySchema = referenceSchema.extend({ birthday: z.string().min(8) });
