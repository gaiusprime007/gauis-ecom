import pool from "../../configs/db.js";
import { releaseHeldFor } from "./payout.sweeper.js";
import { resolveAccount } from "./junipay.accounts.js";

/** Mask an account number to its last 4 digits for safe display. */
function mask(accountNumber) {
  const n = String(accountNumber).replace(/\s/g, "");
  return n.length <= 4 ? n : `•••• ${n.slice(-4)}`;
}

function toPublic(row) {
  return {
    id: row.id,
    type: row.type,
    provider: row.provider,
    bank_code: row.bank_code,
    account_name: row.account_name,
    // Verified means verified with the gateway that will actually pay it.
    // Paystack-era accounts carry Paystack bank codes, which JuniPay rejects,
    // so they have to be added again before they can receive money.
    verified: row.verified_at != null && row.verify_provider === "junipay",
    masked: mask(row.account_number),
    is_default: row.is_default,
    created_at: row.created_at,
  };
}

export async function listPayouts(userId) {
  const { rows } = await pool.query(
    `SELECT * FROM payout_methods WHERE user_id = $1 ORDER BY is_default DESC, created_at DESC`,
    [userId]
  );
  return rows.map(toPublic);
}

export async function createPayout(userId, data) {
  // Verify before anything is written. Paystack answers 422 for a number it
  // cannot match, and that refusal is the whole point of this step — a payout
  // account that doesn't exist must never reach the database.
  const resolved = await resolveAccount(
    data.account_number,
    data.bank_code,
    data.type
  );

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const existing = await client.query(
      `SELECT COUNT(*)::int AS n FROM payout_methods WHERE user_id = $1`,
      [userId]
    );
    const makeDefault = data.is_default || existing.rows[0].n === 0;

    if (makeDefault) {
      await client.query(
        `UPDATE payout_methods SET is_default = FALSE WHERE user_id = $1`,
        [userId]
      );
    }

    const { rows } = await client.query(
      `INSERT INTO payout_methods
         (id, user_id, type, provider, bank_code, account_number,
          account_name, resolved_account_name, verified_at, is_default,
          verify_provider)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7,
               CURRENT_TIMESTAMP, $8, 'junipay')
       RETURNING *`,
      [
        userId,
        data.type,
        data.provider,
        data.bank_code,
        // Paystack's own spelling of both, so the stored account is the one
        // it verified rather than the one that was typed.
        resolved.account_number,
        resolved.account_name,
        resolved.account_name,
        makeDefault,
      ]
    );

    await client.query("COMMIT");

    // Earnings that were held because this farm had nowhere to be paid can
    // now go out. Fire-and-forget: adding a payout method must not fail if
    // the transfer does — the sweeper retries.
    releaseHeldFor(userId).catch((err) =>
      console.error("[payouts] release after create failed:", err.message)
    );

    return toPublic(rows[0]);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function deletePayout(userId, id) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `DELETE FROM payout_methods WHERE id = $1 AND user_id = $2
       RETURNING is_default`,
      [id, userId]
    );

    // Deleting the active account used to leave the farm with none selected
    // and earnings piling up on hold. Promote the next one instead.
    if (result.rows[0]?.is_default) {
      await client.query(
        `UPDATE payout_methods SET is_default = TRUE
          WHERE id = (
            SELECT id FROM payout_methods
             WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1
          )`,
        [userId]
      );
    }
    await client.query("COMMIT");
    return { deleted: result.rowCount > 0 };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function setDefaultPayout(userId, id) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Clearing first and setting after left a farm with *no* active account
    // whenever the id was wrong. Check it exists before standing anything
    // down.
    const target = await client.query(
      `SELECT id FROM payout_methods WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );
    if (!target.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }

    await client.query(
      `UPDATE payout_methods SET is_default = FALSE WHERE user_id = $1`,
      [userId]
    );
    const { rows } = await client.query(
      `UPDATE payout_methods SET is_default = TRUE WHERE id = $1 AND user_id = $2 RETURNING *`,
      [id, userId]
    );
    await client.query("COMMIT");

    releaseHeldFor(userId).catch((err) =>
      console.error("[payouts] release after default failed:", err.message)
    );

    return rows[0] ? toPublic(rows[0]) : null;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
