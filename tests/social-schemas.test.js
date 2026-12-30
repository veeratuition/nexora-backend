import test from "node:test";
import assert from "node:assert/strict";
import {
  createCursor,
  parseCursor,
  postCreateSchema,
  profileUpdateSchema,
  reportSchema
} from "../src/modules/social/schemas.js";

test("post validation trims captions and restricts visibility", () => {
  assert.deepEqual(postCreateSchema.parse({ caption: " hello ", visibility: "followers" }), {
    caption: "hello",
    visibility: "followers"
  });
  assert.equal(postCreateSchema.safeParse({ caption: "   " }).success, false);
  assert.equal(postCreateSchema.safeParse({ caption: "Hi", visibility: "private" }).success, false);
});

test("profile updates reject an empty body and invalid handles", () => {
  assert.equal(profileUpdateSchema.safeParse({}).success, false);
  assert.equal(profileUpdateSchema.safeParse({ username: "two words" }).success, false);
  assert.deepEqual(profileUpdateSchema.parse({ username: " My.User " }), { username: "my.user" });
});

test("cursor encoding round-trips a timestamp and UUID and rejects malformed values", () => {
  const row = { created_at: "2026-12-23T11:00:00.000Z", id: "cf1d9045-cfe4-41b3-86aa-529b64efcd44" };
  assert.deepEqual(parseCursor(createCursor(row)), { createdAt: row.created_at, id: row.id });
  assert.equal(parseCursor("not-a-cursor"), undefined);
});

test("reports require a UUID target and a bounded reason", () => {
  const input = {
    targetType: "post",
    targetId: "cf1d9045-cfe4-41b3-86aa-529b64efcd44",
    reason: "This content is harmful"
  };
  assert.equal(reportSchema.safeParse(input).success, true);
  assert.equal(reportSchema.safeParse({ ...input, targetId: "not-an-id" }).success, false);
});
