import jwt from "jsonwebtoken";
import crypto from "node:crypto";

export function createAccessToken(user) {
  return jwt.sign(
    { sub: user.id, phone: user.phone },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: process.env.ACCESS_TOKEN_TTL || "15m", issuer: "nexora-api", audience: "nexora-app" }
  );
}

export function createRefreshToken() {
  return crypto.randomBytes(48).toString("base64url");
}

export function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}
