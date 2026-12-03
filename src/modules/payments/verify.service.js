import pool from "../../configs/db.js";

/**
 * The gateway is the authority on what happened to a payment.
 *
 * Our `payments` row is written from whatever the charge call returned and
 * from callbacks, both of which can be missed — a dropped callback, a crash
 * mid-flight. So the order screen re-asks the gateway instead of reading our
 * copy back to the customer, and stores the answer.
 *
 * JuniPay's callbacks carry no signature at all, which makes asking the more
 * important of the two: a callback is only ever a nudge to come here.
 */

import {
  checkTransStatus,
  statusOf as junipayStatus,
} from "../../lib/junipay/client.js";

/** Don't ask again within this window — a screen refresh isn't a new event. */
const FRESH_SECONDS = Number(process.env.PAYMENT_VERIFY_TTL ?? 60);

/** Gateway status → the status we show. */
function chargeStatus(status) {
  switch (status) {
    case "success":
      return "success";
    case "failed":
      return "failed";
    default:
      return "pending";
  }
}

/**
 * Re-read one payment from Paystack and store what it says.
 *
 * Returns the payment row as it now stands. Never throws: a payment screen
 * that can't reach Paystack should show the last known state, not an error.
 */
export async function syncPaymentStatus(reference, { force = false } = {}) {
  if (!reference) return null;

  const { rows } = await pool.query(
    `SELECT id, reference, status, amount, refunded_amount, provider_checked_at,
            provider_trans_id, gateway
       FROM payments WHERE reference = $1 LIMIT 1`,
    [reference]
  );
  const payment = rows[0];
  if (!payment) return null;
  // Order payments are verified by their Paystack webhook or the customer.
  if (payment.gateway === 'paystack_order') return payment;

  const checkedAt = payment.provider_checked_at
    ? new Date(payment.provider_checked_at).getTime()
    : 0;
  if (!force && Date.now() - checkedAt < FRESH_SECONDS * 1000) return payment;

  try {
    // JuniPay answers on its own transaction id. Without one there is nothing
    // to ask about yet (the charge was accepted but hasn't reported back), so
    // the stored state stands.
    if (!payment.provider_trans_id) return payment;

    const body = await checkTransStatus(payment.provider_trans_id);
    const status = chargeStatus(junipayStatus(body));

    // Refunds are disbursements, not a state on the transaction, so the
    // refunded amount comes from our own refund records rather than from the
    // gateway — which is also why it can't contradict them.
    const refundRows = await pool.query(
      `SELECT COALESCE(SUM(amount), 0)::numeric(12,2) AS refunded
         FROM refunds
        WHERE payment_id = $1 AND status IN ('processed', 'pending')`,
      [payment.id]
    );
    const refunded = Math.max(
      Number(payment.refunded_amount ?? 0),
      Number(refundRows.rows[0]?.refunded ?? 0)
    );
    const paid = Number(payment.amount ?? 0);
    const finalStatus =
      refunded > 0 && paid > 0 && refunded >= paid ? "refunded" : status;

    const updated = await pool.query(
      `UPDATE payments
          SET status = $2,
              refunded_amount = GREATEST(refunded_amount, $3),
              refunded_at = CASE WHEN $3 > 0 AND refunded_at IS NULL
                                 THEN CURRENT_TIMESTAMP ELSE refunded_at END,
              provider_checked_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING *`,
      [payment.id, finalStatus, refunded]
    );
    return updated.rows[0];
  } catch (err) {
    console.error(`[payments] verify ${reference} failed: ${err.message}`);
    return payment;
  }
}
