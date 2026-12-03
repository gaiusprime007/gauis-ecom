import { z } from "zod";

export const createPayoutSchema = z.object({
  type: z.enum(["bank", "mobile_money"]),
  provider: z.string().min(2).max(120),
  // Paystack's identifier for the bank or MoMo network. Required now: the
  // account is resolved before it is stored, and resolving needs it.
  bank_code: z.string().min(2).max(20),
  account_number: z.string().min(4).max(40),
  // Was supplied by the farm; it is now whatever Paystack returns, so this is
  // optional and only kept for comparison.
  //   account_name: z.string().min(2).max(120),
  account_name: z.string().min(2).max(120).optional(),
  is_default: z.boolean().optional(),
});

export const resolveAccountSchema = z.object({
  bank_code: z.string().min(2).max(20),
  account_number: z.string().min(4).max(40),
  // JuniPay resolves a momo number and a bank account through different
  // channels, so the caller says which it is instead of us guessing from the
  // code (mobile money and banks share one code list).
  type: z.enum(["bank", "mobile_money"]).optional(),
});
