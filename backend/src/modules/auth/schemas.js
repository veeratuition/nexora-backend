import { z } from "zod";

const phoneSchema = z.string().trim().regex(/^\+[1-9]\d{7,14}$/, "Use international format, e.g. +919876543210");
const passwordSchema = z.string().min(10).max(72).refine(
  (value) => Buffer.byteLength(value, "utf8") <= 72,
  "Password must be at most 72 UTF-8 bytes"
);

export const registerSchema = z.object({
  phone: phoneSchema,
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9_.]{3,30}$/),
  password: passwordSchema,
  confirmPassword: z.string(),
  displayName: z.string().trim().min(2).max(60)
}).superRefine((input, context) => {
  if (input.password !== input.confirmPassword) {
    context.addIssue({ code: "custom", path: ["confirmPassword"], message: "Passwords do not match" });
  }
});

export const loginSchema = z.object({
  phone: phoneSchema,
  password: passwordSchema
});

