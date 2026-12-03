import {
  createPayoutSchema,
  resolveAccountSchema,
} from "./payouts.validation.js";
import { listBanks, resolveAccount } from "./junipay.accounts.js";
import {
  listPayouts,
  createPayout,
  deletePayout,
  setDefaultPayout,
} from "./payouts.service.js";

export async function list(req, res, next) {
  try {
    return res.json({ success: true, data: await listPayouts(req.user.id) });
  } catch (err) {
    return next(err);
  }
}

export async function create(req, res, next) {
  try {
    const data = createPayoutSchema.parse(req.body);
    return res.status(201).json({ success: true, data: await createPayout(req.user.id, data) });
  } catch (err) {
    return next(err);
  }
}

/** The banks / MoMo networks a payout account can be opened with. */
export async function banks(req, res, next) {
  try {
    const kind = req.query.type === "mobile_money" ? "mobile_money" : "bank";
    return res.json({ success: true, data: await listBanks(kind) });
  } catch (err) {
    return next(err);
  }
}

/**
 * Name lookup for an account, so the farm sees who it belongs to before
 * saving it. Same call the create path makes — this one is just earlier.
 */
export async function resolve(req, res, next) {
  try {
    const { account_number, bank_code, type } = resolveAccountSchema.parse(
      req.body
    );
    return res.json({
      success: true,
      data: await resolveAccount(account_number, bank_code, type),
    });
  } catch (err) {
    return next(err);
  }
}

export async function remove(req, res, next) {
  try {
    return res.json({ success: true, ...(await deletePayout(req.user.id, req.params.id)) });
  } catch (err) {
    return next(err);
  }
}

export async function makeDefault(req, res, next) {
  try {
    const data = await setDefaultPayout(req.user.id, req.params.id);
    if (!data) return res.status(404).json({ success: false, message: "Payout method not found" });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
}
