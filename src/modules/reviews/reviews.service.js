import pool from "../../configs/db.js";

/** The most recent non-cancelled order this user placed containing this
 *  product — proof of a verified purchase. Null if they never bought it. */
async function findVerifyingOrder(userId, productId) {
  const { rows } = await pool.query(
    `SELECT o.id
     FROM orders o
     JOIN order_items oi ON oi.order_id = o.id
     WHERE o.user_id = $1 AND oi.product_id = $2 AND o.status = 'delivered'
     ORDER BY o.created_at DESC
     LIMIT 1`,
    [userId, productId]
  );
  return rows[0]?.id ?? null;
}

export async function listReviews(productId) {
  const { rows } = await pool.query(
    `SELECT r.id, r.product_id, r.user_id, r.rating, r.comment, r.created_at,
            r.order_id IS NOT NULL AS verified_purchase,
            COALESCE(u.first_name, u.full_name, 'Customer') AS reviewer_name
     FROM product_reviews r
     LEFT JOIN users u ON u.id = r.user_id
     WHERE r.product_id = $1
     ORDER BY r.created_at DESC`,
    [productId]
  );
  return rows;
}

export async function getSummary(productId) {
  const { rows } = await pool.query(
    `SELECT COALESCE(AVG(rating), 0) AS rating_avg, COUNT(*)::int AS rating_count
     FROM product_reviews WHERE product_id = $1`,
    [productId]
  );
  return {
    rating_avg: Number(Number(rows[0].rating_avg).toFixed(2)),
    rating_count: rows[0].rating_count,
  };
}

/** Create or update (upsert) the caller's review for a product. Requires a
 *  verified purchase — throws a 403 otherwise. */
export async function upsertReview(userId, productId, { rating, comment }) {
  const orderId = await findVerifyingOrder(userId, productId);
  if (!orderId) {
    const err = new Error(
      "You can only review products you have purchased."
    );
    err.status = 403;
    throw err;
  }

  const { rows } = await pool.query(
    `INSERT INTO product_reviews (id, product_id, user_id, order_id, rating, comment)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)
     ON CONFLICT (product_id, user_id) DO UPDATE SET
       rating = EXCLUDED.rating,
       comment = EXCLUDED.comment,
       order_id = EXCLUDED.order_id,
       updated_at = CURRENT_TIMESTAMP
     RETURNING id, product_id, user_id, rating, comment, created_at`,
    [productId, userId, orderId, rating, comment ?? null]
  );
  return rows[0];
}

export async function deleteReview(userId, productId) {
  const result = await pool.query(
    `DELETE FROM product_reviews WHERE product_id = $1 AND user_id = $2`,
    [productId, userId]
  );
  return { deleted: result.rowCount > 0 };
}

export async function myReview(userId, productId) {
  const { rows } = await pool.query(
    `SELECT id, product_id, user_id, rating, comment, created_at
     FROM product_reviews WHERE product_id = $1 AND user_id = $2 LIMIT 1`,
    [productId, userId]
  );
  return rows[0] ?? null;
}
