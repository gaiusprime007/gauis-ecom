import pool from "../../configs/db.js";

/**
 * Customer reports about a farm.
 *
 * A report is always about a transaction that happened, so the farms a
 * customer can report are exactly the farms they have bought from. That
 * scoping is enforced here rather than in the UI: it is what stops the feature
 * being pointed at a competitor, and it is why the picker on the app shows the
 * list it does.
 */

/** Farms this customer has ordered from, most recent first. */
export async function reportableFarms(userId) {
  const { rows } = await pool.query(
    `SELECT u.id AS seller_id,
            COALESCE(u.farm_display_name, u.farm_name, u.full_name) AS farm_name,
            u.phone_number,
            MAX(o.created_at) AS last_order_at,
            COUNT(DISTINCT o.id)::int AS order_count
       FROM orders o
       JOIN order_items oi ON oi.order_id = o.id
       JOIN products p     ON p.id = oi.product_id
       JOIN users u        ON u.id = p.seller_id
      WHERE o.user_id = $1
      GROUP BY u.id, farm_name, u.phone_number
      ORDER BY last_order_at DESC`,
    [userId]
  );
  return rows;
}

/** That customer's orders with one farm — what a report can point at. */
export async function ordersWithFarm(userId, sellerId) {
  const { rows } = await pool.query(
    `SELECT DISTINCT o.id, o.created_at, o.total, o.status
       FROM orders o
       JOIN order_items oi ON oi.order_id = o.id
       JOIN products p     ON p.id = oi.product_id
      WHERE o.user_id = $1 AND p.seller_id = $2
      ORDER BY o.created_at DESC
      LIMIT 50`,
    [userId, sellerId]
  );
  return rows;
}

/** True when this customer has actually bought from this farm. */
async function hasPurchasedFrom(userId, sellerId) {
  const { rows } = await pool.query(
    `SELECT 1
       FROM orders o
       JOIN order_items oi ON oi.order_id = o.id
       JOIN products p     ON p.id = oi.product_id
      WHERE o.user_id = $1 AND p.seller_id = $2
      LIMIT 1`,
    [userId, sellerId]
  );
  return rows.length > 0;
}

export async function createReport(
  userId,
  { seller_id, order_id = null, reason, details = null, evidence_url = null }
) {
  if (!(await hasPurchasedFrom(userId, seller_id))) {
    const e = new Error("You can only report a farm you have ordered from.");
    e.status = 403;
    throw e;
  }

  // An order cited as proof has to be the reporter's own, and from that farm —
  // otherwise the "proof" is someone else's transaction.
  if (order_id) {
    const { rows } = await pool.query(
      `SELECT 1 FROM orders o
         JOIN order_items oi ON oi.order_id = o.id
         JOIN products p     ON p.id = oi.product_id
        WHERE o.id = $1 AND o.user_id = $2 AND p.seller_id = $3
        LIMIT 1`,
      [order_id, userId, seller_id]
    );
    if (!rows.length) {
      const e = new Error("That order isn't yours, or isn't from that farm.");
      e.status = 400;
      throw e;
    }
  }

  const { rows } = await pool.query(
    `INSERT INTO farm_reports
       (reporter_id, seller_id, order_id, reason, details, evidence_url)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, seller_id, order_id, reason, details, evidence_url, status,
               created_at`,
    [userId, seller_id, order_id, reason, details, evidence_url]
  );
  return rows[0];
}

/** The reporter's own history, so they can see a report was received. */
export async function myReports(userId) {
  const { rows } = await pool.query(
    `SELECT r.id, r.reason, r.details, r.evidence_url, r.status, r.created_at,
            r.order_id,
            COALESCE(u.farm_display_name, u.farm_name, u.full_name) AS farm_name
       FROM farm_reports r
       JOIN users u ON u.id = r.seller_id
      WHERE r.reporter_id = $1
      ORDER BY r.created_at DESC`,
    [userId]
  );
  return rows;
}

/** Everything, for the super-admin console. */
export async function listReports({ status } = {}) {
  const { rows } = await pool.query(
    `SELECT r.*,
            COALESCE(su.farm_display_name, su.farm_name, su.full_name) AS farm_name,
            ru.full_name AS reporter_name, ru.phone_number AS reporter_phone
       FROM farm_reports r
       JOIN users su ON su.id = r.seller_id
       JOIN users ru ON ru.id = r.reporter_id
      WHERE ($1::text IS NULL OR r.status = $1)
      ORDER BY r.created_at DESC`,
    [status ?? null]
  );
  return rows;
}

export async function updateReportStatus(id, status, adminNote = null) {
  const { rows } = await pool.query(
    `UPDATE farm_reports
        SET status = $2, admin_note = COALESCE($3, admin_note),
            updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *`,
    [id, status, adminNote]
  );
  return rows[0] ?? null;
}
