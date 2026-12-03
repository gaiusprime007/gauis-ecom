import pool from "../../configs/db.js";

/**
 * Delivery pricing rule.
 *
 * Lives in its own module because both the payments module (to quote and
 * charge) and the checkout module (to write the order) need it. Importing it
 * from either of those would make the two import each other in a cycle.
 *
 * Each farm sets its own delivery charge (`users.delivery_fee`). A basket may
 * span several farms, so the order's delivery fee is the sum of the charge of
 * every DISTINCT farm in it — one delivery run per farm. A farm that hasn't
 * set a price falls back to DEFAULT_DELIVERY_FEE.
 */

/** Fallback for a farm that hasn't priced its delivery yet. */
export const DEFAULT_DELIVERY_FEE = Number(process.env.DEFAULT_DELIVERY_FEE ?? 10);

// Replaced by deliveryFeeForCart: the fee is no longer a flat constant, it is
// whatever the farms in the basket charge.
// export function computeDeliveryFee({ city, region }) {
//   return 10.00;
// }

/**
 * Delivery fee for a cart: the sum of each distinct farm's own charge.
 *
 * [client] lets the checkout transaction read this inside its own BEGIN block,
 * so the fee that gets written onto the order is computed against the same
 * snapshot as the line items.
 */
/**
 * What one farm charges to deliver to a given address, or `null` when it does
 * not deliver there at all.
 *
 * Most specific zone wins: an exact region+city price beats a region-wide one.
 * A farm with **no** zones has not set coverage up yet, so it falls back to its
 * flat `users.delivery_fee` and stays deliverable — otherwise adding this
 * feature would silently stop every existing farm from selling.
 */
export async function farmDeliveryFee(sellerId, address, client = pool) {
  const region = (address?.region ?? "").trim();
  const city = (address?.city ?? "").trim();

  const { rows } = await client.query(
    `SELECT fee, city
       FROM farm_delivery_zones
      WHERE seller_id = $1
        AND lower(btrim(region)) = lower($2)
        AND (city IS NULL OR lower(btrim(city)) = lower($3))
      ORDER BY (city IS NOT NULL) DESC
      LIMIT 1`,
    [sellerId, region, city]
  );
  if (rows.length) return roundMoney(rows[0].fee);

  // No zone matched. If the farm has declared any zones at all, that is a
  // deliberate statement of where it delivers — so this address isn't served.
  const { rows: any } = await client.query(
    `SELECT 1 FROM farm_delivery_zones WHERE seller_id = $1 LIMIT 1`,
    [sellerId]
  );
  if (any.length) return null;

  const { rows: fallback } = await client.query(
    `SELECT delivery_fee FROM users WHERE id = $1`,
    [sellerId]
  );
  return roundMoney(fallback[0]?.delivery_fee ?? DEFAULT_DELIVERY_FEE);
}

/** The distinct farms with items in this cart, with where to collect from. */
async function cartSellers(cartId, client = pool) {
  const { rows } = await client.query(
    `SELECT DISTINCT p.seller_id,
            COALESCE(u.farm_display_name, u.farm_name, u.full_name) AS farm_name,
            u.location, u.phone_number
       FROM cart_items ci
       JOIN products p ON p.id = ci.product_id
       LEFT JOIN users u ON u.id = p.seller_id
      WHERE ci.cart_id = $1 AND p.seller_id IS NOT NULL`,
    [cartId]
  );
  return rows;
}

/**
 * How each farm in the cart will be fulfilled.
 *
 * A basket spanning two farms is already two orders — two farms picking, two
 * deliveries — so fulfilment belongs to the farm, not the basket. One farm
 * delivering to this address while another doesn't is a normal basket, and
 * refusing the whole thing (or forcing everything to pickup) made the
 * customer fix a problem that only ever applied to half their cart.
 *
 * [preference] is what the customer asked for. "pickup" is honoured for
 * everyone; "delivery" is honoured per farm, and a farm that doesn't serve
 * this address falls back to pickup rather than blocking the order.
 *
 * Returns one entry per farm:
 *   { sellerId, farmName, fulfilment, fee, location, phone, forcedPickup }
 */
export async function fulfilmentPlan(
  cartId,
  address,
  preference = "delivery",
  client = pool
) {
  const sellers = await cartSellers(cartId, client);
  const wantsPickup = preference === "pickup";
  const plan = [];

  for (const s of sellers) {
    // Priced even when the customer has chosen pickup. Skipping it there made
    // every farm look undeliverable, so the app greyed out Delivery and the
    // customer couldn't switch back.
    //   const fee = wantsPickup ? null : await farmDeliveryFee(...);
    const fee = await farmDeliveryFee(s.seller_id, address, client);
    const canDeliver = fee !== null;
    const delivering = canDeliver && !wantsPickup;

    plan.push({
      sellerId: s.seller_id,
      farmName: s.farm_name,
      // What this farm *can* do, separate from what is happening this time.
      canDeliver,
      fulfilment: delivering ? "delivery" : "pickup",
      fee: delivering ? fee : 0,
      location: s.location ?? null,
      phone: s.phone_number ?? null,
      // Pickup the customer didn't ask for — the screen says why.
      forcedPickup: !wantsPickup && !canDeliver,
    });
  }

  const deliveryTotal = roundMoney(
    plan.reduce((sum, p) => sum + (p.fulfilment === "delivery" ? p.fee : 0), 0)
  );

  return {
    plan,
    deliveryTotal,
    feesBySeller: new Map(
      plan.filter((p) => p.fulfilment === "delivery").map((p) => [p.sellerId, p.fee])
    ),
    pickups: plan.filter((p) => p.fulfilment === "pickup"),
    forced: plan.filter((p) => p.forcedPickup),
    /** Could anything here be delivered at all, whatever was chosen? */
    anyDeliverable: plan.some((p) => p.canDeliver),
  };
}

/**
 * Per-farm delivery for a cart delivered to [address].
 *
 * Returns `{ fees, unavailable, total }`:
 *   fees        Map<sellerId, fee> for the farms that do deliver there
 *   unavailable [{ seller_id, farm_name }] for those that don't
 *   total       sum of `fees` — one delivery run per farm
 *
 * A farm that can't deliver contributes **no** delivery charge, because its
 * items can't be sent to that address at all.
 */
export async function deliveryForCart(cartId, address, client = pool) {
  const sellers = await cartSellers(cartId, client);
  const fees = new Map();
  const unavailable = [];

  for (const s of sellers) {
    const fee = await farmDeliveryFee(s.seller_id, address, client);
    if (fee === null) {
      unavailable.push({ seller_id: s.seller_id, farm_name: s.farm_name });
    } else {
      fees.set(s.seller_id, fee);
    }
  }

  const total = roundMoney([...fees.values()].reduce((a, b) => a + b, 0));
  return { fees, unavailable, total };
}

// Superseded by deliveryForCart, which needs the delivery address to price a
// zone and to know whether the farm serves it at all. These ignored the
// address entirely and charged every farm's flat fee everywhere.
//
// export async function deliveryFeeForCart(cartId, client = pool) { ... }
// export async function deliveryFeeBySeller(cartId, client = pool) { ... }

/** Back-compat wrappers for callers that already have the address. */
export async function deliveryFeeForCart(cartId, address, client = pool) {
  return (await deliveryForCart(cartId, address, client)).total;
}

export async function deliveryFeeBySeller(cartId, address, client = pool) {
  return (await deliveryForCart(cartId, address, client)).fees;
}

export function roundMoney(n) {
  return Math.round(Number(n) * 100) / 100;
}
