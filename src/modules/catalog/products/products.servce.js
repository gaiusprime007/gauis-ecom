import pool from "../../../configs/db.js";

export async function listProducts({ category_id, q, seller_id, only_active = true }) {
  const filters = [];
  const values = [];
  let i = 1;

  if (only_active) {
    filters.push(`p.is_active = TRUE`);
  }
  if (seller_id) {
    filters.push(`p.seller_id = $${i++}`);
    values.push(seller_id);
  }
  if (category_id) {
    filters.push(`p.category_id = $${i++}`);
    values.push(category_id);
  }
  if (q) {
    filters.push(`(p.name ILIKE $${i} OR p.description ILIKE $${i})`);
    values.push(`%${q}%`);
    i++;
  }

  const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";

  const { rows } = await pool.query(
    `
    SELECT
      p.id, p.category_id, p.name, p.description,
      p.price, p.discount_price, p.unit, p.image_url, p.is_active, p.seller_id, p.is_organic,
      COALESCE(inv.quantity, 0) AS stock,
      c.name AS category_name,
      COALESCE(u.farm_display_name, u.farm_name, u.full_name) AS farm_name,
      u.phone_number AS farm_phone,
      COALESCE(rv.rating_avg, 0) AS rating_avg,
      COALESCE(rv.rating_count, 0) AS rating_count,
      COALESCE(md.media, '[]'::json) AS media
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN product_inventory inv ON inv.product_id = p.id
    LEFT JOIN users u ON u.id = p.seller_id
    LEFT JOIN LATERAL (
      SELECT AVG(rating)::numeric(3,2) AS rating_avg, COUNT(*)::int AS rating_count
      FROM product_reviews r WHERE r.product_id = p.id
    ) rv ON TRUE
    LEFT JOIN LATERAL (
      SELECT json_agg(
               json_build_object('id', m.id, 'url', m.url, 'kind', m.kind,
                                 'thumbnail_url', m.thumbnail_url, 'position', m.position)
               ORDER BY m.position, m.created_at
             ) AS media
      FROM product_media m WHERE m.product_id = p.id
    ) md ON TRUE
    ${where}
    ORDER BY p.name ASC
    `,
    values
  );

  return rows;
}

export async function getProduct(productId, { only_active = true } = {}) {
  const { rows } = await pool.query(
    `
    SELECT
      p.id, p.category_id, p.name, p.description,
      p.price, p.discount_price, p.unit, p.image_url, p.is_active, p.seller_id, p.is_organic,
      COALESCE(inv.quantity, 0) AS stock,
      c.name AS category_name,
      COALESCE(u.farm_display_name, u.farm_name, u.full_name) AS farm_name,
      u.phone_number AS farm_phone,
      COALESCE(rv.rating_avg, 0) AS rating_avg,
      COALESCE(rv.rating_count, 0) AS rating_count,
      COALESCE(md.media, '[]'::json) AS media
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN product_inventory inv ON inv.product_id = p.id
    LEFT JOIN users u ON u.id = p.seller_id
    LEFT JOIN LATERAL (
      SELECT AVG(rating)::numeric(3,2) AS rating_avg, COUNT(*)::int AS rating_count
      FROM product_reviews r WHERE r.product_id = p.id
    ) rv ON TRUE
    LEFT JOIN LATERAL (
      SELECT json_agg(
               json_build_object('id', m.id, 'url', m.url, 'kind', m.kind,
                                 'thumbnail_url', m.thumbnail_url, 'position', m.position)
               ORDER BY m.position, m.created_at
             ) AS media
      FROM product_media m WHERE m.product_id = p.id
    ) md ON TRUE
    WHERE p.id = $1 ${only_active ? "AND p.is_active = TRUE" : ""}
    LIMIT 1
    `,
    [productId]
  );
  return rows[0] || null;
}

export async function createProduct(payload) {
  const { rows } = await pool.query(
    `INSERT INTO products
      (id, category_id, name, description, price, discount_price, unit, image_url, is_active, seller_id, is_organic)
     VALUES
      (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id, category_id, name, description, price, discount_price, unit, image_url, is_active, seller_id, is_organic`,
    [
      payload.category_id,
      payload.name,
      payload.description ?? null,
      payload.price,
      payload.discount_price ?? null,
      payload.unit ?? null,
      payload.image_url ?? null,
      payload.is_active ?? true,
      payload.seller_id ?? null,
      payload.is_organic ?? false,
    ]
  );
  return rows[0];
}

export async function updateProduct(productId, payload) {
  const { rows } = await pool.query(
    `UPDATE products
     SET
       category_id = COALESCE($2, category_id),
       name = COALESCE($3, name),
       description = COALESCE($4, description),
       price = COALESCE($5, price),
       discount_price = COALESCE($6, discount_price),
       unit = COALESCE($7, unit),
       image_url = COALESCE($8, image_url),
       is_active = COALESCE($9, is_active),
       is_organic = COALESCE($10, is_organic)
     WHERE id = $1
     RETURNING id, category_id, name, description, price, discount_price, unit, image_url, is_active, is_organic`,
    [
      productId,
      payload.category_id ?? null,
      payload.name ?? null,
      payload.description ?? null,
      payload.price ?? null,
      payload.discount_price ?? null,
      payload.unit ?? null,
      payload.image_url ?? null,
      payload.is_active ?? null,
      payload.is_organic ?? null,
    ]
  );
  return rows[0] || null;
}

export async function deleteProduct(productId) {
  // product_media rows cascade; the underlying files are cleaned up by the
  // caller (controller) via the storage driver before this runs.
  const result = await pool.query(`DELETE FROM products WHERE id = $1`, [productId]);
  return { deleted: result.rowCount > 0 };
}

/** Storage keys for a product's media — needed to delete the actual files. */
export async function listProductMediaKeys(productId) {
  const { rows } = await pool.query(
    `SELECT storage_key FROM product_media WHERE product_id = $1 AND storage_key IS NOT NULL`,
    [productId]
  );
  return rows.map((r) => r.storage_key);
}

/**
 * Replace a product's gallery with [media] (array of {url, storage_key, kind,
 * thumbnail_url}). Order in the array becomes the display order.
 *
 * Returns the storage keys that are no longer referenced, so the caller can
 * delete those files — we do it that way round rather than deleting inside
 * the transaction, so a storage failure can't roll back a good DB write.
 */
export async function syncProductMedia(productId, media) {
  if (!Array.isArray(media)) return [];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: existing } = await client.query(
      `SELECT url, storage_key FROM product_media WHERE product_id = $1`,
      [productId]
    );

    await client.query(`DELETE FROM product_media WHERE product_id = $1`, [productId]);

    for (const [index, m] of media.entries()) {
      if (!m?.url) continue;
      await client.query(
        `INSERT INTO product_media (id, product_id, url, storage_key, kind, thumbnail_url, position)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)`,
        [productId, m.url, m.storage_key ?? null, m.kind === "video" ? "video" : "image",
         m.thumbnail_url ?? null, index]
      );
    }

    await client.query("COMMIT");

    const keptUrls = new Set(media.map((m) => m?.url).filter(Boolean));
    return existing
      .filter((r) => r.storage_key && !keptUrls.has(r.url))
      .map((r) => r.storage_key);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
