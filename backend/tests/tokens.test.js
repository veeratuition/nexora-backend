import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { createAccessToken, createRefreshToken, hashToken } from "../src/utils/tokens.js";

test("refresh tokens are random and stored as one-way hashes", () => {
  const first = createRefreshToken();
  const second = createRefreshToken();
  assert.notEqual(first, second);
  assert.equal(hashToken(first).length, 64);
  assert.notEqual(hashToken(first), first);
});

test("access tokens carry the expected issuer, audience, and subject", () => {
  process.env.JWT_ACCESS_SECRET = "test-only-access-secret-that-is-long-enough";
  const token = createAccessToken({ id: "user-id", phone: "+919876543210" });
  const payload = jwt.verify(token, process.env.JWT_ACCESS_SECRET, {
    issuer: "nexora-api",
    audience: "nexora-app"
  });
  assert.equal(payload.sub, "user-id");
  assert.equal(payload.phone, "+919876543210");
});
