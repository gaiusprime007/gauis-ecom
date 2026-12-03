import pool from "../../configs/db.js";

/**
 * A farm's earnings, straight from the settlement ledger.
 *
 * These are amounts actually split to the farm at payment time, not an
 * estimate derived from order status — an order that was paid but later
 * cancelled still shows here until the settlement is reversed.
 */
export async function sellerEarnings(sellerId) {
  const { rows } = await pool.query(
    `SELECT
       COALESCE(SUM(gross)      FILTER (WHERE status = 'settled'), 0)::numeric(12,2) AS gross,
       COALESCE(SUM(commission) FILTER (WHERE status = 'settled'), 0)::numeric(12,2) AS commission,
       COALESCE(SUM(delivery)   FILTER (WHERE status = 'settled'), 0)::numeric(12,2) AS delivery,
       COALESCE(SUM(net)        FILTER (WHERE status = 'settled'), 0)::numeric(12,2) AS net,
       COUNT(*) FILTER (WHERE status = 'settled')::int  AS order_count,
       -- Earnings that never reached the farm because it has no usable payout
       -- method; surfaced so it can be fixed instead of silently accruing.
       COALESCE(SUM(net) FILTER (WHERE status = 'settled'
         AND payout_state = 'held'), 0)::numeric(12,2) AS net_held,
       COALESCE(SUM(net) FILTER (WHERE status = 'settled'
         AND created_at >= date_trunc('month', CURRENT_DATE)), 0)::numeric(12,2) AS net_this_month
     FROM settlements
     WHERE seller_id = $1`,
    [sellerId]
  );
  return rows[0];
}

/** Per-order settlement history for a farm, newest first. */
export async function sellerSettlements(sellerId, { limit = 50 } = {}) {
  const { rows } = await pool.query(
    `SELECT s.id, s.order_id, s.gross, s.commission, s.delivery, s.net,
            s.status, s.payout_state, s.created_at,
            o.status AS order_status,
            p.reference AS payment_reference, p.method AS payment_method
     FROM settlements s
     JOIN orders o   ON o.id = s.order_id
     LEFT JOIN payments p ON p.id = s.payment_id
     WHERE s.seller_id = $1
     ORDER BY s.created_at DESC
     LIMIT $2`,
    [sellerId, limit]
  );
  return rows;
}

/**
 * Reverse a farm's settlement for an order — used when an order is cancelled
 * after payment. Marks the ledger row so earnings stop counting it.
 *
 * NOTE: this only corrects the *ledger*. Paystack has already settled the
 * farm's split at charge time, so recovering the money is a separate step
 * (refund the customer and claw back via the farm's next payout).
 */
export async function reverseSettlements(orderId) {
  const { rows } = await pool.query(
    `UPDATE settlements SET status = 'reversed'
     WHERE order_id = $1 AND status = 'settled'
     RETURNING id, seller_id, net`,
    [orderId]
  );
  return rows;
}

/**
 * Earnings for each period the dashboard card swipes through, with how each
 * compares to the period before it.
 *
 * The comparison is the point: "GH₵420 this week" means little on its own,
 * "GH₵420, up 18% on last week" is the number a farm can act on. Total has no
 * previous period, so it carries no change.
 */
export async function sellerEarningsByPeriod(sellerId) {
  const { rows } = await pool.query(
    `SELECT
       -- Current windows
       COALESCE(SUM(net) FILTER (WHERE created_at >= CURRENT_DATE), 0)::numeric(12,2) AS day_net,
       COALESCE(SUM(net) FILTER (WHERE created_at >= date_trunc('week',  CURRENT_DATE)), 0)::numeric(12,2) AS week_net,
       COALESCE(SUM(net) FILTER (WHERE created_at >= date_trunc('month', CURRENT_DATE)), 0)::numeric(12,2) AS month_net,
       COALESCE(SUM(net), 0)::numeric(12,2) AS total_net,

       COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)::int AS day_orders,
       COUNT(*) FILTER (WHERE created_at >= date_trunc('week',  CURRENT_DATE))::int AS week_orders,
       COUNT(*) FILTER (WHERE created_at >= date_trunc('month', CURRENT_DATE))::int AS month_orders,
       COUNT(*)::int AS total_orders,

       -- The period immediately before each, for the comparison
       COALESCE(SUM(net) FILTER (
         WHERE created_at >= CURRENT_DATE - INTERVAL '1 day'
           AND created_at <  CURRENT_DATE), 0)::numeric(12,2) AS prev_day_net,
       COALESCE(SUM(net) FILTER (
         WHERE created_at >= date_trunc('week', CURRENT_DATE) - INTERVAL '1 week'
           AND created_at <  date_trunc('week', CURRENT_DATE)), 0)::numeric(12,2) AS prev_week_net,
       COALESCE(SUM(net) FILTER (
         WHERE created_at >= date_trunc('month', CURRENT_DATE) - INTERVAL '1 month'
           AND created_at <  date_trunc('month', CURRENT_DATE)), 0)::numeric(12,2) AS prev_month_net
     FROM settlements
     WHERE seller_id = $1 AND status = 'settled'`,
    [sellerId]
  );

  const r = rows[0];
  const n = (v) => Number(v ?? 0);

  /**
   * Percentage change, or null when there is nothing to compare against.
   * Growth from zero isn't "infinite%" — it's just new, and the app says so.
   */
  const change = (current, previous) => {
    const c = n(current);
    const p = n(previous);
    if (p === 0) return null;
    return Math.round(((c - p) / p) * 1000) / 10;
  };

  return {
    total: {
      key: "total",
      label: "Total earnings",
      net: n(r.total_net),
      orders: n(r.total_orders),
      change: null, // nothing precedes "all time"
      previous: null,
    },
    month: {
      key: "month",
      label: "This month",
      net: n(r.month_net),
      orders: n(r.month_orders),
      change: change(r.month_net, r.prev_month_net),
      previous: n(r.prev_month_net),
    },
    week: {
      key: "week",
      label: "This week",
      net: n(r.week_net),
      orders: n(r.week_orders),
      change: change(r.week_net, r.prev_week_net),
      previous: n(r.prev_week_net),
    },
    day: {
      key: "day",
      label: "Today",
      net: n(r.day_net),
      orders: n(r.day_orders),
      change: change(r.day_net, r.prev_day_net),
      previous: n(r.prev_day_net),
    },
  };
}

/**
 * Settlement history for a farm, filtered to a period.
 *
 * [period] is one of day | week | month | all.
 */
export async function sellerTransactions(sellerId, { period = "all", limit = 100 } = {}) {
  const since = {
    day: "CURRENT_DATE",
    week: "date_trunc('week', CURRENT_DATE)",
    month: "date_trunc('month', CURRENT_DATE)",
  }[period];

  const { rows } = await pool.query(
    `SELECT s.id, s.order_id, s.gross, s.commission, s.delivery, s.net,
            s.status, s.payout_state, s.created_at,
            o.status AS order_status,
            p.reference AS payment_reference, p.method AS payment_method,
            (SELECT ARRAY_AGG(pr.name || ' x' || oi.quantity ORDER BY pr.name)
               FROM order_items oi
               JOIN products pr ON pr.id = oi.product_id
              WHERE oi.order_id = s.order_id) AS item_names
       FROM settlements s
       JOIN orders o ON o.id = s.order_id
       LEFT JOIN payments p ON p.id = s.payment_id
      WHERE s.seller_id = $1
        ${since ? `AND s.created_at >= ${since}` : ""}
      ORDER BY s.created_at DESC
      LIMIT $2`,
    [sellerId, limit]
  );

  return rows.map((r) => ({
    ...r,
    gross: Number(r.gross),
    commission: Number(r.commission),
    delivery: Number(r.delivery),
    net: Number(r.net),
    item_names: r.item_names ?? [],
  }));
}
