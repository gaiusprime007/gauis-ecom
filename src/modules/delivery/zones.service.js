import pool from "../../configs/db.js";

/** Ghana's administrative regions — the canonical list both sides pick from. */
export async function listRegions() {
  const { rows } = await pool.query(`SELECT code, name FROM regions ORDER BY name`);
  return rows;
}

export async function listZones(sellerId) {
  const { rows } = await pool.query(
    `SELECT id, region, city, fee, created_at, updated_at
       FROM farm_delivery_zones
      WHERE seller_id = $1
      ORDER BY region ASC, city ASC NULLS FIRST`,
    [sellerId]
  );
  return rows.map((r) => ({ ...r, fee: Number(r.fee) }));
}

/**
 * Add or re-price a delivery area. Upserts on (farm, region, city) so saving
 * the same area twice changes the price instead of failing.
 */
export async function upsertZone(sellerId, { region, city, fee }) {
  const { rows } = await pool.query(
    `INSERT INTO farm_delivery_zones (id, seller_id, region, city, fee)
     VALUES (gen_random_uuid(), $1, btrim($2), NULLIF(btrim($3), ''), $4)
     ON CONFLICT (seller_id, lower(btrim(region)), lower(btrim(COALESCE(city, ''))))
     DO UPDATE SET fee = EXCLUDED.fee, updated_at = CURRENT_TIMESTAMP
     RETURNING id, region, city, fee`,
    [sellerId, region, city ?? null, fee]
  );
  return { ...rows[0], fee: Number(rows[0].fee) };
}

export async function deleteZone(sellerId, id) {
  const r = await pool.query(
    `DELETE FROM farm_delivery_zones WHERE id = $1 AND seller_id = $2`,
    [id, sellerId]
  );
  return { deleted: r.rowCount > 0 };
}
