import test from "node:test";
import assert from "node:assert/strict";
import { loginSchema, registerSchema } from "../src/modules/auth/schemas.js";

const validRegistration = {
  phone: "+919876543210",
  username: "Nexora.User_1",
  password: "correct-horse-battery-staple",
  confirmPassword: "correct-horse-battery-staple",
  displayName: "Nexora User"
};

test("registration trims phone and display name and canonicalizes username", () => {
  const result = registerSchema.parse({
    ...validRegistration,
    phone: " +919876543210 ",
    username: " Nexora.User_1 ",
    displayName: " Nexora User "
  });
  assert.equal(result.phone, "+919876543210");
  assert.equal(result.username, "nexora.user_1");
  assert.equal(result.displayName, "Nexora User");
});

test("registration rejects a mismatched password confirmation", () => {
  const result = registerSchema.safeParse({ ...validRegistration, confirmPassword: "different-password" });
  assert.equal(result.success, false);
  assert.ok(result.error.issues.some((issue) => issue.path[0] === "confirmPassword"));
});

test("registration rejects invalid phone numbers and usernames", () => {
  assert.equal(registerSchema.safeParse({ ...validRegistration, phone: "12345678" }).success, false);
  assert.equal(registerSchema.safeParse({ ...validRegistration, username: "not valid" }).success, false);
  assert.equal(registerSchema.safeParse({ ...validRegistration, username: "ab" }).success, false);
});

test("registration rejects bcrypt inputs exceeding 72 UTF-8 bytes", () => {
  const longUtf8Password = "é".repeat(37);
  const result = registerSchema.safeParse({
    ...validRegistration,
    password: longUtf8Password,
    confirmPassword: longUtf8Password
  });
  assert.equal(result.success, false);
});

test("login accepts an international phone and non-empty password", () => {
  assert.equal(loginSchema.safeParse({ phone: "+919876543210", password: "long-password" }).success, true);
  assert.equal(loginSchema.safeParse({ phone: "+919876543210", password: "short" }).success, false);
  assert.equal(loginSchema.safeParse({ phone: "+919876543210", password: "é".repeat(37) }).success, false);
});
