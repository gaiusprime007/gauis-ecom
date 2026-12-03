import { z } from "zod";

/**
 * A sign-in code can be requested by phone number or by email address.
 *
 * Email is an alternate route to the *same* account: the phone number is
 * still the account's identity, so an email request resolves to it and the
 * code is stored against it exactly as before.
 */
export const requestOtpSchema = z
  .object({
    phone_number: z.string().min(7).max(20).optional(),
    email: z.string().email().max(160).optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.phone_number && !val.email) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["phone_number"],
        message: "Give a phone number or an email address.",
      });
    }
  });

export const adminLoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(200),
});

export const verifyOtpSchema = z
  .object({
    // One or the other — whichever the code was requested with. Sign-UP is
    // always by phone number (see account_type below): email is a sign-in
    // route to an account that already exists.
    phone_number: z.string().min(7).max(20).optional(),
    email_login: z.string().email().max(160).optional(),
    otp: z.string().min(4).max(10),

    // Optional profile provided at sign-up (registration screen). Applied only
    // when the account is being created / has no value yet.
    account_type: z.enum(["user", "farm"]).optional(), // maps to role customer|farm
    first_name: z.string().max(80).optional(),
    last_name: z.string().max(80).optional(),
    // Required at sign-up (enforced below, since a sign-in sends no profile
    // at all). Every transactional email depends on it — the OTP backstop
    // when SMS fails, payment receipts, and a farm's payout prompts — and
    // only 3 of 33 existing accounts have one, which made those features
    // mostly theatre.
    email: z.string().email().max(160).optional(),

    // ─── Farm sign-up ─────────────────────────────────────────────────────
    // A farm is a business, not a person: it registers with a farm name,
    // where it operates from, and — when it is one site of a larger farm —
    // a branch name. No first/last name is collected.
    farm_name: z.string().max(120).optional(),
    /// The person who runs the farm, captured as one field — a farm has an
    /// owner's name, not a first and last name of its own.
    owner_name: z.string().max(160).optional(),
    location: z.string().max(160).optional(),
    is_branch: z.boolean().optional(),
    branch_name: z.string().max(120).optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.phone_number && !val.email_login) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["phone_number"],
        message: "Give the phone number or email the code was sent to.",
      });
    }
    // An account is created against a phone number, so signing up by email
    // alone has nothing to create.
    if (val.account_type && !val.phone_number) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["phone_number"],
        message: "A phone number is required to create an account.",
      });
    }
    // Sign-up is the only call that carries a profile; a sign-in has no
    // account_type and must not be asked for an email it isn't sending.
    if (val.account_type && !val.email?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["email"],
        message: "An email address is required to create an account.",
      });
    }
  })
  // A seller sign-up must name its farm — it's the storefront's display name
  // and shoppers see it on every product. Shoppers never send this.
  .superRefine((val, ctx) => {
    if (val.account_type !== "farm") return;

    if (!val.farm_name?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["farm_name"],
        message: "farm_name is required when account_type is 'farm'",
      });
    }
    if (!val.owner_name?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["owner_name"],
        message: "owner_name is required when account_type is 'farm'",
      });
    }
    // Customers are shown where their produce comes from, and it is the
    // origin for delivery, so a farm cannot register without one.
    if (!val.location?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["location"],
        message: "location is required when account_type is 'farm'",
      });
    }
    // "Green Acres - East Legon": the branch name is what separates two
    // accounts of the same farm, so it can't be left blank once ticked.
    if (val.is_branch && !val.branch_name?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["branch_name"],
        message: "branch_name is required when is_branch is true",
      });
    }
  });
