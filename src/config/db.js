import pg from "pg";
import { readFile } from "node:fs/promises";

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production"
    ? { rejectUnauthorized: false }
    : false,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on("error", (error) => {
  console.error("Unexpected PostgreSQL pool error:", error.message);
});

export async function runMigrations() {
  const migrationUrl = new URL("../../migrations/001_initial.sql", import.meta.url);
  const sql = await readFile(migrationUrl, "utf8");

  await pool.query(sql);

  console.log("Database migration 001_initial.sql completed.");
}

export async function checkDatabase() {
  const result = await pool.query("SELECT NOW() AS now");
  return result.rows[0];
}
