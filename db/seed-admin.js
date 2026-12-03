// Creates (or updates) the platform-owner super-admin account.
//
// Usage:
//   ADMIN_EMAIL=owner@grocerystore.app ADMIN_PASSWORD=Secret123 npm run seed:admin
// or pass args:
//   node db/seed-admin.js owner@grocerystore.app Secret123 "Platform Owner"
import "../src/configs/loadEnv.js";
import pool from "../src/configs/db.js";
import { hashPassword } from "../src/configs/password.js";

async function main() {
  const email = process.env.ADMIN_EMAIL || process.argv[2];
  const password = process.env.ADMIN_PASSWORD || process.argv[3];
  const name = process.env.ADMIN_NAME || process.argv[4] || "Platform Owner";
  const phone = process.env.ADMIN_PHONE || `admin:${email}`;

  if (!email || !password) {
    console.error("Usage: node db/seed-admin.js <email> <password> [name]");
    process.exit(1);
  }

  const password_hash = hashPassword(password);

  const { rows } = await pool.query(
    `INSERT INTO users (id, phone_number, email, full_name, role, status, is_verified, password_hash)
     VALUES (gen_random_uuid(), $1, $2, $3, 'admin', 'active', TRUE, $4)
     ON CONFLICT (phone_number) DO UPDATE SET
       email = EXCLUDED.email,
       full_name = EXCLUDED.full_name,
       role = 'admin',
       status = 'active',
       password_hash = EXCLUDED.password_hash,
       updated_at = CURRENT_TIMESTAMP
     RETURNING id, email, full_name, role`,
    [phone, email, name, password_hash]
  );

  console.log("✅ Super-admin ready:", rows[0]);
  await pool.end();
}

main().catch((e) => {
  console.error("❌ Seed failed:", e.message);
  process.exit(1);
});
