import pool from "../../configs/db.js";
import { notifyOrderParties } from "../notifications/notifications.events.js";
import { reverseSettlements } from "../settlements/settlements.service.js";
import { refundOrder, refundBreakdown } from "../payments/refunds.service.js";
import { syncPaymentStatus } from "../payments/verify.service.js";
import { releaseForOrder } from "../payouts/payout.sweeper.js";

// Customer 

export async function listMyOrders(userId) {
  const { rows } = await pool.query(
    `
    SELECT
      o.id, o.status, o.subtotal, o.delivery_fee,
      o.service_fee, o.transaction_fee, o.total, o.created_at,
      a.label, a.street, a.city, a.region,
      (SELECT COALESCE(SUM(oi.quantity), 0) FROM order_items oi
        WHERE oi.order_id = o.id) AS item_count,
      -- What was actually ordered. The card leads with this: a product name
      -- identifies an order far faster than its reference does.
      (SELECT ARRAY_AGG(pr.name || ' x' || oi.quantity ORDER BY pr.name)
         FROM order_items oi
         JOIN products pr ON pr.id = oi.product_id
        WHERE oi.order_id = o.id) AS item_names,
      (SELECT COALESCE(u.farm_display_name, u.farm_name, u.full_name)
         FROM order_items oi
         JOIN products p ON p.id = oi.product_id
         JOIN users u ON u.id = p.seller_id
        WHERE oi.order_id = o.id LIMIT 1) AS farm_name
    FROM orders o
    LEFT JOIN addresses a ON a.id = o.address_id
    WHERE o.user_id = $1
    ORDER BY o.created_at DESC
    `,
    [userId]
  );
  return rows.map((r) => ({
    ...r,
    status_label: ORDER_STATUS_LABELS[r.status] ?? r.status,
  }));
}

export async function getMyOrderDetail(userId, orderId) {
  const orderRes = await pool.query(
    `
    SELECT
      o.id, o.status, o.subtotal, o.delivery_fee,
      o.service_fee, o.transaction_fee, o.total, o.created_at,
      o.payment_method,
      a.label, a.street, a.city, a.region,
      pm.reference   AS payment_reference,
      pm.method      AS payment_charge_method,
      pm.provider    AS payment_provider,
      pm.status      AS payment_status,
      pm.amount      AS payment_amount,
      pm.fee         AS platform_fee,
      pm.paystack_fee,
      pm.currency    AS payment_currency,
      pm.created_at  AS payment_created_at
    FROM orders o
    LEFT JOIN addresses a ON a.id = o.address_id
    LEFT JOIN LATERAL (
      -- One charge can cover several orders: a basket spanning two farms is
      -- paid once and becomes one order per farm, and only the first carries
      -- payments.order_id. The siblings matched nothing here, so their
      -- payment summary showed a method with no reference and status "—".
      -- The group is the real link between a charge and its orders.
      SELECT * FROM payments p
       WHERE p.order_id = o.id
          OR (o.group_id IS NOT NULL AND p.group_id = o.group_id AND p.gateway IS DISTINCT FROM 'paystack_order')
       ORDER BY (p.order_id = o.id) DESC, p.created_at DESC
       LIMIT 1
    ) pm ON true
    WHERE o.id = $1 AND o.user_id = $2
    LIMIT 1
    `,
    [orderId, userId]
  );

  if (!orderRes.rows.length) return null;
  const order = orderRes.rows[0];

  const itemsRes = await pool.query(
    `
    SELECT
      oi.id, oi.product_id, oi.quantity, oi.price,
      (oi.quantity * oi.price) AS line_total,
      p.name, p.image_url, p.unit,
      COALESCE(u.farm_display_name, u.farm_name, u.full_name) AS seller_name,
      u.region AS seller_region,
      sa.city AS seller_city,
      sa.street AS seller_street
    FROM order_items oi
    JOIN products p ON p.id = oi.product_id
    LEFT JOIN users u ON u.id = p.seller_id
    LEFT JOIN LATERAL (
      SELECT city, street FROM addresses WHERE user_id = u.id ORDER BY is_default DESC, created_at ASC LIMIT 1
    ) sa ON true
    WHERE oi.order_id = $1
    ORDER BY p.name ASC
    `,
    [orderId]
  );

  // What the CUSTOMER is entitled to see: who they bought from, where that
  // farm is, and the full money breakdown they were charged. The payment
  // summary is read straight off the order, which is the stored record of the
  // charge — never recomputed here.
  const farms = await farmsForOrder(orderId);

  // Paystack states what happened to the money; our row is a cache of that.
  // Re-asking here (throttled) is what makes a refund raised anywhere — by
  // us, by a webhook we missed, or from the Paystack dashboard — show up as
  // "Refunded" on this screen.
  const live = await syncPaymentStatus(order.payment_reference);
  const refund = await refundForOrder(orderId);

  return {
    order: {
      ...order,
      status_label: ORDER_STATUS_LABELS[order.status] ?? order.status,
    },
    items: itemsRes.rows,
    farms,
    payment_summary: {
      subtotal: Number(order.subtotal),
      delivery_fee: Number(order.delivery_fee),
      service_fee: Number(order.service_fee),
      transaction_fee: Number(order.transaction_fee),
      total: Number(order.total),
      currency: order.payment_currency ?? "GHS",
      // A refund here is partial by design — the fees are kept — so Paystack
      // still calls the transaction successful. For this order, though, the
      // money came back, and "Paid" would be a lie.
      status: refund?.status === "processed"
        ? "refunded"
        : (live?.status ?? order.payment_status),
      method: order.payment_charge_method ?? order.payment_method,
      reference: order.payment_reference,
      // What cancelling would return, so the customer is told before they
      // decide rather than after the money lands short.
      refund_preview: isCancellable(order.status) && order.payment_status === 'success'
        ? refundBreakdown(order)
        : null,
      refund,
      refunded_amount: Number(live?.refunded_amount ?? 0),
    },
    timeline: await getOrderTimeline(orderId),
  };
}

/** The refund record for an order, if one was ever started. */
async function refundForOrder(orderId) {
  const { rows } = await pool.query(
    `SELECT amount, withheld, status, created_at FROM refunds WHERE order_id = $1`,
    [orderId]
  );
  if (!rows[0]) return null;
  return {
    amount: Number(rows[0].amount),
    withheld: Number(rows[0].withheld),
    status: rows[0].status,
    created_at: rows[0].created_at,
  };
}

/** The farms in an order, with the contact/location a customer may see. */
async function farmsForOrder(orderId, sellerId = null) {
  const { rows } = await pool.query(
    `SELECT DISTINCT
       u.id, COALESCE(u.farm_display_name, u.farm_name, u.full_name) AS name,
       u.phone_number, u.region,
       sa.street, sa.city
     FROM order_items oi
     JOIN products p ON p.id = oi.product_id
     JOIN users u ON u.id = p.seller_id
     LEFT JOIN LATERAL (
       SELECT street, city FROM addresses
        WHERE user_id = u.id ORDER BY is_default DESC, created_at ASC LIMIT 1
     ) sa ON true
     WHERE oi.order_id = $1 AND ($2::uuid IS NULL OR u.id = $2)`,
    [orderId, sellerId]
  );
  return rows;
}

/**
 * A FARM's view of one of its orders.
 *
 * Deliberately different from the customer's: the farm sees the goods it has
 * to fulfil, who to call about the delivery, and where it is going. It does
 * NOT get the payment summary — the platform's service charge and Paystack's
 * cut are none of the farm's business, and its own earnings live in the
 * settlements ledger instead.
 *
 * Items are scoped to this farm's own products, so a basket spanning several
 * farms never leaks one farm's catalogue to another.
 */
export async function getFarmOrderDetail(sellerId, orderId) {
  const orderRes = await pool.query(
    `
    SELECT
      o.id, o.status, o.created_at,
      u.full_name AS customer_name, u.phone_number AS customer_phone,
      a.label AS address_label, a.street, a.city, a.region, a.postal_code
    FROM orders o
    JOIN users u ON u.id = o.user_id
    LEFT JOIN addresses a ON a.id = o.address_id
    WHERE o.id = $1
      AND EXISTS (
        SELECT 1 FROM order_items oi
        JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = o.id AND p.seller_id = $2
      )
    LIMIT 1
    `,
    [orderId, sellerId]
  );
  if (!orderRes.rows.length) return null;
  const order = orderRes.rows[0];

  const itemsRes = await pool.query(
    `
    SELECT
      oi.id, oi.product_id, oi.quantity, oi.price,
      (oi.quantity * oi.price) AS line_total,
      p.name, p.image_url, p.unit
    FROM order_items oi
    JOIN products p ON p.id = oi.product_id
    WHERE oi.order_id = $1 AND p.seller_id = $2
    ORDER BY p.name ASC
    `,
    [orderId, sellerId]
  );

  const itemsTotal = itemsRes.rows.reduce(
    (sum, r) => sum + Number(r.line_total),
    0
  );

  return {
    order: {
      ...order,
      status_label: ORDER_STATUS_LABELS[order.status] ?? order.status,
    },
    items: itemsRes.rows,
    // The farm's own goods total — NOT the customer's payment summary.
    items_total: Math.round(itemsTotal * 100) / 100,
    customer: {
      name: order.customer_name,
      phone_number: order.customer_phone,
    },
    delivery_address: {
      label: order.address_label,
      street: order.street,
      city: order.city,
      region: order.region,
      postal_code: order.postal_code,
    },
    timeline: await getOrderTimeline(orderId),
  };
}


export async function cancelMyOrder(userId, orderId) {
  const { rows } = await pool.query(
    `
    WITH cancelled AS (
    UPDATE orders SET status = 'cancelled'
    WHERE id = $1 AND user_id = $2
      -- Only while the farm hasn't accepted it yet. Once an order is
      -- confirmed the farm has committed stock and started work against it,
      -- so it can no longer be cancelled by anyone — see CANCELLABLE.
      --   AND status IN ('pending', 'confirmed')
      AND status = 'pending'
    RETURNING id, status
    ), restored AS (
      UPDATE product_inventory pi SET quantity = pi.quantity + items.quantity,
        updated_at = CURRENT_TIMESTAMP
      FROM (SELECT oi.product_id, SUM(oi.quantity) AS quantity
            FROM order_items oi JOIN cancelled c ON c.id = oi.order_id
            GROUP BY oi.product_id) items
      WHERE pi.product_id = items.product_id RETURNING pi.product_id
    ) SELECT * FROM cancelled
    `,
    [orderId, userId]
  );

  if (rows[0]) {
    await pool.query(
      `INSERT INTO order_status_events (id, order_id, status, actor_id, note)
       VALUES (gen_random_uuid(), $1, 'cancelled', $2, 'Cancelled by customer')`,
      [orderId, userId]
    );
    // Live nudge for the buyer and the selling farms.
    await notifyOrderParties(orderId, { kind: "order_status", status: "cancelled" });
  }

  // The money is still ours — escrow releases to the farm only on
  // confirmation, which is also when cancelling stops being possible. So this
  // is a refund, not a clawback.
  if (rows[0]) {
    await reverseSettlements(orderId);
    refundOrder(orderId, "Cancelled by customer").catch((err) =>
      console.error(`[refunds] order ${orderId}: ${err.message}`)
    );
  }

  return rows[0] || null;
}

//  Admin 

export async function adminListOrders({ status, seller_id } = {}) {
  const values = [];
  const filters = [];
  let i = 1;

  if (status) {
    filters.push(`o.status = $${i++}`);
    values.push(status);
  }
  // A farm only sees orders that contain at least one of its own products,
  // and the money columns below are its own share — not the order total.
  if (seller_id) {
    filters.push(`EXISTS (
      SELECT 1 FROM order_items oi
      JOIN products p ON p.id = oi.product_id
      WHERE oi.order_id = o.id AND p.seller_id = $${i}
    )`);
    values.push(seller_id);
    i++;
  }

  const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";

  // When scoped to a farm, report that farm's own line-item subtotal rather
  // than the whole order's total (which may include other farms' goods plus
  // delivery). Otherwise report the true order totals.
  const totals = seller_id
    ? `mine.subtotal AS subtotal, 0 AS delivery_fee, mine.subtotal AS total`
    : `o.subtotal, o.delivery_fee, o.total`;

  const mineJoin = seller_id
    ? `JOIN LATERAL (
         SELECT COALESCE(SUM(oi.quantity * oi.price), 0)::numeric(12,2) AS subtotal
         FROM order_items oi
         JOIN products p ON p.id = oi.product_id
         WHERE oi.order_id = o.id AND p.seller_id = $${i - 1}
       ) mine ON TRUE`
    : "";

  const { rows } = await pool.query(
    `
    SELECT
      o.id, o.status, ${totals}, o.created_at,
      u.phone_number, u.full_name AS customer_name,
      a.street, a.city, a.region,
      (SELECT COALESCE(SUM(oi.quantity), 0) FROM order_items oi
        WHERE oi.order_id = o.id) AS item_count,
      (SELECT ARRAY_AGG(pr.name || ' x' || oi.quantity ORDER BY pr.name)
         FROM order_items oi
         JOIN products pr ON pr.id = oi.product_id
        WHERE oi.order_id = o.id) AS item_names
    FROM orders o
    JOIN users u ON u.id = o.user_id
    LEFT JOIN addresses a ON a.id = o.address_id
    ${mineJoin}
    ${where}
    ORDER BY o.created_at DESC
    `,
    values
  );

  return rows.map((r) => ({
    ...r,
    status_label: ORDER_STATUS_LABELS[r.status] ?? r.status,
  }));
}

/** True when this order contains at least one product owned by [sellerId]. */
export async function orderHasSeller(orderId, sellerId) {
  const { rows } = await pool.query(
    `SELECT 1 FROM order_items oi
     JOIN products p ON p.id = oi.product_id
     WHERE oi.order_id = $1 AND p.seller_id = $2
     LIMIT 1`,
    [orderId, sellerId]
  );
  return rows.length > 0;
}

export async function adminGetOrderDetail(orderId) {
  const orderRes = await pool.query(
    `
    SELECT
      o.id, o.status, o.subtotal, o.delivery_fee, o.total, o.created_at,
      u.id AS user_id, u.phone_number,
      a.street, a.city, a.region
    FROM orders o
    JOIN users u ON u.id = o.user_id
    LEFT JOIN addresses a ON a.id = o.address_id
    WHERE o.id = $1
    LIMIT 1
    `,
    [orderId]
  );

  if (!orderRes.rows.length) return null;
  const order = orderRes.rows[0];

  const itemsRes = await pool.query(
    `
    SELECT
      oi.id, oi.product_id, oi.quantity, oi.price,
      (oi.quantity * oi.price) AS line_total,
      p.name, p.image_url, p.unit
    FROM order_items oi
    JOIN products p ON p.id = oi.product_id
    WHERE oi.order_id = $1
    ORDER BY p.name ASC
    `,
    [orderId]
  );

  return { order, items: itemsRes.rows };
}


/**
 * The delivery lifecycle, in order. An order moves forward one step at a time.
 */
export const ORDER_FLOW = [
  "pending",    // placed & paid, waiting for the farm to accept
  "confirmed",  // farm accepted
  "processing",
  "packaged",
  "picked_up",  // picked up for delivery
  "en_route",   // en route to destination
  "arrived",
  "delivered",
];

/**
 * The only statuses an order can be cancelled from.
 *
 * Cancellation used to be allowed from anywhere before delivery. It isn't:
 * the moment a farm confirms an order it has committed stock and begun
 * putting it together, and a later cancellation leaves produce picked and
 * packed for nobody. So the window closes at confirmation — after that the
 * remedy is a refund, not a cancellation.
 */
export const CANCELLABLE = ["pending"];

export function isCancellable(status) {
  return CANCELLABLE.includes(status);
}

/** Labels the apps display, kept next to the vocabulary that defines them. */
export const ORDER_STATUS_LABELS = {
  pending: "Awaiting confirmation",
  confirmed: "Confirmed",
  processing: "Processing",
  packaged: "Packaged",
  picked_up: "Picked up for delivery",
  en_route: "En route to destination",
  arrived: "Arrived",
  delivered: "Delivered",
  cancelled: "Cancelled",
};

function canTransition(current, next) {
  if (current === next) return true;
  if (current === "delivered" || current === "cancelled") return false;
  // Was: cancellable from any non-terminal status.
  //   if (next === "cancelled") return true;
  if (next === "cancelled") return isCancellable(current);

  // Strictly one step forward along ORDER_FLOW — a delivery can't skip from
  // "confirmed" to "arrived".
  const at = ORDER_FLOW.indexOf(current);
  return at !== -1 && ORDER_FLOW[at + 1] === next;
}

export async function adminUpdateOrderStatus(orderId, nextStatus, actorId = null) {

  const currentRes = await pool.query(
    `SELECT id, status FROM orders WHERE id = $1 LIMIT 1`,
    [orderId]
  );
  if (!currentRes.rows.length) return null;

  const current = currentRes.rows[0].status;

  if (!canTransition(current, nextStatus)) {
    // A refused cancellation is the common case now, and "Invalid status
    // transition: confirmed -> cancelled" tells a farmer nothing.
    const e = new Error(
      nextStatus === "cancelled" && !isCancellable(current)
        ? `This order is already ${(ORDER_STATUS_LABELS[current] ?? current).toLowerCase()} and can no longer be cancelled.`
        : `Invalid status transition: ${current} -> ${nextStatus}`
    );
    e.status = 409;
    throw e;
  }

  if (current === "confirmed" && nextStatus === "processing") {
    const paid = await pool.query(`SELECT 1 FROM payments WHERE (order_id = $1 OR (gateway IS DISTINCT FROM 'paystack_order' AND group_id = (SELECT group_id FROM orders WHERE id = $1))) AND status = 'success' LIMIT 1`, [orderId]);
    if (!paid.rows.length) { const e = new Error("Wait for the customer to pay before processing this order."); e.status = 409; throw e; }
  }

  const { rows } = await pool.query(
    `WITH changed AS (
       UPDATE orders SET status = $2 WHERE id = $1 AND status = $3 RETURNING id, status
     ), restored AS (
       UPDATE product_inventory pi SET quantity = pi.quantity + items.quantity,
         updated_at = CURRENT_TIMESTAMP
       FROM (SELECT oi.product_id, SUM(oi.quantity) AS quantity
             FROM order_items oi JOIN changed c ON c.id = oi.order_id
             WHERE c.status = 'cancelled' GROUP BY oi.product_id) items
       WHERE pi.product_id = items.product_id RETURNING pi.product_id
     ) SELECT * FROM changed`,
    [orderId, nextStatus, current]
  );
  if (!rows.length) { const e = new Error('Order status changed. Refresh and try again.'); e.status = 409; throw e; }

  // Timeline entry, so both apps can show how the delivery progressed rather
  // than only where it currently is.
  await pool.query(
    `INSERT INTO order_status_events (id, order_id, status, actor_id)
     VALUES (gen_random_uuid(), $1, $2, $3)`,
    [orderId, nextStatus, actorId]
  );

  await notifyOrderParties(orderId, { kind: "order_status", status: nextStatus });

  if (nextStatus === "cancelled") {
    await reverseSettlements(orderId);
    // Money never left the platform account, so a cancellation is a plain
    // refund rather than a clawback. Fire-and-forget: a Paystack outage must
    // not stop the order being cancelled — refundOrder is idempotent and the
    // record it writes is what a retry works from.
    refundOrder(orderId, "Order cancelled").catch((err) =>
      console.error(`[refunds] order ${orderId}: ${err.message}`)
    );
  }

  // Confirmation is when the farm commits to supplying the order — and when
  // it stops being cancellable. That makes it the safe moment to release the
  // farm's share out of escrow.
  if (nextStatus === "confirmed") {
    releaseForOrder(orderId).catch((err) =>
      console.error(`[payouts] release for order ${orderId}: ${err.message}`)
    );
  }

  return rows[0];
}

/** The ordered status timeline for an order. */
export async function getOrderTimeline(orderId) {
  const { rows } = await pool.query(
    `SELECT status, note, created_at
       FROM order_status_events
      WHERE order_id = $1
      ORDER BY created_at ASC`,
    [orderId]
  );
  return rows.map((r) => ({ ...r, label: ORDER_STATUS_LABELS[r.status] ?? r.status }));
}
