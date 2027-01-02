import "dotenv/config";
import { pool } from "../src/config/db.js";
import { phoneHash } from "../src/utils/phone_hash.js";

if (!process.env.CONTACT_MATCH_SECRET || Buffer.byteLength(process.env.CONTACT_MATCH_SECRET, "utf8") < 32) {
  console.error("Set CONTACT_MATCH_SECRET (at least 32 bytes) before running this script.");
  process.exit(1);
}

try {
  const { rows } = await pool.query("SELECT id, phone FROM users WHERE phone_hash IS NULL AND phone IS NOT NULL");
  let updated = 0;
  for (const user of rows) {
    try {
      await pool.query("UPDATE users SET phone_hash=$1 WHERE id=$2 AND phone_hash IS NULL", [phoneHash(user.phone), user.id]);
      updated += 1;
    } catch (error) {
      if (error.code === "23505") console.warn(`Skipped duplicate phone hash for user ${user.id}`);
      else throw error;
    }
  }
  console.log(`Phone hash backfill complete: ${updated} user(s) updated.`);
} finally {
  await pool.end();
}
