import pool from "../../configs/db.js";

/** Update the signed-in user's profile (name, email, farm name). */
export async function updateProfile(userId, payload) {
  const firstName = payload.first_name ?? null;
  const lastName = payload.last_name ?? null;
  const fullName =
    [payload.first_name, payload.last_name].filter(Boolean).join(" ") || null;

  const { rows } = await pool.query(
    `UPDATE users SET
       first_name = COALESCE($2, first_name),
       last_name  = COALESCE($3, last_name),
       full_name  = COALESCE($4, full_name),
       email      = COALESCE($5, email),
       farm_name  = COALESCE($6, farm_name),
       region     = COALESCE($7, region),
       delivery_fee = COALESCE($8, delivery_fee),
       updated_at = CURRENT_TIMESTAMP
     WHERE id = $1
     RETURNING id, phone_number, email, full_name, first_name, last_name,
               farm_name, branch_name, is_branch, location, farm_display_name,
               region, delivery_fee, role, status, is_verified, created_at`,
    [
      userId,
      firstName,
      lastName,
      fullName,
      payload.email ?? null,
      payload.farm_name ?? null,
      payload.region ?? null,
      payload.delivery_fee ?? null,
    ]
  );
  return rows[0] || null;
}
