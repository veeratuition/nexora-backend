import pg from "pg";
import { readFile, readdir } from "node:fs/promises";

const { Pool } = pg;

// Render PostgreSQL may present a certificate chain that is not included in
// the Node runtime trust store. TLS remains enabled in production. Set
// PG_SSL_REJECT_UNAUTHORIZED=true only when DATABASE_URL's CA is trusted or
// PG_SSL_CA_PEM is supplied; otherwise Render's self-signed chain is accepted.
const sslEnabled = process.env.NODE_ENV === "production";
const sslCa = process.env.PG_SSL_CA_PEM?.replace(/\\n/g, "\n");
const sslRejectUnauthorized = process.env.PG_SSL_REJECT_UNAUTHORIZED === "true";

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: sslEnabled
    ? {
        rejectUnauthorized: sslRejectUnauthorized,
        ...(sslCa ? { ca: sslCa } : {})
      }
    : false,
  max: Math.max(5, Math.min(30, Number(process.env.PG_POOL_MAX || 15))),
  min: Math.max(0, Math.min(5, Number(process.env.PG_POOL_MIN || 1))),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 8_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
  allowExitOnIdle: false
});

pool.on("error", (error) => {
  console.error("Unexpected PostgreSQL pool error:", error.message);
});

/** Apply each SQL migration once, recording it in the same transaction. */
export async function migrateDatabase() {
  const client = await pool.connect();
  const migrationsDirectory = new URL("../../migrations/", import.meta.url);
  let locked = false;

  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [724190326]);
    locked = true;
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const files = (await readdir(migrationsDirectory))
      .filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
      .sort();
    for (const filename of files) {
      const version = filename.slice(0, -4);
      const applied = await client.query(
        "SELECT 1 FROM schema_migrations WHERE version = $1",
        [version]
      );
      if (applied.rowCount) continue;

      const sql = await readFile(new URL(filename, migrationsDirectory), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (version) VALUES ($1)",
          [version]
        );
        await client.query("COMMIT");
        console.log(`Database migration applied: ${version}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    const verification = await client.query(`
      SELECT
        to_regclass('public.users') AS users_table,
        to_regclass('public.refresh_sessions') AS refresh_sessions_table,
        to_regclass('public.posts') AS posts_table,
        to_regclass('public.follows') AS follows_table,
        to_regclass('public.stories') AS stories_table,
        to_regclass('public.conversations') AS conversations_table,
        to_regclass('public.messages') AS messages_table,
        to_regclass('public.call_sessions') AS call_sessions_table,
        to_regclass('public.push_devices') AS push_devices_table,
        to_regclass('public.notifications') AS notifications_table,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'username'
        ) AS username_column
    `);
    const tables = verification.rows[0];
    if (!tables.users_table || !tables.refresh_sessions_table || !tables.posts_table ||
        !tables.follows_table || !tables.stories_table || !tables.conversations_table ||
        !tables.messages_table || !tables.call_sessions_table || !tables.push_devices_table || !tables.notifications_table || !tables.username_column) {
      throw new Error("Database migration verification failed: required auth schema is missing");
    }

    console.log("Database schema verified: auth, social, messaging, notifications and call records");
  } catch (error) {
    throw error;
  } finally {
    try {
      if (locked) await client.query("SELECT pg_advisory_unlock($1::bigint)", [724190326]);
    } finally {
      client.release();
    }
  }
}

export async function checkDatabase() {
  const result = await pool.query("SELECT NOW() AS now");
  return result.rows[0];
}
