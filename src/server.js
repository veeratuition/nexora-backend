import "dotenv/config";
import http from "node:http";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import jwt from "jsonwebtoken";
import { Server } from "socket.io";
import authRoutes from "./routes/auth.routes.js";
import profileRoutes from "./modules/social/profile.routes.js";
import postRoutes from "./modules/social/post.routes.js";
import storyRoutes from "./modules/social/story.routes.js";
import messagingRoutes from "./modules/messaging/routes.js";
import mediaRoutes from "./modules/media/routes.js";
import notificationRoutes from "./modules/notifications/routes.js";
import groupRoutes from "./modules/messaging/group.routes.js";
import privacyRoutes from "./modules/privacy/routes.js";
import contactsRoutes from "./modules/contacts/routes.js";
import { checkDatabase, migrateDatabase, pool } from "./config/db.js";

const required = ["DATABASE_URL", "JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET", "CONTACT_MATCH_SECRET"];

for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

if (
  process.env.JWT_ACCESS_SECRET.length < 32 ||
  process.env.JWT_REFRESH_SECRET.length < 32 ||
  Buffer.byteLength(process.env.CONTACT_MATCH_SECRET, "utf8") < 32
) {
  console.error("JWT secrets and CONTACT_MATCH_SECRET must each be at least 32 bytes.");
  process.exit(1);
}

const app = express();

// Render reverse proxy configuration.
// Trust only the immediate proxy instead of trusting arbitrary forwarded headers.
app.set("trust proxy", 1);

const server = http.createServer(app);

const allowedOrigins = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((v) => v.trim())
  .filter(Boolean);

app.disable("x-powered-by");

app.use(helmet());

app.use(cors({
  origin: allowedOrigins.length ? allowedOrigins : false
}));

app.use(express.json({ limit: "1mb" }));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Math.max(300, Number(process.env.API_RATE_LIMIT || 1200)),
  standardHeaders: "draft-7",
  legacyHeaders: false
});

app.use("/api/auth", authLimiter, authRoutes);
app.use("/api/profiles", apiLimiter, profileRoutes);
app.use("/api/posts", apiLimiter, postRoutes);
app.use("/api/stories", apiLimiter, storyRoutes);
app.use("/api/messaging", apiLimiter, messagingRoutes);
app.use("/api/media", apiLimiter, mediaRoutes);
app.use("/api/notifications", apiLimiter, notificationRoutes);
app.use("/api/groups", apiLimiter, groupRoutes);
app.use("/api/privacy", apiLimiter, privacyRoutes);
app.use("/api/contacts", apiLimiter, contactsRoutes);

// Liveness must not touch PostgreSQL: platform probes can confirm the process
// is alive even during a brief database/network interruption.
app.get("/health/live", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ status: "ok", service: "nexora-api" });
});

app.get("/health/ready", async (_req, res) => {
  try {
    await checkDatabase();
    res.set("Cache-Control", "no-store");
    res.json({ status: "ready", service: "nexora-api", database: "connected" });
  } catch (error) {
    console.error("Readiness check database failure:", error.message);
    res.status(503).json({ status: "not_ready", service: "nexora-api", database: "unavailable" });
  }
});

// Backward-compatible health endpoint used by existing deployments.
app.get("/health", async (_req, res) => {
  try {
    await checkDatabase();
    res.set("Cache-Control", "no-store");
    res.json({ status: "ok", service: "nexora-api", database: "connected" });
  } catch (error) {
    console.error("Health check database failure:", error.message);
    res.status(503).json({ status: "degraded", service: "nexora-api", database: "unavailable" });
  }
});

app.use((error, _req, res, _next) => {
  console.error(error);

  res.status(500).json({
    error: "INTERNAL_SERVER_ERROR"
  });
});

const io = new Server(server, {
  cors: {
    origin: allowedOrigins.length ? allowedOrigins : false
  },
  transports: ["websocket", "polling"],
  pingInterval: 25_000,
  pingTimeout: 20_000,
  connectTimeout: 15_000,
  maxHttpBufferSize: 1e6,
});

app.set('io', io);

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (typeof token !== "string") return next(new Error("AUTH_REQUIRED"));
  try {
    const user = jwt.verify(token, process.env.JWT_ACCESS_SECRET, {
      issuer: "nexora-api",
      audience: "nexora-app"
    });
    socket.data.userId = user.sub;
    return next();
  } catch {
    return next(new Error("INVALID_OR_EXPIRED_TOKEN"));
  }
});

async function registerPresenceSocket(userId, socketId) {
  const client = await pool.connect();
  let becameOnline = false;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [userId]);
    const before = await client.query('SELECT COUNT(*)::int AS count FROM user_presence_sessions WHERE user_id=$1 AND last_heartbeat_at > NOW() - INTERVAL \'75 seconds\'', [userId]);
    await client.query(
      `INSERT INTO user_presence_sessions(socket_id,user_id,last_heartbeat_at)
       VALUES($1,$2,NOW()) ON CONFLICT(socket_id) DO UPDATE SET user_id=EXCLUDED.user_id,last_heartbeat_at=NOW()`,
      [socketId, userId],
    );
    await client.query(
      `INSERT INTO user_presence(user_id,last_seen_at,updated_at) VALUES($1,NOW(),NOW())
       ON CONFLICT(user_id) DO UPDATE SET updated_at=NOW()`, [userId],
    );
    becameOnline = before.rows[0].count === 0;
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
  if (becameOnline) io.emit('presence:changed', { userId, uid: userId, online: true, lastSeenAt: null });
}

async function unregisterPresenceSocket(userId, socketId) {
  const client = await pool.connect();
  let becameOffline = false;
  let lastSeenAt = null;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [userId]);
    await client.query('DELETE FROM user_presence_sessions WHERE socket_id=$1 AND user_id=$2', [socketId, userId]);
    const remaining = await client.query(
      `SELECT COUNT(*)::int AS count FROM user_presence_sessions
       WHERE user_id=$1 AND last_heartbeat_at > NOW() - INTERVAL '75 seconds'`, [userId]);
    if (remaining.rows[0].count === 0) {
      const saved = await client.query(
        `INSERT INTO user_presence(user_id,last_seen_at,updated_at) VALUES($1,NOW(),NOW())
         ON CONFLICT(user_id) DO UPDATE SET last_seen_at=NOW(),updated_at=NOW() - INTERVAL '76 seconds'
         RETURNING last_seen_at`, [userId]);
      lastSeenAt = saved.rows[0]?.last_seen_at?.toISOString?.() ?? null;
      becameOffline = true;
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
  if (becameOffline) io.emit('presence:changed', { userId, uid: userId, online: false, lastSeenAt });
}

io.on("connection", (socket) => {
  socket.join(`user:${socket.data.userId}`);
  const userId = socket.data.userId;
  socket.data.presenceActive = true;
  socket.data.presenceRegistration = registerPresenceSocket(userId, socket.id);
  socket.data.presenceRegistration.catch((error) => console.error('Presence connect update failed:', error.message));
  socket.on('presence:heartbeat', () => {
    if (!socket.data.presenceActive) return;
    void pool.query(
      `UPDATE user_presence_sessions SET last_heartbeat_at=NOW() WHERE socket_id=$1 AND user_id=$2`,
      [socket.id, userId],
    ).then(() => pool.query('UPDATE user_presence SET updated_at=NOW() WHERE user_id=$1', [userId]))
      .catch((error) => console.error('Presence heartbeat update failed:', error.message));
  });
  socket.on('presence:set', ({ active } = {}) => {
    if (active === true && !socket.data.presenceActive) {
      socket.data.presenceActive = true;
      socket.data.presenceRegistration = registerPresenceSocket(userId, socket.id);
      socket.data.presenceRegistration.catch((error) => console.error('Presence resume update failed:', error.message));
    } else if (active === false && socket.data.presenceActive) {
      socket.data.presenceActive = false;
      void Promise.resolve(socket.data.presenceRegistration)
        .then(() => unregisterPresenceSocket(userId, socket.id))
        .catch((error) => console.error('Presence background update failed:', error.message));
    }
  });
  socket.on("conversation:join", async ({ conversationId } = {}) => {
    if (typeof conversationId !== "string" || conversationId.length > 100) return;
    try {
      const member = await pool.query(
        "SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2",
        [conversationId, socket.data.userId],
      );
      if (member.rowCount) socket.join(`conversation:${conversationId}`);
    } catch (error) {
      console.error("Conversation room authorization failed:", error.message);
    }
  });
  socket.on("conversation:leave", ({ conversationId } = {}) => {
    if (typeof conversationId === "string") socket.leave(`conversation:${conversationId}`);
  });
  socket.on("typing:start", async ({ conversationId } = {}) => {
    if (typeof conversationId !== "string") return;
    try {
      const member = await pool.query(
        "SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2",
        [conversationId, socket.data.userId],
      );
      if (member.rowCount) {
        const payload = { conversationId, userId: socket.data.userId, uid: socket.data.userId, typing: true };
        socket.to(`conversation:${conversationId}`).emit("typing:update", payload);
        socket.to(`conversation:${conversationId}`).emit("typing:changed", payload);
      }
    } catch (error) { console.error("Typing authorization failed:", error.message); }
  });
  socket.on("typing:stop", async ({ conversationId } = {}) => {
    if (typeof conversationId !== "string") return;
    try {
      const member = await pool.query(
        "SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2",
        [conversationId, socket.data.userId],
      );
      if (member.rowCount) {
        const payload = { conversationId, userId: socket.data.userId, uid: socket.data.userId, typing: false };
        socket.to(`conversation:${conversationId}`).emit("typing:update", payload);
        socket.to(`conversation:${conversationId}`).emit("typing:changed", payload);
      }
    } catch (error) { console.error("Typing authorization failed:", error.message); }
  });
  socket.on("message:delivered", async ({ conversationId, messageId } = {}) => {
    if (typeof conversationId !== "string" || typeof messageId !== "string") return;
    try {
      const result = await pool.query(
        `UPDATE message_receipts mr SET delivered_at=COALESCE(mr.delivered_at,NOW())
         FROM messages m WHERE mr.message_id=m.id AND m.id=$1 AND m.conversation_id=$2
           AND mr.user_id=$3 AND m.sender_id<>$3 RETURNING m.sender_id`,
        [messageId, conversationId, socket.data.userId],
      );
      if (result.rowCount) io.to(`user:${result.rows[0].sender_id}`).emit("message:receipt", {
        conversationId, messageId, userId: socket.data.userId, status: "delivered",
      });
    } catch (error) { console.error("Delivery receipt update failed:", error.message); }
  });
  socket.on("call:heartbeat", async ({ callId } = {}) => {
    if (typeof callId !== "string") return;
    try {
      await pool.query(
        `UPDATE call_sessions SET last_heartbeat_at=NOW()
         WHERE id=$1 AND status='accepted' AND (caller_id=$2 OR callee_id=$2)`,
        [callId, socket.data.userId],
      );
    } catch (error) { console.error("Call heartbeat update failed:", error.message); }
  });
  socket.on("call:signal", async ({ toUserId, callId, signal, kind } = {}) => {
    if (typeof toUserId !== "string" || typeof callId !== "string" || !signal || !["offer", "answer", "ice", "hangup"].includes(kind)) return;
    try {
      const allowed = await pool.query(
        `SELECT conversation_id FROM call_sessions WHERE id=$1 AND status IN ('ringing','accepted') AND
         ((caller_id=$2 AND callee_id=$3) OR (caller_id=$3 AND callee_id=$2))`,
        [callId, socket.data.userId, toUserId]
      );
      if (!allowed.rowCount) return;
      io.to(`user:${toUserId}`).emit("call:signal", {
        fromUserId: socket.data.userId,
        callerId: socket.data.userId,
        conversationId: allowed.rows[0].conversation_id,
        callId,
        signal,
        kind,
      });
    } catch (error) { console.error("Call signalling authorization failed:", error.message); }
  });
  socket.emit("system:connected", { connected: true });
  socket.on('disconnect', () => {
    if (socket.data.presenceActive) {
      socket.data.presenceActive = false;
      void Promise.resolve(socket.data.presenceRegistration)
        .then(() => unregisterPresenceSocket(userId, socket.id))
        .catch((error) => console.error('Presence disconnect update failed:', error.message));
    }
  });
});

// Recover abandoned call records after clients lose power or network access.
// A connected client refreshes last_heartbeat_at every 30 seconds.
const presenceJanitor = setInterval(async () => {
  try {
    const expired = await pool.query(
      `DELETE FROM user_presence_sessions
       WHERE last_heartbeat_at < NOW() - INTERVAL '75 seconds'
       RETURNING user_id`,
    );
    const userIds = [...new Set(expired.rows.map((row) => row.user_id))];
    for (const userId of userIds) {
      const active = await pool.query(
        `SELECT 1 FROM user_presence_sessions
         WHERE user_id=$1 AND last_heartbeat_at > NOW() - INTERVAL '75 seconds' LIMIT 1`, [userId]);
      if (active.rowCount) continue;
      const saved = await pool.query(
        `UPDATE user_presence SET last_seen_at=NOW(),updated_at=NOW() - INTERVAL '76 seconds'
         WHERE user_id=$1 AND updated_at < NOW() - INTERVAL '75 seconds'
         RETURNING last_seen_at`, [userId]);
      if (saved.rowCount) io.emit('presence:changed', {
        userId, uid: userId, online: false,
        lastSeenAt: saved.rows[0].last_seen_at?.toISOString?.() ?? null,
      });
    }
  } catch (error) { console.error('Presence expiry job failed:', error.message); }
}, 30_000);
presenceJanitor.unref?.();

const callJanitor = setInterval(async () => {
  try {
    const stale = await pool.query(
      `UPDATE call_sessions
       SET status=CASE WHEN status='ringing' THEN 'missed' ELSE 'ended' END, ended_at=COALESCE(ended_at,NOW())
       WHERE (status='ringing' AND started_at < NOW() - INTERVAL '60 seconds')
          OR (status='accepted' AND COALESCE(last_heartbeat_at, answered_at, started_at) < NOW() - INTERVAL '120 seconds')
       RETURNING id, caller_id, callee_id, status`,
    );
    for (const call of stale.rows) {
      const event = { callId: call.id, status: call.status, byUserId: null, reason: 'heartbeat_timeout' };
      io.to(`user:${call.caller_id}`).emit('call:ended', event);
      io.to(`user:${call.callee_id}`).emit('call:ended', event);
    }
  } catch (error) { console.error('Call cleanup job failed:', error.message); }
}, 30_000);
callJanitor.unref?.();

const port = Number(process.env.PORT || 3000);

// Apply and verify the PostgreSQL schema before accepting API requests.
try {
  await migrateDatabase();
  await checkDatabase();
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;
  server.listen(port, () => {
    console.log(`NEXORA API listening on ${port}`);
  });
} catch (error) {
  console.error("NEXORA startup failed: database migration/verification error:", error);
  await pool.end();
  process.exit(1);
}

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`NEXORA API received ${signal}; shutting down`);
  io.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
