import pool from "../../configs/db.js";
import { ORDER_STATUS_LABELS } from "../orders/orders.service.js";

/**
 * Notifications are **derived**, not stored.
 *
 * Every notification we want to show already exists as a record: an
 * `order_status_events` row for a delivery step, a `payments` row for a
 * charge. Materialising copies of those into a `notifications` table would
 * mean a second write at every emission site — and a notification that
 * silently disagrees with the order it describes the moment one is missed.
 *
 * So the feed is a query over those two tables, and the only thing persisted
 * is how far the user has read (`users.notifications_read_at`).
 *
 * Audience:
 *   customer — status changes on their own orders + their own payments
 *   farm     — status changes on orders containing their products
 */

const PAYMENT_COPY = {
  success: {
    title: "Payment successful",
    body: (amt) => `Your payment of GH₵ ${amt} went through.`,
  },
  failed: {
    title: "Payment failed",
    body: (amt) => `Your payment of GH₵ ${amt} did not go through.`,
  },
  pending: {
    title: "Payment pending",
    body: (amt) => `We're waiting for your payment of GH₵ ${amt} to confirm.`,
  },
  refunded: {
    title: "Payment refunded",
    body: (amt) => `GH₵ ${amt} has been refunded.`,
  },
};

function orderCopy(status, code, forFarm) {
  const label = ORDER_STATUS_LABELS[status] ?? status;
  if (forFarm) {
    if (status === "pending") {
      return { title: "New order", body: `Order ${code} is waiting for you to accept.` };
    }
    if (status === "cancelled") {
      return { title: "Order cancelled", body: `Order ${code} was cancelled.` };
    }
    return { title: label, body: `Order ${code} is now ${label.toLowerCase()}.` };
  }
  if (status === "cancelled") {
    return { title: "Order cancelled", body: `Order ${code} was cancelled.` };
  }
  if (status === "delivered") {
    return { title: "Delivered", body: `Order ${code} has been delivered. Enjoy!` };
  }
  return { title: label, body: `Order ${code} is now ${label.toLowerCase()}.` };
}

/** Short human code for an order id, matching what the apps render. */
function orderCode(id) {
  const clean = (id ?? "").replaceAll("-", "");
  return clean ? `ORD-${clean.slice(0, 6).toUpperCase()}` : "your order";
}

/**
 * The merged feed for [userId], newest first.
 *
 * Returns `{ notifications, unread_count }`. `read` is computed against the
 * user's watermark rather than stored per row.
 */
export async function listForUser(
  userId,
  { role = "customer", limit = 50, includeRead = false } = {}
) {
  const isFarm = role === "farm";

  const watermarkRes = await pool.query(
    `SELECT notifications_read_at FROM users WHERE id = $1`,
    [userId]
  );
  const readAt = watermarkRes.rows[0]?.notifications_read_at ?? null;

  // Individually dismissed items.
  const readRows = await pool.query(
    `SELECT notification_id FROM notification_reads WHERE user_id = $1`,
    [userId]
  );
  const readIds = new Set(readRows.rows.map((r) => r.notification_id));

  // Order status changes. A farm sees events on orders that contain its
  // products; a customer sees events on orders they placed.
  const orderEvents = await pool.query(
    isFarm
      ? `SELECT DISTINCT e.id, e.order_id, e.status, e.note, e.created_at
           FROM order_status_events e
           JOIN orders o        ON o.id = e.order_id
           JOIN order_items oi  ON oi.order_id = o.id
           JOIN products p      ON p.id = oi.product_id
          WHERE p.seller_id = $1
          ORDER BY e.created_at DESC
          LIMIT $2`
      : `SELECT e.id, e.order_id, e.status, e.note, e.created_at
           FROM order_status_events e
           JOIN orders o ON o.id = e.order_id
          WHERE o.user_id = $1
          ORDER BY e.created_at DESC
          LIMIT $2`,
    [userId, limit]
  );

  // Payments are the customer's own charges. A farm's money movement is a
  // settlement, which is a different feed (and a different screen).
  const payments = isFarm
    ? { rows: [] }
    : await pool.query(
        `SELECT id, reference, order_id, amount, status, method, created_at
           FROM payments
          WHERE user_id = $1
          ORDER BY created_at DESC
          LIMIT $2`,
        [userId, limit]
      );

  const items = [];

  for (const e of orderEvents.rows) {
    const code = orderCode(e.order_id);
    const { title, body } = orderCopy(e.status, code, isFarm);
    items.push({
      id: `order_status:${e.id}`,
      kind: "order_status",
      title,
      // The generated body names the order; a note ("Cancelled by customer")
      // is extra colour, so it rides alongside rather than replacing it.
      //   body: e.note || body,
      body,
      note: e.note ?? null,
      order_id: e.order_id,
      order_code: code,
      status: e.status,
      created_at: e.created_at,
    });
  }

  for (const p of payments.rows) {
    const copy = PAYMENT_COPY[p.status];
    if (!copy) continue; // unknown/interim gateway states aren't worth surfacing
    const amount = Number(p.amount).toFixed(2);
    items.push({
      id: `payment:${p.id}`,
      kind: "payment",
      title: copy.title,
      body: copy.body(amount),
      order_id: p.order_id,
      order_code: p.order_id ? orderCode(p.order_id) : null,
      status: p.status,
      reference: p.reference,
      amount: Number(p.amount),
      method: p.method,
      created_at: p.created_at,
    });
  }

  for (const n of items) {
    n.read =
      readIds.has(n.id) ||
      (readAt ? new Date(n.created_at) <= new Date(readAt) : false);
  }

  items.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

  // The panel is an inbox, not a log: a notification that has been read is
  // done with and drops out. `includeRead` is there for a history view.
  const visible = includeRead ? items : items.filter((n) => !n.read);

  return {
    notifications: visible.slice(0, limit),
    unread_count: items.filter((n) => !n.read).length,
  };
}

/** Badge count only — same derivation, without building the payloads. */
export async function unreadCount(userId, role = "customer") {
  const { unread_count } = await listForUser(userId, { role });
  return unread_count;
}

/**
 * Mark one notification read, so it leaves the panel.
 *
 * [role] matters: the feed a farm sees is a different query from a customer's,
 * so recomputing the count without it reported a farm's unread as 0.
 */
export async function markRead(userId, notificationId, role = "customer") {
  await pool.query(
    `INSERT INTO notification_reads (user_id, notification_id)
     VALUES ($1, $2)
     ON CONFLICT (user_id, notification_id) DO NOTHING`,
    [userId, notificationId]
  );
  return { unread_count: await unreadCount(userId, role) };
}

/** Move the read watermark to now. */
export async function markAllRead(userId) {
  await pool.query(
    `UPDATE users SET notifications_read_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [userId]
  );
  return { unread_count: 0 };
}
