import pool from "../../configs/db.js";
import { checkout } from "./checkout.service.js";

/**
 * Turns a settled payment into its order(s).
 *
 * Called by the payments module the instant a charge succeeds, using the
 * checkout context stored on the payment row — so the order exists as a
 * consequence of the money moving, rather than depending on the app sending a
 * second request that may never arrive.
 *
 * Safe to call repeatedly: a payment that already has an order is a no-op.
 * Never throws — a charge must not be rolled back because order creation had
 * a problem; the sweep below retries, and the failure is logged loudly.
 */
export async function completePaidCheckout(reference) {
  const { rows } = await pool.query(
    `SELECT reference, user_id, address_id, fulfilment, method, order_id, status
       FROM payments WHERE reference = $1 LIMIT 1`,
    [reference]
  );
  const p = rows[0];
  if (!p) return null;
  if (p.status !== "success" || p.order_id) return null;

  if (!p.address_id) {
    // Charges made before the context was stored (and the legacy
    // /payments/initialize path) have nothing to build an order from.
    console.error(
      `[checkout] payment ${reference} succeeded with no address — cannot ` +
        `auto-create its order. Needs manual reconciliation.`
    );
    return null;
  }

  try {
    const result = await checkout(p.user_id, p.address_id, {
      paymentMethod: p.method === "wallet" ? "wallet" : p.method,
      reference: p.reference,
      fulfilment: p.fulfilment ?? "delivery",
    });
    console.log(
      `[checkout] auto-created ${result.orders.length} order(s) for ${reference}`
    );
    return result;
  } catch (err) {
    console.error(
      `[checkout] auto-create failed for ${reference}: ${err.message}`
    );

    // The charge succeeded and there is no order to show for it — exactly the
    // paid-but-orderless state this whole flow exists to prevent. Returning
    // null used to leave the money sitting in our account with nothing
    // delivered against it (13 such charges, GH₵623.65, are the proof). The
    // customer gets it back instead, and the reason is recorded.
    try {
      const { refundUnconsumedPayment } = await import(
        "../payments/refunds.service.js"
      );
      await refundUnconsumedPayment(reference, `Order could not be created: ${err.message}`);
    } catch (refundErr) {
      // Now it genuinely needs a human, so say so loudly rather than quietly.
      console.error(
        `[checkout] URGENT: ${reference} was charged, has no order, and could ` +
          `not be refunded automatically: ${refundErr.message}`
      );
    }
    return null;
  }
}

/**
 * Recovers any successful payment that still has no order — a charge that
 * settled while the server was restarting, or one taken before this existed.
 */
export async function sweepUnconsumedPayments() {
  const { rows } = await pool.query(
    `SELECT reference FROM payments
      WHERE status = 'success' AND order_id IS NULL AND address_id IS NOT NULL
      ORDER BY created_at ASC
      LIMIT 50`
  );
  let recovered = 0;
  for (const r of rows) {
    if (await completePaidCheckout(r.reference)) recovered += 1;
  }
  if (recovered) console.log(`[checkout] recovered ${recovered} paid order(s)`);
  return { checked: rows.length, recovered };
}

/** Periodic safety net for the above. */
export function startCheckoutSweeper(intervalMs = 5 * 60 * 1000) {
  const run = () =>
    sweepUnconsumedPayments().catch((err) =>
      console.error("[checkout] sweep failed:", err.message)
    );
  setTimeout(run, 20_000).unref?.();
  const t = setInterval(run, intervalMs);
  t.unref?.();
  console.log("[checkout] paid-order sweeper started");
  return t;
}
