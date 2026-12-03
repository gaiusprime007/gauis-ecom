import pool from "../../configs/db.js";

/**
 * Refunds for cancelled orders.
 *
 * Under escrow the platform still holds the customer's money when a
 * cancellation happens — cancelling is only possible before the farm confirms,
 * and confirmation is what releases funds to the farm. So a refund is simply
 * money going back out of our own account, never a clawback from a farm.
 *
 * What goes back is the order minus what the payment already cost to take:
 *   the gateway's processing fee — kept whether or not the order stands
 *   our transaction charge      — the cost of running the payment
 * The goods and the delivery charge are refunded in full.
 *
 * JuniPay has **no refund endpoint**. A refund is therefore a disbursement
 * back to the number the customer paid from — the same `/transfer` call that
 * pays farms — which is only possible because the money never left the
 * platform account (escrow). It also means a refund needs a destination: the
 * mobile-money number on the payment.
 */

import {
  transfer as junipayTransfer,
  checkTransStatus,
  statusOf as junipayStatus,
  transIdOf as junipayTransId,
} from "../../lib/junipay/client.js";

const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** Our stored momo network → the name JuniPay's disbursement API accepts. */
function junipayNetwork(network) {
  const n = String(network ?? "").toLowerCase();
  if (n.startsWith("vod") || n.startsWith("tel")) return "vodafone";
  if (n.startsWith("atl") || n.includes("airtel") || n.includes("tigo")) {
    return "airteltigo";
  }
  return "mtn";
}

/** Where JuniPay posts refund callbacks. */
function refundCallbackUrl() {
  const base = (
    process.env.PUBLIC_API_URL ??
    process.env.JUNIPAY_CALLBACK_BASE ??
    ""
  ).replace(/\/+$/, "");
  return `${base}/payments/junipay/callback`;
}

/**
 * The number a refund goes back to.
 *
 * Prefers the number the charge itself was taken from — recorded by the
 * gateway on the payment — and falls back to the account's own phone number.
 */
function refundDestination(order) {
  const fromCharge =
    order.gateway_response?.info?.phoneNumber ??
    order.gateway_response?.phoneNumber ??
    order.gateway_response?.info?.senderPhone ??
    null;
  return (fromCharge || order.customer_phone || "").trim() || null;
}

/**
 * What a cancelled [order] is worth back to the customer.
 *
 * Exported so the app can show the figure *before* anyone cancels — a refund
 * that silently arrives smaller than the amount paid is how you lose trust.
 */
export function refundBreakdown(order) {
  const total = Number(order.total ?? 0);
  // Paystack's cut, which they keep on a refunded transaction.
  const gatewayFee = Number(order.transaction_fee ?? 0);
  // Ours, for taking and moving the payment.
  const platformFee = Number(order.service_fee ?? 0);
  const withheld = round2(gatewayFee + platformFee);

  return {
    order_total: round2(total),
    gateway_fee: round2(gatewayFee),
    platform_fee: round2(platformFee),
    withheld,
    // Never negative: a tiny order whose fees exceed it refunds nothing
    // rather than charging the customer again.
    amount: Math.max(0, round2(total - withheld)),
  };
}

/**
 * Refund the customer for a cancelled order.
 *
 * Idempotent: the `refunds` table has one row per order, so a retry (or a
 * second cancellation event) updates that row instead of paying twice.
 */
export async function refundOrder(orderId, reason = "Order cancelled") {
  const { rows } = await pool.query(
    `SELECT o.id, o.user_id, o.total, o.service_fee, o.transaction_fee,
            o.group_id,
            p.id AS payment_id, p.reference, p.status AS payment_status,
            p.refunded_amount, p.gateway, p.method AS payment_method,
            p.provider AS momo_network, p.gateway_response,
            u.phone_number AS customer_phone, u.full_name AS customer_name
       FROM orders o
       LEFT JOIN LATERAL (
         SELECT * FROM payments p
          WHERE p.order_id = o.id
             OR (o.group_id IS NOT NULL AND p.group_id = o.group_id)
          ORDER BY (p.order_id = o.id) DESC, p.created_at DESC
          LIMIT 1
       ) p ON true
       LEFT JOIN users u ON u.id = o.user_id
      WHERE o.id = $1`,
    [orderId]
  );
  const order = rows[0];
  if (!order) return { refunded: false, reason: "order not found" };

  // Nothing was ever taken — an unpaid or already-refunded order has nothing
  // to give back.
  if (!order.payment_id || order.payment_status !== "success") {
    return { refunded: false, reason: "no successful payment" };
  }

  const already = await pool.query(
    `SELECT id, status FROM refunds WHERE order_id = $1`,
    [orderId]
  );
  if (already.rows[0]?.status === "processed") {
    return { refunded: true, reason: "already refunded" };
  }

  const breakdown = refundBreakdown(order);

  const saved = await pool.query(
    `INSERT INTO refunds
       (order_id, payment_id, user_id, order_total, withheld, amount, reason,
        status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
     -- The unique index on order_id is PARTIAL (order_id IS NOT NULL, because
     -- a refund for an orderless charge has none). Postgres will not infer a
     -- partial index unless the predicate is repeated here, and without it
     -- this INSERT failed — cancelling an order reversed the settlement and
     -- refunded nobody.
     ON CONFLICT (order_id) WHERE order_id IS NOT NULL DO UPDATE
       SET amount = EXCLUDED.amount,
           withheld = EXCLUDED.withheld,
           reason = EXCLUDED.reason,
           status = 'pending',
           error = NULL
     RETURNING id`,
    [
      orderId,
      order.payment_id,
      order.user_id,
      breakdown.order_total,
      breakdown.withheld,
      breakdown.amount,
      reason,
    ]
  );
  const refundId = saved.rows[0].id;

  if (breakdown.amount <= 0) {
    await pool.query(
      `UPDATE refunds SET status = 'processed' WHERE id = $1`,
      [refundId]
    );
    return { refunded: true, amount: 0, reason: "fees exceeded the order" };
  }

  // Where the money goes back to. The number that paid is the number that is
  // refunded — a refund to anywhere else is not a refund.
  const phone = refundDestination(order);
  if (!phone) {
    await pool.query(
      `UPDATE refunds SET status = 'failed',
              error = 'No mobile money number to refund to'
        WHERE id = $1`,
      [refundId]
    );
    const e = new Error(
      "We couldn't find a mobile money number to refund to. Support will " +
        "arrange this manually."
    );
    e.status = 422;
    throw e;
  }

  try {
    // JuniPay has no refund endpoint: money goes back as a disbursement, in
    // cedis, to the number that paid.
    const data = await junipayTransfer({
      channel: "mobile_money",
      amount: breakdown.amount,
      sender: process.env.PLATFORM_NAME || "Grocery Store",
      receiver: order.customer_name || "Customer",
      narration: reason,
      foreignID: `RF-${refundId}`,
      callbackUrl: refundCallbackUrl(),
      phoneNumber: phone,
      // Lowercase, and mapped to what JuniPay accepts: our payment rows
      // store the network as mtn | vod | atl.
      provider: junipayNetwork(order.momo_network),
    });

    const state = junipayStatus(data);
    const transId = junipayTransId(data);

    await pool.query(
      `UPDATE refunds
          SET status = $2, provider_ref = $3, gateway = 'junipay',
              channel = 'mobile_money', destination = $4
        WHERE id = $1`,
      // 'pending' at JuniPay is money in flight, not money returned — it stays
      // pending here until a status check says otherwise.
      [refundId, state === "success" ? "processed" : "pending", transId, phone]
    );

    await pool.query(
      `UPDATE payments
          SET refunded_amount = refunded_amount + $2,
              refunded_at = CURRENT_TIMESTAMP,
              refund_reference = COALESCE(refund_reference, $3),
              -- Only call the payment refunded once nothing is left of it;
              -- a sibling order in the same basket may still stand.
              status = CASE WHEN refunded_amount + $2 >= amount
                            THEN 'refunded' ELSE status END
        WHERE id = $1`,
      [order.payment_id, breakdown.amount, transId]
    );

    // The farm's escrowed share is gone with it.
    await pool.query(
      `UPDATE settlements SET payout_state = 'refunded'
        WHERE order_id = $1 AND payout_state IN ('escrow', 'held')`,
      [orderId]
    );

    return { refunded: true, amount: breakdown.amount };
  } catch (err) {
    await pool.query(
      `UPDATE refunds SET status = 'failed', error = $2 WHERE id = $1`,
      [refundId, err.message]
    );
    // Recorded, not swallowed: the row is what a retry works from.
    throw err;
  }
}

/**
 * Refund a successful charge that never became an order.
 *
 * The order-scoped refundOrder() can't help here: there is no order to read a
 * total or fees from. This works off the payment itself and returns the full
 * amount — the customer got nothing, so they are owed everything, fees
 * included. We absorb the gateway's cut; it is our failure, not theirs.
 */
export async function refundUnconsumedPayment(reference, reason) {
  const { rows } = await pool.query(
    `SELECT p.id, p.user_id, p.amount, p.status, p.refunded_amount,
            p.provider AS momo_network, p.gateway_response,
            u.phone_number AS customer_phone, u.full_name AS customer_name
       FROM payments p
       LEFT JOIN users u ON u.id = p.user_id
      WHERE p.reference = $1
      LIMIT 1`,
    [reference]
  );
  const payment = rows[0];
  if (!payment) return { refunded: false, reason: "payment not found" };
  if (payment.status !== "success") {
    return { refunded: false, reason: "payment was not successful" };
  }
  if (Number(payment.refunded_amount ?? 0) > 0) {
    return { refunded: true, reason: "already refunded" };
  }

  const amount = round2(payment.amount);
  const saved = await pool.query(
    `INSERT INTO refunds
       (payment_id, user_id, order_total, withheld, amount, reason, status,
        gateway, channel)
     VALUES ($1, $2, $3, 0, $3, $4, 'pending', 'junipay', 'mobile_money')
     RETURNING id`,
    [payment.id, payment.user_id, amount, reason]
  );
  const refundId = saved.rows[0].id;

  const phone = refundDestination(payment);
  if (!phone) {
    await pool.query(
      `UPDATE refunds SET status = 'failed',
              error = 'No mobile money number to refund to'
        WHERE id = $1`,
      [refundId]
    );
    throw new Error("no mobile money number to refund to");
  }

  const data = await junipayTransfer({
    channel: "mobile_money",
    amount,
    sender: process.env.PLATFORM_NAME || "Grocery Store",
    receiver: payment.customer_name || "Customer",
    narration: reason,
    foreignID: `RF-${refundId}`,
    callbackUrl: refundCallbackUrl(),
    phoneNumber: phone,
    provider: junipayNetwork(payment.momo_network),
  });

  const state = junipayStatus(data);
  await pool.query(
    `UPDATE refunds SET status = $2, provider_ref = $3, destination = $4
      WHERE id = $1`,
    [refundId, state === "success" ? "processed" : "pending", junipayTransId(data), phone]
  );
  await pool.query(
    `UPDATE payments
        SET refunded_amount = $2, refunded_at = CURRENT_TIMESTAMP,
            refund_reference = COALESCE(refund_reference, $3),
            status = 'refunded'
      WHERE id = $1`,
    [payment.id, amount, junipayTransId(data)]
  );

  console.log(`[refunds] refunded unconsumed charge ${reference}: GH₵${amount}`);
  return { refunded: true, amount };
}

/**
 * Move refunds from "sent" to "arrived".
 *
 * A refund is a disbursement, and JuniPay queues those: `/transfer` answers
 * 'pending' and the money lands later. Nothing was asking afterwards, so a
 * refund stayed pending for ever and the customer's order screen never said
 * Refunded even once they had the money. Runs on the same sweep as payouts.
 */
export async function reconcilePendingRefunds() {
  const { rows } = await pool.query(
    `SELECT id, provider_ref FROM refunds
      WHERE status = 'pending' AND provider_ref IS NOT NULL
      LIMIT 50`
  );

  let settled = 0;
  for (const r of rows) {
    try {
      const body = await checkTransStatus(r.provider_ref);
      const state = junipayStatus(body);
      if (state === "pending") continue;

      await pool.query(
        `UPDATE refunds SET status = $2, error = $3 WHERE id = $1`,
        [
          r.id,
          state === "success" ? "processed" : "failed",
          state === "success" ? null : "Gateway reported the refund failed",
        ]
      );
      settled += 1;
    } catch (err) {
      console.error(`[refunds] reconcile ${r.id}: ${err.message}`);
    }
  }
  return { checked: rows.length, settled };
}
