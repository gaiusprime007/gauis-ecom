import pool from "../../configs/db.js";
import { sendMail, paymentEmail } from "../../lib/mailer.js";
import { notifyOrderParties } from "../notifications/notifications.events.js";
import { randomUUID } from "crypto";
import { fulfilmentPlan } from "./delivery.js";
import { estimateFees } from "../payments/payments.service.js";

// Moved to ./delivery.js so the payments module can quote and charge the
// *same* delivery fee this module later writes onto the order:
// function computeDeliveryFee({ city, region }) {
//   return 10.00;
// }

/**
 * Place an order for the user's active cart.
 *
 * New orders are unpaid until their farm accepts. The optional reference is
 * used only by the internal recovery job for pre-existing paid checkouts.
 */
export async function checkout(
  userId,
  addressId,
  { paymentMethod = "card", reference, fulfilment = "delivery" } = {}
) {
  if (!reference) return checkoutTx(userId, addressId, paymentMethod, null, fulfilment);

  const { rows } = await pool.query(
    `SELECT id, status, order_id, amount, group_id FROM payments
     WHERE reference = $1 AND user_id = $2 LIMIT 1`,
    [reference, userId]
  );
  const payment = rows[0];

  if (!payment) {
    const e = new Error("We couldn't find that payment.");
    e.status = 404;
    throw e;
  }
  if (payment.status !== "success") {
    const e = new Error("That payment hasn't completed yet.");
    e.status = 402;
    throw e;
  }
  if (payment.order_id) {
    // The order already exists — either the server created it the moment the
    // charge settled, or this is a retry of the same request. Return it
    // rather than failing: the app asking twice is normal (a dropped
    // response, a re-tap), and erroring would strand a paid customer.
    const existing = await pool.query(
      `SELECT * FROM orders
        WHERE group_id = COALESCE($1, (SELECT group_id FROM orders WHERE id = $2))
           OR id = $2
        ORDER BY created_at ASC`,
      [payment.group_id, payment.order_id]
    );
    const orders = existing.rows;
    return { order: orders[0] ?? null, orders, alreadyPlaced: true };
  }

  return checkoutTx(userId, addressId, paymentMethod, payment, fulfilment);
}

async function checkoutTx(userId, addressId, paymentMethod, payment, fulfilment = "delivery") {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    
    const addrRes = await client.query(
      `SELECT id, city, region
       FROM addresses
       WHERE id = $1 AND user_id = $2
       LIMIT 1`,
      [addressId, userId]
    );
    if (!addrRes.rows.length) {
      const e = new Error("Address not found");
      e.status = 404;
      throw e;
    }
    const address = addrRes.rows[0];

    
    const cartRes = await client.query(
      `SELECT id
       FROM carts
       WHERE user_id = $1 AND status = 'active'
       ORDER BY updated_at DESC
       LIMIT 1
       FOR UPDATE`,
      [userId]
    );
    if (!cartRes.rows.length) {
      const e = new Error("No active cart found");
      e.status = 409;
      throw e;
    }
    const cartId = cartRes.rows[0].id;

    
    const alreadyOrdered = await client.query(
      `SELECT id FROM orders WHERE cart_id = $1 LIMIT 1`,
      [cartId]
    );
    if (alreadyOrdered.rows.length) {
      const e = new Error("This cart has already been checked out");
      e.status = 409;
      throw e;
    }

    
    const itemsRes = await client.query(
      `
      SELECT
        ci.product_id,
        ci.quantity,
        ci.price,
        p.is_active,
        p.name,
        p.seller_id
      FROM cart_items ci
      JOIN products p ON p.id = ci.product_id
      WHERE ci.cart_id = $1
      `,
      [cartId]
    );

    if (!itemsRes.rows.length) {
      const e = new Error("Cart is empty");
      e.status = 409;
      throw e;
    }

    if (itemsRes.rows.some((item) => !item.seller_id)) {
      const e = new Error("Every item must belong to a farm before ordering.");
      e.status = 409;
      throw e;
    }

    // Ensure all products are active
    for (const it of itemsRes.rows) {
      if (!it.is_active) {
        const e = new Error(`Product not available: ${it.name}`);
        e.status = 409;
        throw e;
      }
    }

    
    const productIds = [...new Set(itemsRes.rows.map(r => r.product_id))].sort();

    const invRes = await client.query(
      `
      SELECT product_id, quantity
      FROM product_inventory
      WHERE product_id = ANY($1::uuid[])
      FOR UPDATE
      `,
      [productIds]
    );

    const invMap = new Map(invRes.rows.map(r => [r.product_id, Number(r.quantity)]));

  
    for (const pid of productIds) {
      if (!invMap.has(pid)) {
        const e = new Error("Inventory not set for one or more products");
        e.status = 409;
        throw e;
      }
    }

    for (const it of itemsRes.rows) {
      const available = invMap.get(it.product_id);
      if (Number(it.quantity) > available) {
        const e = new Error(`Insufficient stock for ${it.name}. Available: ${available}`);
        e.status = 409;
        throw e;
      }
    }

    
    const subtotal = itemsRes.rows.reduce(
      (sum, it) => sum + Number(it.quantity) * Number(it.price),
      0
    );

    // Pickup collects from the farm: nothing is delivered, so no delivery is
    // charged and delivery zones don't apply. Only a *delivery* order can be
    // refused for being outside a farm's areas.
    // One plan for the whole basket, resolved per farm — same call the quote
    // made, so what is charged and what is written match.
    const plan = await fulfilmentPlan(cartId, address, fulfilment, client);

    // Was: any farm that didn't deliver here killed the whole checkout. It
    // now becomes a pickup order for that farm alone, so nothing is refused.
    const delivery = {
      total: plan.deliveryTotal,
      fees: plan.feesBySeller,
      unavailable: [],
    };
    const fulfilmentBySeller = new Map(
      plan.plan.map((p) => [p.sellerId, p.fulfilment])
    );

    if (delivery.unavailable.length) {
      const names = delivery.unavailable.map((f) => f.farm_name).join(", ");
      const e = new Error(
        `${names} ${delivery.unavailable.length === 1 ? "does not" : "do not"} ` +
          `deliver to this address. Choose pickup, remove those items, or ` +
          `choose another address.`
      );
      e.status = 409;
      e.unavailable_farms = delivery.unavailable;
      throw e;
    }
    const deliveryFee = delivery.total;

    // The order stores the whole breakdown, because the order — not a
    // recomputation at read time — is what the app renders as the payment
    // summary. `total` is the full charged amount, so it always equals
    // payments.amount for this order.
    const quote = estimateFees({ subtotal, deliveryFee, method: paymentMethod });
    const total = quote.total;

    // Last line of defence: the payment must actually cover this basket at
    // the price the server would have quoted for it. Without this an
    // underpaid reference still produced a full order.
    const expected = quote.total;
    if (payment && Number(payment.amount) + 0.01 < expected) {
      const e = new Error(
        "That payment doesn't cover the current basket. Please start checkout again."
      );
      e.status = 409;
      throw e;
    }

    // ── Split the basket into one order per farm ───────────────────────
    // Two farms supply separately, price delivery separately and progress
    // separately, so they get separate orders. Siblings share `group_id` and
    // the single payment that covered them.
    const groupId = randomUUID();
    const feeBySeller = delivery.fees;

    /** seller_id (or "" for unowned products) → its items */
    const itemsBySeller = new Map();
    for (const it of itemsRes.rows) {
      const key = it.seller_id ?? "";
      if (!itemsBySeller.has(key)) itemsBySeller.set(key, []);
      itemsBySeller.get(key).push(it);
    }

    // Each order's share of the basket before the platform/gateway fees.
    const parts = [...itemsBySeller.entries()].map(([sellerKey, items]) => {
      const sub = items.reduce(
        (sum, it) => sum + Number(it.quantity) * Number(it.price),
        0
      );
      const delivery = sellerKey
        ? Number(feeBySeller.get(sellerKey) ?? 0)
        : 0;
      return {
        sellerId: sellerKey || null,
        items,
        sub,
        delivery,
        base: sub + delivery,
        // Each order carries its own fulfilment: the farm that delivers here
        // is a delivery order, the one that doesn't is a pickup order, in the
        // same basket and under the same payment.
        fulfilment: sellerKey
          ? (fulfilmentBySeller.get(sellerKey) ?? fulfilment)
          : fulfilment,
      };
    });

    // Service and transaction fees are quoted on the whole basket, so they are
    // split across the orders in proportion to each one's base. The last order
    // absorbs the rounding remainder, which keeps
    // SUM(orders.total) === payments.amount exactly.
    const baseTotal = parts.reduce((s2, p) => s2 + p.base, 0);
    const round2 = (n) => Math.round(n * 100) / 100;
    let serviceLeft = quote.service_fee;
    let txnLeft = quote.transaction_fee;
    parts.forEach((part, i) => {
      const last = i === parts.length - 1;
      const share = baseTotal > 0 ? part.base / baseTotal : 0;
      part.service = last ? round2(serviceLeft) : round2(quote.service_fee * share);
      part.txn = last ? round2(txnLeft) : round2(quote.transaction_fee * share);
      serviceLeft = round2(serviceLeft - part.service);
      txnLeft = round2(txnLeft - part.txn);
      part.total = round2(part.base + part.service + part.txn);
    });

    const orders = [];
    for (const part of parts) {
      const res = await client.query(
        `
        INSERT INTO orders
          (id, user_id, address_id, cart_id, group_id, seller_id, status, subtotal,
           delivery_fee, service_fee, transaction_fee, total, payment_method,
           fulfilment, created_at)
        VALUES
          (gen_random_uuid(), $1, $2, $3, $4, $5, 'pending', $6, $7, $8, $9, $10, $11,
           $12, CURRENT_TIMESTAMP)
        RETURNING id, user_id, address_id, cart_id, group_id, seller_id, status,
                  subtotal, delivery_fee, service_fee, transaction_fee, total,
                  payment_method, fulfilment, created_at
        `,
        [
          userId,
          addressId,
          cartId,
          groupId,
          part.sellerId,
          part.sub,
          part.delivery,
          part.service,
          part.txn,
          part.total,
          paymentMethod,
          // Was the basket-wide choice for every order.
          //   fulfilment,
          part.fulfilment,
        ]
      );
      const created = res.rows[0];
      orders.push(created);

      for (const it of part.items) {
        await client.query(
          `
          INSERT INTO order_items (id, order_id, product_id, quantity, price)
          VALUES (gen_random_uuid(), $1, $2, $3, $4)
          `,
          [created.id, it.product_id, it.quantity, it.price]
        );
      }
    }

    // The first order keeps `payments.order_id` populated so everything that
    // already reads it keeps working; `group_id` is what actually covers all
    // the siblings this one charge paid for.
    const order = orders[0];

    // ── Link the payment to this checkout ──────────────────────────────
    // Payment happens before the orders exist, so without this the two are
    // never associated: order details show no payment info and paid orders
    // are never advanced out of 'pending'.
    if (payment) {
    await client.query(
      `UPDATE payments
          SET order_id = $2, group_id = $3, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
      [payment.id, order.id, groupId]
    );
    // A paid order now WAITS for the farm to accept it (pending → confirmed);
    // it used to jump straight to 'processing' on payment, which skipped the
    // farm's acceptance step entirely.
    }
    for (const o of orders) {
      await client.query(
        `INSERT INTO order_status_events (id, order_id, status, actor_id, note)
         VALUES (gen_random_uuid(), $1, 'pending', $2, $3)`,
        [o.id, userId, payment ? 'Order placed and paid' : 'Order placed, awaiting farm acceptance']
      );
    }

    // ── Settlement ledger ──────────────────────────────────────────────
    // One row per farm in this order recording what they actually earned:
    // gross for their own line items, the platform's commission, and the net
    // Paystack settles to their subaccount. This is the record of truth for
    // earnings — the dashboard previously only estimated it client-side.
    // Each farm's settlement now hangs off that farm's OWN order, so
    // cancelling one farm's order reverses only that farm's earnings.
    const rate = Number(process.env.PLATFORM_CHARGE_RATE ?? 0.02);
    if (payment) for (const o of orders) {
      if (!o.seller_id) continue; // unowned products — nothing to settle
      const gross = Number(o.subtotal);
      const delivery = Number(o.delivery_fee);
      const commission = Math.round(gross * rate * 100) / 100;
      // The farm keeps its delivery charge in full — commission is on goods
      // only — so net is what actually lands in their Paystack subaccount.
      const net = Math.round((gross - commission + delivery) * 100) / 100;

      // Record whether the money could actually reach them. A farm with no
      // usable payout method is skipped by the Paystack split, and its share
      // would stay in the platform account; 'held' makes that visible.
      //   let payoutState = "split";
      //   try { payoutState = (await farmCanBePaid(...)) ? "split" : "held"; }
      //   catch { payoutState = "held"; }
      //
      // Escrow: nothing is split at charge time. Every settlement starts in
      // 'escrow' and is released to the farm when it confirms the order —
      // the same moment the order stops being cancellable. Until then the
      // money is ours to refund.
      const payoutState = "escrow";

      await client.query(
        `INSERT INTO settlements
           (id, order_id, seller_id, payment_id, gross, commission, delivery,
            net, status, payout_state)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, 'settled', $8)`,
        [o.id, o.seller_id, payment.id, gross, commission, delivery, net, payoutState]
      );
    }

  
    for (const it of itemsRes.rows) {
      await client.query(
        `
        UPDATE product_inventory
        SET quantity = quantity - $2, updated_at = CURRENT_TIMESTAMP
        WHERE product_id = $1
        `,
        [it.product_id, it.quantity]
      );
    }

    
    await client.query(
      `UPDATE carts
       SET status = 'ordered', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [cartId]
    );

    await client.query("COMMIT");

    // Fired only after COMMIT — notifying inside the transaction would
    // announce an order that a rollback then threw away.
    for (const o of orders) {
      await notifyOrderParties(o.id, { kind: "order_status", status: "pending" });
    }

    // Payment emails: a receipt for the buyer, and a heads-up to each farm
    // that it has money waiting on a confirmation. Fire-and-forget, after
    // COMMIT, for the same reason as the notifications above.
    if (payment) emailPaymentParties(userId, orders).catch((err) =>
      console.error(`[mail] payment emails failed: ${err.message}`)
    );

    // `order` stays for callers that expect a single order; `orders` carries
    // every order this checkout produced (one per farm).
    return { order, orders };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** Short order code, as both apps and the receipt render it. */
function orderCode(id) {
  const clean = (id ?? "").replaceAll("-", "");
  return clean ? `ORD-${clean.slice(0, 6).toUpperCase()}` : "your order";
}

/**
 * Tells the customer their payment landed, and each farm that it has a paid
 * order to confirm.
 *
 * One charge can produce several orders, so the customer gets one email per
 * order — they are separate deliveries from separate farms, and lumping them
 * together would hide that.
 */
async function emailPaymentParties(userId, orders) {
  const buyer = (
    await pool.query(
      `SELECT email, full_name FROM users WHERE id = $1`,
      [userId]
    )
  ).rows[0];

  for (const o of orders) {
    const items = (
      await pool.query(
        `SELECT p.name FROM order_items oi
           JOIN products p ON p.id = oi.product_id
          WHERE oi.order_id = $1`,
        [o.id]
      )
    ).rows.map((r) => r.name);

    if (buyer?.email) {
      await sendMail({
        to: buyer.email,
        ...paymentEmail({
          name: buyer.full_name,
          orderCode: orderCode(o.id),
          amount: o.total,
          items,
        }),
      });
    }

    if (!o.seller_id) continue;
    const farm = (
      await pool.query(
        `SELECT u.email, COALESCE(u.farm_display_name, u.farm_name, u.full_name)
                AS name,
                (SELECT net FROM settlements s WHERE s.order_id = $2) AS net
           FROM users u WHERE u.id = $1`,
        [o.seller_id, o.id]
      )
    ).rows[0];

    if (farm?.email) {
      await sendMail({
        to: farm.email,
        ...paymentEmail({
          name: farm.name,
          isFarm: true,
          orderCode: orderCode(o.id),
          amount: o.total,
          items,
          earnings: farm.net,
        }),
      });
    }
  }
}
