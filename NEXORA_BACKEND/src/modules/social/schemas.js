import { z } from "zod";

export const postCreateSchema = z.object({
  caption: z.string().trim().min(1).max(2200),
  visibility: z.enum(["public", "followers"]).default("public")
}).strict();

export const postUpdateSchema = z.object({
  caption: z.string().trim().min(1).max(2200)
}).strict();

export const commentCreateSchema = z.object({
  body: z.string().trim().min(1).max(2000),
  parentCommentId: z.string().uuid().optional()
}).strict();

export const profileUpdateSchema = z.object({
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9_.]{3,30}$/).optional(),
  displayName: z.string().trim().min(2).max(60).optional(),
  bio: z.string().trim().max(160).optional(),
  website: z.union([z.literal(""), z.string().url().max(2048)]).optional(),
  isPrivate: z.boolean().optional()
}).strict().refine((value) => Object.keys(value).length > 0, "At least one field is required");

export const followDecisionSchema = z.object({ accept: z.boolean() }).strict();
export const reportSchema = z.object({
  targetType: z.enum(["user", "post", "comment", "story", "reel"]),
  targetId: z.string().uuid(),
  reason: z.string().trim().min(3).max(1000)
}).strict();

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseCursor(value) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.length > 256) return undefined;
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    const separator = decoded.lastIndexOf("|");
    const createdAt = decoded.slice(0, separator);
    const id = decoded.slice(separator + 1);
    if (separator < 0 || !Number.isFinite(Date.parse(createdAt)) || !uuidPattern.test(id)) return undefined;
    return { createdAt: new Date(createdAt).toISOString(), id };
  } catch {
    return undefined;
  }
}

export function createCursor(row) {
  return Buffer.from(`${new Date(row.created_at).toISOString()}|${row.id}`, "utf8").toString("base64url");
}
