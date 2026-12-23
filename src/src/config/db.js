import pg from "pg";
import { readFile } from "node:fs/promises";

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production"
    ? { rejectUnauthorized: false }
    : false,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000
});

pool.on("error", (error) => {
  console.error("Unexpected PostgreSQL pool error:", error.message);
});

/**
 * Apply the idempotent initial schema before the HTTP server accepts traffic.
 * The SQL is intentionally executed on every startup: this repairs databases
 * where a previous deployment created the migration ledger but did not create
 * the application tables. CREATE TABLE/INDEX IF NOT EXISTS makes this safe.
 */
export async function migrateDatabase() {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    // Serialize concurrent Render instances starting against the same database.
    await client.query("SELECT pg_advisory_xact_lock(724190326)");

    const migrationUrl = new URL("../../migrations/001_initial.sql", import.meta.url);
    const sql = await readFile(migrationUrl, "utf8");
    await client.query(sql);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(
      `INSERT INTO schema_migrations (version)
       VALUES ($1)
       ON CONFLICT (version) DO NOTHING`,
      ["001_initial"]
    );

    // Fail startup clearly if required tables are still unavailable.
    const verification = await client.query(`
      SELECT
        to_regclass('public.users') AS users_table,
        to_regclass('public.refresh_sessions') AS refresh_sessions_table
    `);
    const tables = verification.rows[0];
    if (!tables.users_table || !tables.refresh_sessions_table) {
      throw new Error("Database migration verification failed: required auth tables are missing");
    }

    await client.query("COMMIT");
    console.log("Database schema verified: users, refresh_sessions");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function checkDatabase() {
  const result = await pool.query("SELECT NOW() AS now");
  return result.rows[0];
}
