import "dotenv/config";
import http from "node:http";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { Server } from "socket.io";
import authRoutes from "./routes/auth.routes.js";
import { checkDatabase, migrateDatabase, pool } from "./config/db.js";

const required = ["DATABASE_URL", "JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET"];

for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

if (
  process.env.JWT_ACCESS_SECRET.length < 32 ||
  process.env.JWT_REFRESH_SECRET.length < 32
) {
  console.error("JWT secrets must each be at least 32 characters.");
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

app.use("/api/auth", authLimiter, authRoutes);

app.get("/health", async (_req, res) => {
  try {
    await checkDatabase();

    res.json({
      status: "ok",
      service: "nexora-api",
      database: "connected"
    });
  } catch (error) {
    console.error("Health check database failure:", error.message);

    res.status(503).json({
      status: "degraded",
      service: "nexora-api",
      database: "unavailable"
    });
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
  transports: ["websocket", "polling"]
});

io.on("connection", (socket) => {
  socket.emit("system:connected", {
    connected: true
  });
});

const port = Number(process.env.PORT || 3000);

// Apply and verify the PostgreSQL schema before accepting API requests.
try {
  await migrateDatabase();
  await checkDatabase();
  server.listen(port, () => {
    console.log(`NEXORA API listening on ${port}`);
  });
} catch (error) {
  console.error("NEXORA startup failed: database migration/verification error:", error);
  await pool.end();
  process.exit(1);
}