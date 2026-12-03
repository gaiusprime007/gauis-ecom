import crypto from "crypto";
import { completePaidCheckout } from "../checkout/complete.js";
import { notifyUser } from "../notifications/notifications.events.js";
import pool from "../../configs/db.js";
import { deliveryForCart, fulfilmentPlan } from "../checkout/delivery.js";

import {
  charge as junipayCharge,
  // checkoutConfig as junipayCheckoutConfig, // hosted card form — cards are off
  checkTransStatus,
  statusOf as junipayStatus,
  transIdOf as junipayTransId,
  isConfigured as junipayConfigured,
} from "../../lib/junipay/client.js";

// Kept for the legacy Paystack helpers below, which still serve historical
// records (fee maths on old payments, and the subaccount/split code that is
// no longer called).
const PAYSTACK_BASE = "https://api.paystack.co";

function secretKey() {
  const key = process.env.PAYSTACK_SECRET_KEY;
  if (!key) {
    const err = new Error(
      "Payments are not configured. Set PAYSTACK_SECRET_KEY in the environment."
    );
    err.status = 501;
    throw err;
  }
  return key;
}

/** Platform's transaction charge (your revenue). Default 2%. */
export function platformFee(amount) {
  const rate = Number(process.env.PLATFORM_CHARGE_RATE ?? 0.02);
  return Math.round(amount * rate * 100) / 100;
}

// Estimated Paystack Ghana processing rates. These are NOT fetched from
// Paystack — they mirror Paystack's published Ghana pricing at time of
// writing and are configurable via env so they can be corrected without a
// deploy. Confirm against your live Paystack dashboard pricing before
// relying on this for real settlement math.
const PAYSTACK_RATE_CARD = Number(process.env.PAYSTACK_FEE_PERCENT_CARD ?? 0.0195);
const PAYSTACK_RATE_MOMO = Number(process.env.PAYSTACK_FEE_PERCENT_MOMO ?? 0.0195);
const PAYSTACK_FLAT_BANK = Number(process.env.PAYSTACK_FEE_FLAT_BANK ?? 1);

/** Estimated Paystack processing fee for a given channel. */
export function paystackFee(amount, method) {
  if (method === "bank_transfer") return Math.round(PAYSTACK_FLAT_BANK * 100) / 100;
  const rate = method === "wallet" ? PAYSTACK_RATE_MOMO : PAYSTACK_RATE_CARD;
  return Math.round(amount * rate * 100) / 100;
}

/**
 * Full customer-facing payment summary — the four lines the app renders:
 *
 *   subtotal         Σ(price × quantity)
 *   delivery_fee     set by the farm
 *   service_fee      the platform's charge
 *   transaction_fee  Paystack's processing fee
 *   total            the sum, and exactly what gets charged
 *
 * `platform_fee` / `paystack_fee` are kept as aliases so nothing that already
 * reads those keys breaks while the app moves over.
 */
export function estimateFees({ subtotal, deliveryFee = 0, method = "card" }) {
  const base = subtotal + deliveryFee;
  const gatewayFee = paystackFee(base, method);
  const platform = platformFee(base);
  const total = Math.round((base + gatewayFee + platform) * 100) / 100;
  return {
    subtotal: Math.round(subtotal * 100) / 100,
    delivery_fee: Math.round(deliveryFee * 100) / 100,
    service_fee: platform,
    transaction_fee: gatewayFee,
    // Aliases (pre-existing key names).
    paystack_fee: gatewayFee,
    platform_fee: platform,
    total,
  };
}

/**
 * The authoritative amount for a user's current basket.
 *
 * Derives every figure from server state — cart line prices and the address's
 * delivery rule — so the client cannot influence what it is charged. This is
 * the single place both `/payments/estimate` and the charge endpoints get
 * their number from: quoting and charging can never disagree.
 *
 * Returns the same breakdown shape as [estimateFees], plus the cart id.
 */
export async function quoteForUser({
  userId,
  addressId,
  method = "card",
  fulfilment = "delivery",
}) {
  const cartRes = await pool.query(
    `SELECT c.id,
            COALESCE(SUM(ci.quantity * ci.price), 0) AS subtotal
       FROM carts c
       LEFT JOIN cart_items ci ON ci.cart_id = c.id
      WHERE c.user_id = $1 AND c.status = 'active'
      GROUP BY c.id
      ORDER BY c.updated_at DESC
      LIMIT 1`,
    [userId]
  );
  const cart = cartRes.rows[0];
  if (!cart) {
    const e = new Error("Your cart is empty.");
    e.status = 400;
    throw e;
  }
  const subtotal = Number(cart.subtotal);
  if (subtotal <= 0) {
    const e = new Error("Your cart is empty.");
    e.status = 400;
    throw e;
  }

  const addrRes = await pool.query(
    `SELECT id, city, region FROM addresses
      WHERE id = $1 AND user_id = $2 LIMIT 1`,
    [addressId, userId]
  );
  const address = addrRes.rows[0];
  if (!address) {
    const e = new Error("We couldn't find that delivery address.");
    e.status = 404;
    throw e;
  }

  // Pickup: the customer collects from the farm, so nothing is delivered —
  // no delivery fee, and delivery zones don't apply. That's what lets someone
  // outside a farm's delivery areas still order from it.
  // Fulfilment is decided per farm, not per basket: a basket is already one
  // order per farm. Farms that deliver here are delivered; any that don't
  // fall back to pickup instead of blocking the whole order.
  const plan = await fulfilmentPlan(cart.id, address, fulfilment);

  // What delivery *would* cost if everything went by delivery — used only to
  // tell the customer which farms can't be delivered, not to charge.
  const deliveryCheck = await deliveryForCart(cart.id, address);

  const unpayable = await unpayableFarmsInCart(userId);

  // Stock, checked before any money moves. Order creation enforces this too,
  // but it runs *after* the charge has settled — so a basket that went out of
  // stock while the customer was paying became a successful payment with no
  // order behind it, and a refund we had to make. Refusing here is cheaper
  // for everyone.
  const stockRes = await pool.query(
    `SELECT p.name, ci.quantity::int AS wanted,
            COALESCE(i.quantity, 0)::int AS available
       FROM cart_items ci
       JOIN products p ON p.id = ci.product_id
       LEFT JOIN product_inventory i ON i.product_id = ci.product_id
      WHERE ci.cart_id = $1
        AND ci.quantity > COALESCE(i.quantity, 0)`,
    [cart.id]
  );

  return {
    cart_id: cart.id,
    address_id: address.id,
    ...estimateFees({
      subtotal,
      // Only the farms actually delivering contribute a delivery charge.
      deliveryFee: plan.deliveryTotal,
      method,
    }),
    // What the customer asked for. The per-farm answer is `farm_plan`.
    fulfilment,
    // Kept for older clients. Nothing is refused for being undeliverable any
    // more — those farms simply become pickup — so this stays empty.
    //   unavailable_farms: delivery.unavailable,
    //   deliverable: delivery.unavailable.length === 0,
    unavailable_farms: [],
    deliverable: true,
    // Per farm: how it will be fulfilled, what its delivery costs, and where
    // to collect it when it isn't delivered.
    farm_plan: plan.plan.map((p) => ({
      seller_id: p.sellerId,
      farm_name: p.farmName,
      fulfilment: p.fulfilment,
      // Whether this farm delivers here at all — not whether it is doing so
      // on this order. The app needs the first to decide if Delivery can be
      // chosen; the toggle must stay usable while pickup is selected.
      can_deliver: p.canDeliver,
      delivery_fee: p.fee,
      location: p.location,
      phone: p.phone,
      forced_pickup: p.forcedPickup,
    })),
    // Whether delivery is possible at all for this basket and address —
    // independent of what is currently selected. Pickup stays orderable when
    // this is false; the app uses it to disable the delivery choice rather
    // than let it be picked and then refused.
    delivery_available: plan.anyDeliverable,
    delivery_unavailable_farms: deliveryCheck.unavailable,
    // Non-empty means checkout is refused until the basket changes.
    out_of_stock: stockRes.rows.map((r) => ({
      name: r.name,
      wanted: r.wanted,
      available: r.available,
    })),
    in_stock: stockRes.rows.length === 0,
    // Only the farms being collected from — on a mixed basket the delivered
    // farm has no collection point to show.
    pickup_locations: plan.pickups.map((p) => ({
      seller_id: p.sellerId,
      farm_name: p.farmName,
      location: p.location,
      phone: p.phone,
      forced_pickup: p.forcedPickup,
    })),
    // Farms Paystack can't split to. The payment is divided at charge time —
    // our commission to us, the rest straight to each farm — but a farm with
    // no payout account yet has no subaccount to receive it. Informational
    // only: their share is held and paid out as soon as they add one, so the
    // customer is never stopped from buying.
    unpayable_farms: unpayable,
    payable: unpayable.length === 0,
  };
}

/**
 * Refuses a second charge while the customer already has a successful one
 * that hasn't become an order yet.
 *
 * Without this, a charge whose order creation hadn't completed left the cart
 * active — so retrying checkout took the money twice for the same basket.
 */
async function assertNoUnconsumedPayment(userId) {
  const { rows } = await pool.query(
    `SELECT reference, amount FROM payments
      WHERE user_id = $1
        AND status = 'success'
        AND order_id IS NULL
        -- Only charges that can still become an order: one with no stored
        -- address predates this flow and will never auto-complete, so it must
        -- not lock the customer out of buying anything ever again.
        AND address_id IS NOT NULL
        -- And only a recent one. Past this window the sweep has had many
        -- attempts, so something needs a human — blocking the customer
        -- indefinitely helps nobody.
        AND created_at > NOW() - INTERVAL '15 minutes'
      ORDER BY created_at DESC LIMIT 1`,
    [userId]
  );
  const open = rows[0];
  if (!open) return;

  const e = new Error(
    "You already have a completed payment for this basket that hasn't been " +
      "turned into an order yet. Please wait a moment and try again — you " +
      "will not be charged twice."
  );
  e.status = 409;
  e.pending_reference = open.reference;
  throw e;
}

export async function paystack(path, { method = "GET", body } = {}) {
  const res = await fetch(`${PAYSTACK_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey()}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.status === false) {
    const err = new Error(json.message || "Paystack request failed");
    err.status = res.status || 502;
    throw err;
  }
  return json.data;
}

/**
 * Create a Paystack transaction. Returns the hosted checkout URL + reference.
 * A `pending` payment row is recorded so we can reconcile on verify/webhook.
 */
/**
 * Hosted checkout for a known amount.
 *
 * Paystack returned an `authorization_url` to open; JuniPay returns a token
 * and field set for its own hosted form, so this hands back that config under
 * `checkout` and keeps `reference` as the thing both sides agree on.
 */
/**
 * Generic hosted checkout — unused while mobile money is the only channel.
 *
 * Collections go through chargeMobileMoney, which pushes a prompt to the
 * customer's phone. This stays refused rather than half-working.
 */
export async function initialize() {
  const e = new Error(
    "Hosted checkout isn't available. Pay with mobile money instead."
  );
  e.status = 400;
  throw e;
}

//
// export async function initialize({ userId, email, amount, orderId, method, serviceFee }) {
//   assertJunipayReady();
//   const reference = `GS-${crypto.randomUUID()}`;
//   // Prefer the quote's own service fee; recomputing off the grand total
//   // overstates it (see recordPendingCharge).
//   //   const fee = platformFee(amount);
//   const fee = serviceFee ?? platformFee(amount);
//
//   const checkout = await junipayCheckoutConfig({
//     email: email || `${userId}@grocerystore.app`,
//     amount,
//     description: "Grocery Store order payment",
//     foreignID: reference,
//     callbackUrl: junipayCallbackUrl(),
//     redirectUrl: junipayRedirectUrl(reference),
//   });
//
//   await pool.query(
//     `INSERT INTO payments
//        (id, reference, order_id, user_id, amount, fee, method, status, gateway)
//      VALUES
//        (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 'pending', 'junipay')`,
//     [reference, orderId ?? null, userId, amount, fee, method ?? "card"]
//   );
//
//   return { reference, checkout };
// }


// Superseded: Paystack's /transaction/initialize.
//
// export async function initialize({ userId, email, amount, orderId, method, serviceFee }) {
//   const reference = `GS-${crypto.randomUUID()}`;
//   // Prefer the quote's own service fee; recomputing off the grand total
//   // overstates it (see recordPendingCharge).
//   //   const fee = platformFee(amount);
//   const fee = serviceFee ?? platformFee(amount);
//
//   const data = await paystack("/transaction/initialize", {
//     method: "POST",
//     body: {
//       email: email || `${userId}@grocerystore.app`,
//       amount: Math.round(amount * 100), // pesewas
//       currency: process.env.PAYSTACK_CURRENCY || "GHS",
//       reference,
//       callback_url: process.env.PAYSTACK_CALLBACK_URL || undefined,
//       metadata: { user_id: userId, order_id: orderId ?? null },
//     },
//   });
//
//   await pool.query(
//     `INSERT INTO payments
//        (id, reference, order_id, user_id, amount, fee, method, status, authorization_url)
//      VALUES
//        (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 'pending', $7)`,
//     [reference, orderId ?? null, userId, amount, fee, method ?? "card", data.authorization_url]
//   );
//
//   return {
//     authorization_url: data.authorization_url,
//     access_code: data.access_code,
//     reference,
//   };
// }


/**
 * Verify a transaction with Paystack (server-side source of truth) and settle
 * the local payment + linked order.
 */
/**
 * Verify a charge against the gateway and settle whatever follows from it.
 *
 * Under JuniPay the authority is `/checktranstatus`, keyed on its transaction
 * id — so this now delegates to the same path the callback and the app's
 * polling use, instead of Paystack's reference-keyed verify.
 */
export async function verify(reference) {
  return checkChargeStatus(reference);
}

// Superseded by checkChargeStatus: Paystack verified by OUR reference, which
// JuniPay's status endpoint does not accept.
//
// export async function verify(reference) {
//   const data = await paystack(`/transaction/verify/${encodeURIComponent(reference)}`);
//   const success = data.status === "success";
//
//   const { rows } = await pool.query(
//     `UPDATE payments SET
//         status = $2,
//         gateway_response = $3,
//         updated_at = CURRENT_TIMESTAMP
//      WHERE reference = $1
//      RETURNING id, order_id, amount, fee, status`,
//     [reference, success ? "success" : "failed", data]
//   );
//
//   const payment = rows[0];
//   if (payment?.order_id && success) {
//     await pool.query(
//       `UPDATE orders SET status = 'processing' WHERE id = $1 AND status = 'pending'`,
//       [payment.order_id]
//     );
//   }
//
//   if (payment && success && !payment.order_id) {
//     await completePaidCheckout(reference);
//   }
//
//   if (payment) {
//     const owner = await pool.query(
//       `SELECT user_id FROM payments WHERE reference = $1`,
//       [reference]
//     );
//     await notifyUser(owner.rows[0]?.user_id, {
//       kind: "payment",
//       order_id: payment.order_id,
//       status: payment.status,
//     });
//   }
//
//   return { success, reference, payment };
// }


/** Verify a Paystack webhook signature against the raw request body. */
export function isValidWebhook(rawBody, signature) {
  if (!signature) return false;
  const hash = crypto
    .createHmac("sha512", secretKey())
    .update(rawBody)
    .digest("hex");
  return hash === signature;
}

/** Apply a verified webhook event. */
export async function applyWebhook(event) {
  if (event?.event !== "charge.success") return;
  const reference = event.data?.reference;
  if (!reference) return;
  await verify(reference); // re-verify + settle idempotently
}

// ═════════════════════════════════════════════════════════════════════════
// Charge API — native in-app payment UI (card / mobile money / bank
// transfer) instead of the hosted-checkout redirect above. Card numbers are
// forwarded straight to Paystack over HTTPS and are never logged or
// persisted anywhere in this backend (see recordPendingCharge / callers —
// only the reference, method, amount and fee are stored).
// ═════════════════════════════════════════════════════════════════════════

// ─── Revenue split (farms get 98% of their items, automatically) ──────────
// Verified live against Paystack's test API: subaccount settlement_bank
// accepts "MTN"/"VOD"/"ATL" directly for mobile-money payout methods, and a
// flat-amount Transaction Split correctly carves out each farm's share while
// leaving delivery fee + platform fee + Paystack's own fee with the main
// account. Bank-type payout methods aren't wired up yet (no bank-code picker
// in the app) — those farms just don't get an automatic split until then.

const MOMO_BANK_CODES = { mtn: "MTN", vodafone: "VOD", vod: "VOD", airteltigo: "ATL", atl: "ATL" };

function momoBankCode(providerText) {
  const p = (providerText ?? "").toLowerCase();
  if (p.includes("mtn")) return "MTN";
  if (p.includes("vodafone") || p === "vod") return "VOD";
  if (p.includes("airteltigo") || p.includes("tigo") || p === "atl") return "ATL";
  return MOMO_BANK_CODES[p] ?? null;
}

/**
 * Create (or return the cached) Paystack subaccount for a farm's active
 * payout account.
 *
 * Exactly one account per farm receives money, so this reads the one marked
 * default rather than picking the first row that looks usable. Its
 * `bank_code` was verified with Paystack when the account was added; the
 * provider-name guess below is only a fallback for accounts saved before
 * verification existed.
 */
export async function ensureFarmSubaccount(sellerId) {
  const { rows } = await pool.query(
    `SELECT id, type, provider, bank_code, account_number, account_name,
            paystack_subaccount_code
     FROM payout_methods
     WHERE user_id = $1 AND is_default
     LIMIT 1`,
    [sellerId]
  );
  const method = rows[0];
  if (!method) return null;
  if (method.paystack_subaccount_code) return method.paystack_subaccount_code;

  // Was: mobile-money only, with the network guessed from free text.
  //   const bankCode = momoBankCode(method.provider);
  const bankCode = method.bank_code || momoBankCode(method.provider);
  if (!bankCode) return null;

  try {
    const data = await paystack("/subaccount", {
      method: "POST",
      body: {
        business_name: method.account_name || "Farm",
        settlement_bank: bankCode,
        account_number: method.account_number,
        percentage_charge: Number(process.env.PLATFORM_CHARGE_RATE ?? 0.02) * 100,
      },
    });
    await pool.query(
      `UPDATE payout_methods SET paystack_subaccount_code = $2 WHERE id = $1`,
      [method.id, data.subaccount_code]
    );
    return data.subaccount_code;
  } catch {
    // Paystack wouldn't take these details. There is no escrow to fall back
    // on: a farm we can't split to is a farm whose items can't be paid for.
    return null;
  }
}

/** This user's active cart, grouped by seller — the basis for the revenue split. */
async function cartFarmSubtotals(userId) {
  const { rows } = await pool.query(
    `SELECT c.id AS cart_id, p.seller_id,
            SUM(ci.quantity * ci.price)::numeric AS subtotal
     FROM cart_items ci
     JOIN carts c ON c.id = ci.cart_id
     JOIN products p ON p.id = ci.product_id
     WHERE c.user_id = $1 AND c.status = 'active' AND p.seller_id IS NOT NULL
     GROUP BY c.id, p.seller_id`,
    [userId]
  );
  return rows.map((r) => ({
    sellerId: r.seller_id,
    subtotal: Number(r.subtotal),
    cartId: r.cart_id,
  }));
}

/**
 * The farms in this cart that Paystack can't be told to pay.
 *
 * Every charge is split at the moment it settles, so this has to be known
 * before the money moves — not discovered afterwards.
 */
export async function unpayableFarmsInCart(userId) {
  const shares = await cartFarmSubtotals(userId);
  const out = [];
  for (const { sellerId } of shares) {
    if (await ensureFarmSubaccount(sellerId)) continue;
    const { rows } = await pool.query(
      `SELECT COALESCE(farm_display_name, farm_name, full_name, 'This farm')
              AS farm_name
         FROM users WHERE id = $1`,
      [sellerId]
    );
    out.push({ seller_id: sellerId, farm_name: rows[0]?.farm_name ?? "This farm" });
  }
  return out;
}

/**
 * Can this farm actually be paid? True when it has a mobile-money payout
 * method Paystack accepted (or will accept). Checkout records the answer on
 * the settlement so an unpaid farm is visible instead of silent.
 */
export async function farmCanBePaid(sellerId) {
  return (await ensureFarmSubaccount(sellerId)) !== null;
}

/**
 * Builds a dynamic Paystack Transaction Split for this user's cart: each
 * farm with a resolvable mobile-money payout method gets 98% of their own
 * items' subtotal (flat pesewas amount), leaving delivery fee + platform fee
 * + Paystack's fee with the main account. Returns null if no farm in the
 * cart has payout details set up yet (charge proceeds without a split).
 */
// Unused while the platform holds funds in escrow: nothing is split at charge
// time any more. Kept because it is the exact shape we would need again if
// instant settlement ever returns, and because it documents how a farm's
// share is calculated (goods less commission, plus delivery in full).
async function buildRevenueSplit(userId, addressId, fulfilment = "delivery") {
  const farmShares = await cartFarmSubtotals(userId);
  const platformRate = Number(process.env.PLATFORM_CHARGE_RATE ?? 0.02);

  // The farm sets the delivery charge and performs the delivery, so it is
  // paid through to them in full. Previously it stayed with the platform,
  // which meant a farm raising its delivery price earned nothing extra.
  // The split is built at charge time from the cart; price delivery against
  // the same address the customer is checking out to.
  const cartId = farmShares[0]?.cartId;
  const address = addressId
    ? (
        await pool.query(
          `SELECT city, region FROM addresses WHERE id = $1 AND user_id = $2 LIMIT 1`,
          [addressId, userId]
        )
      ).rows[0]
    : null;
  // No delivery is charged on a pickup order, so there is none to pass on.
  // Per-farm, and only for the farms actually being delivered to — on a
  // mixed basket one farm's delivery is paid through while another's items
  // are being collected and carry no delivery at all.
  //   cartId && fulfilment !== "pickup" ? (await deliveryForCart(...)).fees : new Map()
  const deliveryBySeller = cartId
    ? (await fulfilmentPlan(cartId, address, fulfilment)).feesBySeller
    : new Map();

  const subaccounts = [];
  for (const { sellerId, subtotal } of farmShares) {
    if (subtotal <= 0) continue;
    const code = await ensureFarmSubaccount(sellerId);
    if (!code) continue;
    const delivery = Number(deliveryBySeller.get(sellerId) ?? 0);
    // Commission is charged on goods only — not on the farm's delivery.
    const farmSharePesewas = Math.round(
      (subtotal * (1 - platformRate) + delivery) * 100
    );
    if (farmSharePesewas > 0) subaccounts.push({ subaccount: code, share: farmSharePesewas });
  }
  if (!subaccounts.length) return null;

  const split = await paystack("/split", {
    method: "POST",
    body: {
      name: `order-${Date.now()}`,
      type: "flat",
      currency: process.env.PAYSTACK_CURRENCY || "GHS",
      subaccounts,
      bearer_type: "account", // platform bears Paystack's own transaction fee
    },
  });
  return split.split_code;
}

/** Where JuniPay posts its (unsigned, advisory) callback. */
function junipayCallbackUrl() {
  const base = (
    process.env.PUBLIC_API_URL ??
    process.env.JUNIPAY_CALLBACK_BASE ??
    ""
  ).replace(/\/+$/, "");
  return `${base}/payments/junipay/callback`;
}

/**
 * Refuse early and clearly when the gateway isn't set up, rather than letting
 * a checkout fail somewhere deeper with a confusing message.
 */
function assertJunipayReady() {
  if (junipayConfigured()) return;
  const e = new Error(
    "Payments are temporarily unavailable — the payment gateway is not configured."
  );
  e.status = 503;
  throw e;
}

async function recordPendingCharge({
  reference,
  orderId,
  userId,
  amount,
  method,
  provider,
  serviceFee,
  transactionFee,
  addressId,
  fulfilment = "delivery",
  cartId,
}) {
  // The quote prices its fees off the base (subtotal + delivery); `amount` is
  // the grand total, which already includes them. Recomputing here charged the
  // rates against the total and wrote fees that disagreed with what the
  // customer was quoted, so prefer the quote's own figures and only fall back
  // to recomputing when a caller hasn't supplied them.
  //   const fee = platformFee(amount);
  //   const gatewayFee = paystackFee(amount, method);
  const fee = serviceFee ?? platformFee(amount);
  const gatewayFee = transactionFee ?? paystackFee(amount, method);
  await pool.query(
    `INSERT INTO payments
       (id, reference, order_id, user_id, amount, fee, paystack_fee, method, status,
        provider, address_id, fulfilment, cart_id, gateway)
     VALUES
       (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9, $10, $11,
        'junipay')
     ON CONFLICT (reference) DO NOTHING`,
    [
      reference,
      orderId ?? null,
      userId,
      amount,
      fee,
      gatewayFee,
      method,
      provider ?? null,
      addressId ?? null,
      fulfilment,
      cartId ?? null,
    ]
  );
}

/**
 * Update the local payment row + settle the order from a charge response.
 *
 * Reads both shapes. Paystack put its state in `data.status` as one of a long
 * list including card-challenge steps; JuniPay answers
 * `{ code, info: { status, transID } }` with only success/pending/failed, and
 * its id has to be kept because a status check is keyed on that, not on our
 * reference.
 */
async function applyChargeResult(reference, data) {
  //   const status = data.status;
  //   const success = status === "success";
  const state = junipayStatus(data); // success | pending | failed
  const rawStatus = data?.status ?? data?.info?.status ?? state;
  const success = state === "success";
  const terminalFailed = state === "failed";
  const transId = junipayTransId(data);

  const { rows } = await pool.query(
    `UPDATE payments SET
        status = $2,
        gateway_response = $3,
        provider_trans_id = COALESCE($4, provider_trans_id),
        updated_at = CURRENT_TIMESTAMP
     WHERE reference = $1
     RETURNING id, order_id, amount, fee, status`,
    [
      reference,
      success ? "success" : terminalFailed ? "failed" : "pending",
      data,
      transId,
    ]
  );
  void rawStatus;

  const payment = rows[0];
  if (payment?.order_id && success) {
    await pool.query(
      `UPDATE orders SET status = 'processing' WHERE id = $1 AND status = 'pending'`,
      [payment.order_id]
    );
  }

  // The order is created here, in the same server-side sequence that observes
  // the payment succeeding — not by a second request from the app. That is
  // what makes a paid-but-orderless charge impossible.
  if (payment && success && !payment.order_id) {
    await completePaidCheckout(reference);
  }

  // Only the settled outcomes are worth waking the app for; the interim
  // challenge states (send_pin/send_otp) are handled by the checkout UI.
  if (payment && (success || terminalFailed)) {
    const owner = await pool.query(
      `SELECT user_id FROM payments WHERE reference = $1`,
      [reference]
    );
    await notifyUser(owner.rows[0]?.user_id, {
      kind: "payment",
      order_id: payment.order_id,
      status: payment.status,
    });
  }

  return payment;
}

/**
 * Card charge — first step. Response `status` may be `success`, or a
 * challenge step (`send_pin` | `send_otp` | `send_phone` | `send_birthday`),
 * each needing the matching submit* call below with the same `reference`.
 */
/**
 * Card payment — now a hosted checkout, not a raw-card charge.
 *
 * Paystack accepted the card number directly (the commented block below) and
 * walked the 3-D Secure challenge through submitPin/submitOtp. JuniPay has no
 * equivalent: cards go through its hosted JuniPop form, which the app opens in
 * a WebView. That is also why none of the challenge endpoints below are used
 * any more — and it means this backend never touches a card number.
 *
 * Returns the config the app needs to open the form. The payment row is
 * written first, so a charge that completes is always matched to something we
 * already know about.
 */
/**
 * Card payments are not offered.
 *
 * Paystack took a card number directly and we walked its 3-D Secure
 * challenges; JuniPay would instead need its hosted form in a WebView. Cards
 * are out of scope for now, so this refuses rather than leaving a payment
 * option that cannot settle. Mobile money is the only collection channel —
 * see chargeMobileMoney.
 */
export async function startCardCheckout() {
  const e = new Error(
    "Card payment isn't available. Pay with mobile money instead."
  );
  e.status = 400;
  throw e;
}

/** The route the app still calls for cards; same refusal. */
export const chargeCard = startCardCheckout;

/** Challenge steps belonged to the card flow — nothing submits here now. */
export const submitPin = () => submitChallenge("submit_pin");
export const submitOtp = () => submitChallenge("submit_otp");
export const submitPhone = () => submitChallenge("submit_phone");
export const submitBirthday = () => submitChallenge("submit_birthday");

// Kept for the day cards come back: JuniPay's hosted-form config, which needs
// no PAN to reach this backend.
//
// export async function startCardCheckout({ userId, addressId, fulfilment,
//   email, amount, orderId, serviceFee, transactionFee }) {
//   await assertNoUnconsumedPayment(userId);
//   assertJunipayReady();
//   const reference = `GS-${crypto.randomUUID()}`;
//   await recordPendingCharge({ reference, orderId, userId, amount,
//     method: "card", serviceFee, transactionFee, addressId, fulfilment });
//   const config = await junipayCheckoutConfig({ email, amount,
//     description: "Grocery Store order payment", foreignID: reference,
//     callbackUrl: junipayCallbackUrl(),
//     redirectUrl: junipayRedirectUrl(reference) });
//   return { reference, status: "pending", checkout: config };
// }
//
// export async function startCardCheckout({
//   userId,
//   addressId,
//   fulfilment = "delivery",
//   email,
//   amount,
//   orderId,
//   serviceFee,
//   transactionFee,
// }) {
//   await assertNoUnconsumedPayment(userId);
//   assertJunipayReady();
//
//   const reference = `GS-${crypto.randomUUID()}`;
//   await recordPendingCharge({
//     reference,
//     orderId,
//     userId,
//     amount,
//     method: "card",
//     serviceFee,
//     transactionFee,
//     addressId,
//     fulfilment,
//   });
//
//   const config = await junipayCheckoutConfig({
//     email: email || `${userId}@grocerystore.app`,
//     amount,
//     description: "Grocery Store order payment",
//     foreignID: reference,
//     callbackUrl: junipayCallbackUrl(),
//     redirectUrl: junipayRedirectUrl(reference),
//   });
//
//   return { reference, status: "pending", checkout: config };
// }


// Superseded by startCardCheckout: JuniPay has no card-charge endpoint that
// takes a PAN, and we are better off never receiving one.
//
// export async function chargeCard({ userId, addressId, fulfilment = "delivery", email, amount, orderId, card, serviceFee, transactionFee }) {
//   await assertNoUnconsumedPayment(userId);
//   const reference = `GS-${crypto.randomUUID()}`;
//   await recordPendingCharge({ reference, orderId, userId, amount, method: "card", serviceFee, transactionFee, addressId, fulfilment });
//   // Escrow: the whole charge lands in the platform account and each farm is
//   // paid when it confirms its order. Splitting here moved money to farms
//   // before anyone had agreed to supply the order, which made a cancellation a
//   // clawback instead of a refund.
//   //   // Escrow — see the card path above.
//   //   const splitCode = await buildRevenueSplit(userId, addressId, fulfilment);
//   const splitCode = null;
//
//   const data = await paystack("/charge", {
//     method: "POST",
//     body: {
//       email: email || `${userId}@grocerystore.app`,
//       amount: Math.round(amount * 100),
//       currency: process.env.PAYSTACK_CURRENCY || "GHS",
//       reference,
//       metadata: { user_id: userId, order_id: orderId ?? null },
//       ...(splitCode ? { split_code: splitCode } : {}),
//       card: {
//         number: card.number,
//         cvv: card.cvv,
//         expiry_month: card.expiry_month,
//         expiry_year: card.expiry_year,
//       },
//     },
//   });
//
//   await applyChargeResult(reference, data);
//   return { reference, status: data.status, display_text: data.display_text ?? null };
// }


/**
 * Card challenge steps (PIN / OTP / phone / birthday) existed because we sent
 * Paystack a card number and then walked its 3-D Secure flow. JuniPay's
 * hosted form does all of that itself, inside the WebView, so there is
 * nothing here for the app to submit.
 */
async function submitChallenge(path, reference) {
  void path;
  void reference;
  const e = new Error(
    "This step is handled inside the payment form now — nothing to submit."
  );
  e.status = 410;
  throw e;
}



/**
 * Mobile money charge. Completes offline — the customer approves via a
 * USSD/app prompt on their phone. Some networks (MTN) may also return a
 * `send_otp` challenge. Final settlement is confirmed by webhook; the app
 * should poll `checkChargeStatus` in the meantime for UI feedback.
 */
export async function chargeMobileMoney({ userId, addressId, fulfilment = "delivery", email, amount, orderId, phone, provider, serviceFee, transactionFee }) {
  await assertNoUnconsumedPayment(userId);
  const reference = `GS-${crypto.randomUUID()}`;
  await recordPendingCharge({ reference, orderId, userId, amount, method: "wallet", provider, serviceFee, transactionFee, addressId, fulfilment });
  // Paystack's mobile-money charge. JuniPay takes cedis (not pesewas), needs
  // no split (escrow is the only model it supports), and pushes a prompt to
  // the customer's phone the same way.
  //   const data = await paystack("/charge", { method: "POST", body: {
  //     email, amount: Math.round(amount * 100), currency, reference,
  //     metadata, mobile_money: { phone, provider } } });
  assertJunipayReady();
  const data = await junipayCharge({
    channel: "mobile_money",
    amount,
    senderEmail: email || `${userId}@grocerystore.app`,
    description: `Grocery Store order payment`,
    foreignID: reference,
    callbackUrl: junipayCallbackUrl(),
    phoneNumber: phone,
    provider,
  });

  await applyChargeResult(reference, data);
  return {
    reference,
    status: junipayStatus(data),
    // What to tell the customer to do next — JuniPay returns its prompt text
    // in one of a couple of places.
    display_text:
      data?.info?.message ??
      data?.message ??
      "Approve the prompt on your phone to complete payment.",
  };
}

/** Bank transfer charge — returns a temporary virtual account to display for the customer to pay into. */
/**
 * Bank transfer — not offered by JuniPay.
 *
 * Paystack issued a temporary virtual account to pay into (the commented
 * block below). JuniPay's collection API has no equivalent in the contract we
 * integrate against, so rather than leave a payment option that silently
 * cannot settle, this refuses and the app hides the option.
 */
export async function chargeBankTransfer() {
  const e = new Error(
    "Bank transfer isn't available. Pay with mobile money or a card instead."
  );
  e.status = 400;
  throw e;
}

// Superseded: Paystack's dynamic virtual account.
//
// export async function chargeBankTransfer({ userId, addressId, fulfilment = "delivery", email, amount, orderId, serviceFee, transactionFee }) {
//   await assertNoUnconsumedPayment(userId);
//   const reference = `GS-${crypto.randomUUID()}`;
//   await recordPendingCharge({ reference, orderId, userId, amount, method: "bank_transfer", serviceFee, transactionFee, addressId, fulfilment });
//   // Escrow — see the card path above.
//   //   const splitCode = await buildRevenueSplit(userId, addressId, fulfilment);
//   const splitCode = null;
//
//   const data = await paystack("/charge", {
//     method: "POST",
//     body: {
//       email: email || `${userId}@grocerystore.app`,
//       amount: Math.round(amount * 100),
//       currency: process.env.PAYSTACK_CURRENCY || "GHS",
//       reference,
//       metadata: { user_id: userId, order_id: orderId ?? null },
//       ...(splitCode ? { split_code: splitCode } : {}),
//       bank_transfer: {},
//     },
//   });
//
//   await applyChargeResult(reference, data);
//   return {
//     reference,
//     status: data.status,
//     account_number: data.account_number ?? null,
//     account_name: data.account_name ?? null,
//     bank_name: data.bank?.name ?? null,
//     account_expires_at: data.account_expires_at ?? null,
//   };
// }


/** Poll a charge's current status (for offline mobile money / bank transfer while awaiting webhook). */
/**
 * Ask the gateway what happened to a charge.
 *
 * JuniPay keys this on its own transaction id, so the id captured when the
 * charge was created is what we send; without it there is nothing to ask
 * about and the payment stays pending until a callback brings the id.
 */
export async function checkChargeStatus(reference) {
  //   const data = await paystack(`/charge/${encodeURIComponent(reference)}`);
  const { rows } = await pool.query(
    `SELECT provider_trans_id, status FROM payments WHERE reference = $1 LIMIT 1`,
    [reference]
  );
  const transId = rows[0]?.provider_trans_id;
  if (!transId) {
    return { reference, status: rows[0]?.status ?? "pending", payment: null };
  }

  const data = await checkTransStatus(transId);
  const payment = await applyChargeResult(reference, data);
  return { reference, status: junipayStatus(data), payment };
}
