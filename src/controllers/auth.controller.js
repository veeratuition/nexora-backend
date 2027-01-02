import bcrypt from "bcrypt";
import { pool } from "../config/db.js";
import { createAccessToken, createRefreshToken, hashToken } from "../utils/tokens.js";
import { loginSchema, registerSchema } from "../modules/auth/schemas.js";
import { z } from "zod";
import { phoneHash } from "../utils/phone_hash.js";

function refreshExpiry() {
  const days = Number(process.env.REFRESH_TOKEN_DAYS || 365);
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

export async function register(req, res, next) {
  try {
    const input = registerSchema.parse(req.body);
    const passwordHash = await bcrypt.hash(input.password, 12);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const created = await client.query(
        `INSERT INTO users (phone, phone_hash, username, password_hash, display_name)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, phone, username, display_name, created_at`,
        [input.phone, phoneHash(input.phone), input.username, passwordHash, input.displayName]
      );
      const user = created.rows[0];
      const refreshToken = createRefreshToken();
      await client.query(
        `INSERT INTO refresh_sessions (user_id, token_hash, expires_at)
         VALUES ($1, $2, $3)`,
        [user.id, hashToken(refreshToken), refreshExpiry()]
      );
      await client.query("COMMIT");
      return res.status(201).json({
        user,
        accessToken: createAccessToken(user),
        refreshToken
      });
    } catch (error) {
      await client.query("ROLLBACK");
      if (error.code === "23505" && error.constraint?.includes("phone")) {
        return res.status(409).json({ error: "PHONE_ALREADY_REGISTERED" });
      }
      if (error.code === "23505" && error.constraint?.includes("username")) {
        return res.status(409).json({ error: "USERNAME_ALREADY_TAKEN" });
      }
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    if (error.name === "ZodError") return res.status(400).json({ error: "VALIDATION_ERROR", details: error.issues });
    next(error);
  }
}

export async function login(req, res, next) {
  try {
    const input = loginSchema.parse(req.body);
    const result = await pool.query(
      `SELECT id, phone, username, display_name, password_hash FROM users WHERE phone = $1`,
      [input.phone]
    );
    const user = result.rows[0];
    const valid = user ? await bcrypt.compare(input.password, user.password_hash) : false;
    if (!valid) return res.status(401).json({ error: "INVALID_CREDENTIALS" });

    const refreshToken = createRefreshToken();
    await pool.query(
      `INSERT INTO refresh_sessions (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [user.id, hashToken(refreshToken), refreshExpiry()]
    );
    return res.json({
      user: { id: user.id, phone: user.phone, username: user.username, display_name: user.display_name },
      accessToken: createAccessToken(user),
      refreshToken
    });
  } catch (error) {
    if (error.name === "ZodError") return res.status(400).json({ error: "VALIDATION_ERROR", details: error.issues });
    next(error);
  }
}

export async function refresh(req, res, next) {
  try {
    const token = z.string().min(20).parse(req.body.refreshToken);
    const tokenHash = hashToken(token);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        `SELECT s.id AS session_id, u.id, u.phone, u.username, u.display_name
         FROM refresh_sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > NOW()
         FOR UPDATE`,
        [tokenHash]
      );
      const user = found.rows[0];
      if (!user) {
        await client.query("ROLLBACK");
        return res.status(401).json({ error: "INVALID_REFRESH_TOKEN" });
      }
      await client.query("UPDATE refresh_sessions SET revoked_at = NOW() WHERE id = $1", [user.session_id]);
      const newRefresh = createRefreshToken();
      await client.query(
        `INSERT INTO refresh_sessions (user_id, token_hash, expires_at)
         VALUES ($1, $2, $3)`,
        [user.id, hashToken(newRefresh), refreshExpiry()]
      );
      await client.query("COMMIT");
      return res.json({
        user: { id: user.id, phone: user.phone, username: user.username, display_name: user.display_name },
        accessToken: createAccessToken(user),
        refreshToken: newRefresh
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    if (error.name === "ZodError") return res.status(400).json({ error: "VALIDATION_ERROR" });
    next(error);
  }
}

export async function logout(req, res, next) {
  try {
    const token = z.string().min(20).parse(req.body.refreshToken);
    await pool.query(
      `UPDATE refresh_sessions SET revoked_at = NOW()
       WHERE user_id = $1 AND token_hash = $2 AND revoked_at IS NULL`,
      [req.user.sub, hashToken(token)]
    );
    return res.status(204).send();
  } catch (error) {
    if (error.name === "ZodError") return res.status(400).json({ error: "VALIDATION_ERROR" });
    next(error);
  }
}

export async function me(req, res, next) {
  try {
    const result = await pool.query(
      `SELECT id, phone, username, display_name, avatar_key, bio, created_at
       FROM users WHERE id = $1`,
      [req.user.sub]
    );
    if (!result.rows[0]) return res.status(404).json({ error: "USER_NOT_FOUND" });
    return res.json({ user: result.rows[0] });
  } catch (error) {
    next(error);
  }
}
