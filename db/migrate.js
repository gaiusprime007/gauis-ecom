// Runs db/schema.sql against the configured Postgres database.
// Usage: `npm run migrate`
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import "../src/configs/loadEnv.js";
import pool from "../src/configs/db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function main() {
  const sql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  console.log("⏳ Applying db/schema.sql …");
  try {
    await pool.query(sql);
    console.log("✅ Migration complete.");
  } catch (err) {
    console.error("❌ Migration failed:", err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main();
