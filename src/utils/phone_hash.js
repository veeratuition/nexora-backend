import { createHmac } from "node:crypto";

/** Normalize a validated phone number to E.164-like form used by NEXORA. */
export function normalizePhone(phone) {
  const value = String(phone ?? "").replace(/[\s()-]/g, "");
  if (!/^\+?[1-9]\d{7,14}$/.test(value)) {
    throw new TypeError("Invalid phone number");
  }
  return value.startsWith("+") ? value : `+${value}`;
}

export function phoneHash(phone, secret = process.env.CONTACT_MATCH_SECRET) {
  if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("CONTACT_MATCH_SECRET must be configured with at least 32 bytes");
  }
  return createHmac("sha256", secret).update(normalizePhone(phone)).digest("hex");
}
