import {
  initializeSchema,
  verifySchema,
  estimateSchema,
  cardChargeSchema,
  momoChargeSchema,
  bankTransferChargeSchema,
  pinSchema,
  otpSchema,
  phoneSchema,
  birthdaySchema,
  referenceSchema,
} from "./payments.validation.js";
import {
  initialize,
  verify,
  isValidWebhook,
  applyWebhook,
  estimateFees,
  quoteForUser,
  chargeCard,
  chargeMobileMoney,
  chargeBankTransfer,
  submitPin,
  submitOtp,
  submitPhone,
  submitBirthday,
  checkChargeStatus,
} from "./payments.service.js";
import pool from "../../configs/db.js";
import { initializeOrderPayment, verifyOrderPayment } from "./order-payments.service.js";
import { z } from "zod";


/**
 * Never charge for a basket that cannot become an order.
 *
 * The quote already knows which farms can't deliver to the chosen address;
 * taking the money anyway produced exactly the situation this whole change is
 * meant to prevent — a successful payment with no order behind it.
 */
function assertOrderable(quote) {
  // Stock first: taking payment for something we cannot supply is the one
  // failure that costs the customer money and us a refund.
  if (quote.in_stock === false) {
    const names = (quote.out_of_stock ?? []).map(
      (i) => `${i.name} (${i.available} left, you wanted ${i.wanted})`
    );
    const err = new Error(
      `Out of stock: ${names.join(", ")}. Update your cart before paying.`
    );
    err.status = 409;
    err.out_of_stock = quote.out_of_stock;
    throw err;
  }

  // A farm without a payout account is NOT a reason to refuse the basket.
  // Blocking it would cost that farm the sale for a settings page they
  // haven't opened yet. Their share is held in the platform account instead
  // (payout_state = 'held') and released automatically the moment they add
  // an account — see payout.sweeper.js. The quote still reports them as
  // `unpayable_farms` so the ledger and the admin console can see it.
  //   if (quote.payable === false) { ...refuse... }

  if (quote.deliverable) return;
  const names = (quote.unavailable_farms ?? []).map((f) => f.farm_name);
  const err = new Error(
    `${names.join(", ")} ${names.length === 1 ? "does not" : "do not"} ` +
      `deliver to this address. Choose pickup or another address before paying.`
  );
  err.status = 409;
  err.unavailable_farms = quote.unavailable_farms;
  throw err;
}

export async function initializeHandler(req, res, next) {
  try {
    const { order_id } = z.object({ order_id: z.string().uuid() }).parse(req.body);
    const data = await initializeOrderPayment(req.user.id, order_id, req.user.email || `${req.user.id}@grocerystore.app`);
    return res.json({ success: true, data });
    /* Legacy cart-based initialization:
    const { address_id, fulfilment, email, order_id, method } = initializeSchema.parse(req.body);
    // Priced server-side from the caller's own cart — same source of truth as
    // /payments/estimate and the /charge endpoints, so this endpoint can no
    // longer be told what to charge.
    const quote = await quoteForUser({
      userId: req.user.id,
      addressId: address_id,
      method: method ?? "card",
      fulfilment,
    });
    const data = await initialize({
      userId: req.user.id,
      addressId: address_id,
      fulfilment,
      email: email || req.user.email,
      // amount, ← was taken straight from the request body
      amount: quote.total,
      serviceFee: quote.service_fee,
      orderId: order_id,
      method,
    });
    return res.json({ success: true, data }); */
  } catch (err) {
    return next(err);
  }
}

export async function verifyHandler(req, res, next) {
  try {
    const { reference } = verifySchema.parse(req.body);
    const result = await verifyOrderPayment(reference, req.user.id);
    return res.json({ success: result.success, status: result.status, data: result });
  } catch (err) {
    return next(err);
  }
}

export async function estimateHandler(req, res, next) {
  try {
    const { address_id, fulfilment, method } = estimateSchema.parse(req.body);
    // Same helper the charge endpoints use, so the quote the customer sees is
    // by construction the amount they get charged.
    const data = await quoteForUser({
      userId: req.user.id,
      addressId: address_id,
      method,
      fulfilment,
    });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
}

// Card data (`card`) is forwarded straight to Paystack and is never logged —
// don't add request/body logging middleware ahead of this route.
export async function chargeCardHandler(req, res, next) {
  try {
    const { address_id, fulfilment, email, order_id, card } = cardChargeSchema.parse(req.body);
    const quote = await quoteForUser({
      userId: req.user.id,
      addressId: address_id,
      method: "card",
      fulfilment,
    });
    assertOrderable(quote);
    const data = await chargeCard({
      userId: req.user.id,
      addressId: address_id,
      fulfilment,
      email: email || req.user.email,
      amount: quote.total,
      serviceFee: quote.service_fee,
      transactionFee: quote.transaction_fee,
      orderId: order_id,
      card,
    });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
}

export async function chargeMomoHandler(req, res, next) {
  try {
    const { address_id, fulfilment, email, order_id, phone, provider } = momoChargeSchema.parse(req.body);
    const quote = await quoteForUser({
      userId: req.user.id,
      addressId: address_id,
      method: "wallet",
      fulfilment,
    });
    assertOrderable(quote);
    const data = await chargeMobileMoney({
      userId: req.user.id,
      addressId: address_id,
      fulfilment,
      email: email || req.user.email,
      amount: quote.total,
      serviceFee: quote.service_fee,
      transactionFee: quote.transaction_fee,
      orderId: order_id,
      phone,
      provider,
    });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
}

export async function chargeBankTransferHandler(req, res, next) {
  try {
    const { address_id, fulfilment, email, order_id } = bankTransferChargeSchema.parse(req.body);
    const quote = await quoteForUser({
      userId: req.user.id,
      addressId: address_id,
      method: "bank_transfer",
      fulfilment,
    });
    assertOrderable(quote);
    const data = await chargeBankTransfer({
      userId: req.user.id,
      addressId: address_id,
      fulfilment,
      email: email || req.user.email,
      amount: quote.total,
      serviceFee: quote.service_fee,
      transactionFee: quote.transaction_fee,
      orderId: order_id,
    });
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
}

function challengeHandler(schema, field, submitFn) {
  return async (req, res, next) => {
    try {
      const parsed = schema.parse(req.body);
      const data = await submitFn(parsed.reference, parsed[field]);
      return res.json({ success: true, data });
    } catch (err) {
      return next(err);
    }
  };
}

export const submitPinHandler = challengeHandler(pinSchema, "pin", submitPin);
export const submitOtpHandler = challengeHandler(otpSchema, "otp", submitOtp);
export const submitPhoneHandler = challengeHandler(phoneSchema, "phone", submitPhone);
export const submitBirthdayHandler = challengeHandler(birthdaySchema, "birthday", submitBirthday);

export async function chargeStatusHandler(req, res, next) {
  try {
    const { reference } = referenceSchema.parse({ reference: req.params.reference });
    const data = await checkChargeStatus(reference);
    return res.json({ success: true, data });
  } catch (err) {
    return next(err);
  }
}

/** Paystack webhook. Must read the raw body (see app.js rawBody capture). */
export async function webhookHandler(req, res) {
  const signature = req.headers["x-paystack-signature"];
  const raw = req.rawBody || JSON.stringify(req.body);
  if (!isValidWebhook(raw, signature)) {
    return res.status(401).json({ success: false, message: "Invalid signature" });
  }
  try {
    if (req.body?.event === 'charge.success') {
      const reference = req.body?.data?.reference;
      const payment = await pool.query('SELECT gateway FROM payments WHERE reference = $1', [reference]);
      if (payment.rows[0]?.gateway === 'paystack_order') await verifyOrderPayment(reference);
      else await applyWebhook(req.body);
    }
  } catch (err) {
    console.error("Webhook apply error:", err.message);
    return res.sendStatus(500);
  }
  return res.sendStatus(200);
}

/**
 * JuniPay callback.
 *
 * Nothing in the body is taken as fact: JuniPay signs nothing, so anyone
 * could post here. It carries a transaction id, which is all we want — the
 * handler stores that id if we didn't have it, then asks /checktranstatus
 * what really happened and acts on that. Always answers 200, because a
 * provider that gets an error back keeps retrying a callback we have already
 * acted on.
 */
export async function junipayCallbackHandler(req, res) {
  const payload = { ...(req.query ?? {}), ...(req.body ?? {}) };
  const reference =
    payload.foreignID ?? payload.foreignId ?? payload.reference ?? null;
  const transId =
    payload.transID ?? payload.transId ?? payload.info?.transID ?? null;

  try {
    if (reference) {
      if (transId) {
        await pool.query(
          `UPDATE payments
              SET provider_trans_id = COALESCE(provider_trans_id, $2)
            WHERE reference = $1`,
          [reference, transId]
        );
      }
      await checkChargeStatus(reference);
    }
  } catch (err) {
    console.error(`[junipay] callback for ${reference}: ${err.message}`);
  }

  return res.status(200).json({ success: true });
}
