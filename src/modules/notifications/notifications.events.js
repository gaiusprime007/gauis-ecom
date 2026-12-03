import { EventEmitter } from "events";
import pg from "pg";
import pool from "../../configs/db.js";

/**
 * Fan-out for live notification events.
 *
 * Publishing goes through Postgres `NOTIFY` rather than a plain in-process
 * EventEmitter, so an event still reaches a user whose SSE connection is held
 * by a *different* process. With an in-process bus only, running more than one
 * worker would silently drop events for every client not attached to the
 * worker that happened to handle the write.
 *
 * Payloads on a Postgres notification are capped at 8000 bytes, so we send a
 * pointer (user + kind), not the notification body. Clients refetch
 * `/notifications`, which keeps the feed derived from the real records.
 */

const CHANNEL = "user_events";

/** Local bus: SSE handlers subscribe here; the LISTEN client feeds it. */
export const bus = new EventEmitter();
// One listener per open SSE connection; the default cap of 10 would warn.
bus.setMaxListeners(0);

let listener = null;

/**
 * Opens the dedicated LISTEN connection. A listening client must be held
 * outside the pool — pool clients get recycled and would drop the LISTEN.
 */
export async function startEventListener() {
  if (listener) return;
  const { Client } = pg;
  const client = new Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 5432,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    ssl: process.env.DB_SSL === "true" ? { rejectUnauthorized: false } : undefined,
  });

  client.on("notification", (msg) => {
    try {
      const data = JSON.parse(msg.payload);
      if (data?.user_id) bus.emit(`user:${data.user_id}`, data);
    } catch {
      // A malformed payload shouldn't take the listener down.
    }
  });

  client.on("error", (err) => {
    console.error("[notifications] LISTEN client error:", err.message);
    listener = null;
    // Reconnect so a dropped connection doesn't silently end all live updates.
    setTimeout(() => startEventListener().catch(() => {}), 2000);
  });

  await client.connect();
  await client.query(`LISTEN ${CHANNEL}`);
  listener = client;
  console.log("[notifications] listening for live events");
}

/**
 * Tell [userId] something changed. Fire-and-forget: a failure here must never
 * fail the order or payment that triggered it.
 */
export async function notifyUser(userId, { kind, order_id = null, status = null } = {}) {
  if (!userId) return;
  try {
    await pool.query("SELECT pg_notify($1, $2)", [
      CHANNEL,
      JSON.stringify({ user_id: userId, kind, order_id, status }),
    ]);
  } catch (err) {
    console.error("[notifications] notify failed:", err.message);
  }
}

/** Everyone who should hear about an order: the buyer and each selling farm. */
export async function notifyOrderParties(orderId, { kind, status }) {
  try {
    const { rows } = await pool.query(
      `SELECT o.user_id AS buyer_id,
              ARRAY_REMOVE(ARRAY_AGG(DISTINCT p.seller_id), NULL) AS seller_ids
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         LEFT JOIN products p     ON p.id = oi.product_id
        WHERE o.id = $1
        GROUP BY o.user_id`,
      [orderId]
    );
    const row = rows[0];
    if (!row) return;
    const targets = [row.buyer_id, ...(row.seller_ids ?? [])];
    await Promise.all(
      targets.map((id) => notifyUser(id, { kind, order_id: orderId, status }))
    );
  } catch (err) {
    console.error("[notifications] notifyOrderParties failed:", err.message);
  }
}
