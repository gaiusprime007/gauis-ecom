import crypto from "crypto";
import pool from "../../configs/db.js";
import {
  transfer as junipayTransfer,
  checkTransStatus,
  statusOf as junipayStatus,
  transIdOf as junipayTransId,
} from "../../lib/junipay/client.js";
import { reconcilePendingRefunds } from "../payments/refunds.service.js";

/**
 * Paying farms out of escrow.
 *
 * The platform holds the whole charge. A farm's share becomes payable the
 * moment it **confirms** the order — which is also the moment the order stops
 * being cancellable, so the two rules guard each other: money only leaves
 * while a refund is still owed to nobody.
 *
 * States, in order:
 *   escrow      paid for, farm hasn't confirmed — refundable, not payable
 *   pending     transfer sent to Paystack, not yet delivered (e.g. OTP)
 *   transferred money reached the farm
 *   held        payable, but the farm has no payout account yet
 *   refunded    the order was cancelled and the customer got their money back
 *
 * Nothing here needs a human: confirmation triggers a release, adding a payout
 * account triggers a release of anything waiting on one, and a periodic sweep
 * catches whatever failed in between.
 */

const PAYSTACK_BASE = "https://api.paystack.co";

function secretKey() {
  const key = process.env.PAYSTACK_SECRET_KEY;
  if (!key) throw new Error("PAYSTACK_SECRET_KEY is not set");
  return key;
}

async function paystack(path, { method = "GET", body } = {}) {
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

/** Gateway transfer status → our payout_state. */
function transferState(status) {
  switch (status) {
    case "success":
      return "transferred";
    case "failed":
      return "failed";
    default:
      // pending — accepted, but the money hasn't moved yet.
      return "pending";
  }
}

/** Where JuniPay posts disbursement callbacks (advisory; status is truth). */
function payoutCallbackUrl() {
  const base = (
    process.env.PUBLIC_API_URL ??
    process.env.JUNIPAY_CALLBACK_BASE ??
    ""
  ).replace(/\/+$/, "");
  return `${base}/payouts/junipay/callback`;
}

const MOMO_BANK_CODES = {
  mtn: "MTN",
  vodafone: "VOD",
  vod: "VOD",
  telecel: "VOD",
  airteltigo: "ATL",
  atl: "ATL",
};

function momoBankCode(providerText) {
  const p = (providerText ?? "").toLowerCase();
  if (p.includes("mtn")) return "MTN";
  if (p.includes("vodafone") || p.includes("telecel") || p === "vod") return "VOD";
  if (p.includes("airteltigo") || p.includes("tigo") || p === "atl") return "ATL";
  return MOMO_BANK_CODES[p] ?? null;
}

/**
 * The farm's Paystack transfer recipient, created on first use and cached.
 * Returns null when the farm has no payout method we can resolve — the
 * settlement then stays held rather than failing.
 */
/**
 * The account a farm is paid into — momo or bank, whichever it made active.
 *
 * JuniPay takes the destination inline on `/transfer`, so there is no
 * recipient record to create first the way Paystack needed. What matters is
 * that the account was verified **with JuniPay**: a Paystack-era row carries
 * Paystack's bank codes, which JuniPay rejects.
 */
async function payoutDestination(sellerId) {
  const { rows } = await pool.query(
    `SELECT id, type, provider, bank_code, account_number, account_name,
            verify_provider
       FROM payout_methods
      WHERE user_id = $1 AND is_default
      LIMIT 1`,
    [sellerId]
  );
  const method = rows[0];
  if (!method) return null;

  if (!method.bank_code || method.verify_provider !== "junipay") {
    console.warn(
      `[payouts] ${sellerId}: payout account predates JuniPay (verified by ` +
        `${method.verify_provider ?? "nothing"}) — it must be re-added before ` +
        `it can be paid.`
    );
    return null;
  }

  return {
    channel: method.type === "bank" ? "bank" : "mobile_money",
    accountNumber: method.type === "bank" ? method.account_number : undefined,
    bankCode: method.type === "bank" ? method.bank_code : undefined,
    phoneNumber: method.type === "bank" ? undefined : method.account_number,
    // Lowercase network name: JuniPay rejects 'MTN' on disbursement endpoints.
    provider:
      method.type === "bank" ? undefined : String(method.bank_code).toLowerCase(),
    accountName: method.account_name,
  };
}

// Superseded: Paystack required a recipient to be created up front, and only
// ever for mobile money (bank payouts needed a bank-code picker we lacked).
//
// async function ensureRecipient(sellerId) {
//   const { rows } = await pool.query(
//     `SELECT id, type, provider, account_number, account_name, paystack_recipient_code
//        FROM payout_methods
//       WHERE user_id = $1 AND type = 'mobile_money'
//       ORDER BY is_default DESC, created_at ASC
//       LIMIT 1`,
//     [sellerId]
//   );
//   const method = rows[0];
//   if (!method) return null;
//   if (method.paystack_recipient_code) return method.paystack_recipient_code;
//
//   const bankCode = momoBankCode(method.provider);
//   if (!bankCode) return null;
//
//   const data = await paystack("/transferrecipient", {
//     method: "POST",
//     body: {
//       type: "mobile_money",
//       name: method.account_name || "Farm",
//       account_number: method.account_number,
//       bank_code: bankCode,
//       currency: process.env.PAYSTACK_CURRENCY || "GHS",
//     },
//   });
//
//   await pool.query(
//     `UPDATE payout_methods SET paystack_recipient_code = $2 WHERE id = $1`,
//     [method.id, data.recipient_code]
//   );
//   return data.recipient_code;
// }


/**
 * Pays out everything currently held for [sellerId].
 *
 * Each settlement is transferred and marked individually, so a partial
 * failure never loses track of which rows were actually paid.
 */
/**
 * Statuses at or past confirmation — the point where a farm's earnings are
 * its own. Cancelled is deliberately absent: that money is refunded.
 */
const PAYABLE_STATUSES = [
  "confirmed",
  "processing",
  "packaged",
  "picked_up",
  "en_route",
  "arrived",
  "delivered",
];

/**
 * Pay a farm everything it has earned that is now payable.
 *
 * "Payable" is the change escrow introduces: a settlement is only released
 * once its order has been confirmed. Before that the money is held for a
 * refund, so paying it out would mean asking for it back.
 */
export async function releaseHeldFor(sellerId) {
  const { rows: held } = await pool.query(
    `SELECT s.id, s.net FROM settlements s
       JOIN orders o ON o.id = s.order_id
      WHERE s.seller_id = $1 AND s.status = 'settled'
        AND s.payout_state IN ('escrow', 'held')
        AND o.status = ANY($2::text[])
        AND s.net > 0
      ORDER BY s.created_at ASC`,
    [sellerId, PAYABLE_STATUSES]
  );
  if (!held.length) return { paid: 0, total: 0 };

  let destination;
  try {
    destination = await payoutDestination(sellerId);
  } catch (err) {
    console.error(`[payouts] destination failed for ${sellerId}: ${err.message}`);
    return { paid: 0, total: 0, error: err.message };
  }
  // No usable account yet: the earnings stay where they are and the farm is
  // nudged in its own app to add one.
  if (!destination) return { paid: 0, total: 0 };

  let paid = 0;
  let total = 0;
  for (const s of held) {
    const amount = Number(s.net);
    const reference = `PO-${crypto.randomUUID()}`;
    try {
      // Cedis, not pesewas — JuniPay works in major units.
      const tr = await junipayTransfer({
        channel: destination.channel,
        amount,
        sender: process.env.PLATFORM_NAME || "Grocery Store",
        receiver: destination.accountName || "Farm",
        narration: `Earnings payout (settlement ${s.id})`,
        foreignID: reference,
        callbackUrl: payoutCallbackUrl(),
        phoneNumber: destination.phoneNumber,
        provider: destination.provider,
        accountNumber: destination.accountNumber,
        bankCode: destination.bankCode,
      });

      // Accepting the request is not the same as the farm being paid:
      // JuniPay answers 'pending' while the disbursement is in flight, and
      // only a status check makes it final.
      const state = transferState(junipayStatus(tr));
      await pool.query(
        `UPDATE settlements
            SET payout_state = $3,
                transfer_reference = $2,
                payout_gateway = 'junipay',
                provider_trans_id = COALESCE($4, provider_trans_id),
                paid_at = CASE WHEN $3 = 'transferred'
                               THEN CURRENT_TIMESTAMP ELSE NULL END
          WHERE id = $1`,
        [s.id, reference, state, junipayTransId(tr)]
      );
      if (state === "transferred") {
        paid += 1;
        total += amount;
      } else {
        console.warn(
          `[payouts] settlement ${s.id}: JuniPay returned ` +
            `'${junipayStatus(tr)}' — accepted but not yet delivered. ` +
            `reconcilePendingTransfers will confirm it.`
        );
      }
    } catch (err) {
      // Insufficient balance / OTP required / rejected — leave it held so the
      // next sweep retries, and record why.
      console.error(`[payouts] transfer failed for settlement ${s.id}: ${err.message}`);
      break; // a balance problem will hit every following row too
    }
  }
  if (paid) {
    console.log(`[payouts] released ${paid} settlement(s), GH₵ ${total.toFixed(2)} → ${sellerId}`);
  }
  return { paid, total };
}

/**
 * Re-checks transfers we initiated but Paystack hadn't completed, so a
 * settlement doesn't sit in 'pending' once the transfer actually lands.
 */
export async function reconcilePendingTransfers() {
  // JuniPay checks status by its OWN transaction id, so a row without one
  // can't be asked about — it waits for the callback to bring the id.
  //   SELECT id, transfer_reference ... (Paystack verified by our reference)
  const { rows } = await pool.query(
    `SELECT id, transfer_reference, provider_trans_id FROM settlements
      WHERE payout_state = 'pending' AND provider_trans_id IS NOT NULL
      LIMIT 50`
  );
  for (const r of rows) {
    try {
      const tr = await checkTransStatus(r.provider_trans_id);
      const state = transferState(junipayStatus(tr));
      if (state === "pending") continue;
      await pool.query(
        `UPDATE settlements
            SET payout_state = $2,
                paid_at = CASE WHEN $2 = 'transferred'
                               THEN CURRENT_TIMESTAMP ELSE NULL END
          WHERE id = $1`,
        [r.id, state]
      );
    } catch (err) {
      console.error(`[payouts] verify failed for ${r.transfer_reference}: ${err.message}`);
    }
  }
  return { checked: rows.length };
}

/** Every farm with held earnings right now. */
/**
 * Release the earnings on one order — called the moment its farm confirms it.
 *
 * Failures are logged, never thrown: a farm confirming an order must not be
 * blocked because Paystack is unreachable. The sweeper retries.
 */
export async function releaseForOrder(orderId) {
  const { rows } = await pool.query(
    `SELECT seller_id FROM settlements
      WHERE order_id = $1 AND status = 'settled'
        AND payout_state IN ('escrow', 'held') AND net > 0`,
    [orderId]
  );
  for (const r of rows) {
    if (!r.seller_id) continue;
    try {
      await releaseHeldFor(r.seller_id);
    } catch (err) {
      console.error(
        `[payouts] release after confirmation failed for order ${orderId}: ${err.message}`
      );
    }
  }
}

export async function sweepHeldPayouts() {
  // Escrowed rows are included: their orders may have been confirmed while
  // Paystack was unreachable. releaseHeldFor decides what is actually
  // payable, so nothing unconfirmed can slip out here.
  const { rows } = await pool.query(
    `SELECT DISTINCT seller_id FROM settlements
      WHERE status = 'settled' AND payout_state IN ('escrow', 'held')
        AND net > 0`
  );
  let released = 0;
  for (const r of rows) {
    const { paid } = await releaseHeldFor(r.seller_id);
    released += paid;
  }
  return { farms: rows.length, released };
}

/**
 * Background sweep. Held earnings are the exception (a missing payout method),
 * so this runs infrequently — the moment that actually matters is covered by
 * the hook on adding a payout method.
 */
export function startPayoutSweeper(intervalMs = 15 * 60 * 1000) {
  const run = () =>
    sweepHeldPayouts()
      .then(reconcilePendingTransfers)
      // Refunds are disbursements too, and were left pending for ever with
      // nothing asking whether they had landed.
      .then(() => reconcilePendingRefunds())
      .catch((err) => console.error("[payouts] sweep failed:", err.message));
  setTimeout(run, 30_000).unref?.(); // once shortly after boot
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  console.log("[payouts] automatic payout sweeper started");
  return timer;
}
