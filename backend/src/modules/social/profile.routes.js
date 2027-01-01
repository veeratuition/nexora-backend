import { Router } from "express";
import { pool } from "../../config/db.js";
import { requireAuth } from "../../middleware/auth.js";
import { parseCursor, createCursor } from "./schemas.js";
import {
  blockUser,
  decideFollowRequest,
  followUser,
  getProfile,
  listFollowRequests,
  searchUsers,
  unblockUser,
  unfollowUser,
  updateProfile
} from "./profile.controller.js";

const router = Router();
router.use(requireAuth);
router.get("/search", searchUsers);
router.get("/me/follow-requests", listFollowRequests);
router.patch("/me/follow-requests/:username", decideFollowRequest);
router.patch("/me", updateProfile);
// Attach a completed, authenticated avatar/cover upload to the signed-in profile.
router.post("/me/media", async (req, res, next) => {
  try {
    const key = String(req.body?.mediaId ?? req.body?.key ?? "").trim();
    const field = String(req.body?.field ?? "avatar").trim();
    if (!["avatar", "photo", "cover"].includes(field)) {
      return res.status(400).json({ error: "INVALID_PROFILE_MEDIA_FIELD" });
    }
    if (!key || key.length > 1024 || !key.startsWith(`avatar/${req.user.sub}/`)) {
      return res.status(400).json({ error: "INVALID_PROFILE_MEDIA_KEY" });
    }
    const column = field === "cover" ? "cover_key" : "avatar_key";
    const result = await pool.query(
      `UPDATE users SET ${column}=$2, updated_at=NOW()
       WHERE id=$1
       RETURNING id, username, display_name, avatar_key, cover_key, bio, website, is_private`,
      [req.user.sub, key]
    );
    if (!result.rowCount) return res.status(404).json({ error: "PROFILE_NOT_FOUND" });
    const row = result.rows[0];
    const base = (process.env.MEDIA_PUBLIC_BASE_URL || "").trim().replace(/\/$/, "");
    const mediaUrl = (value) => value && base
      ? `${base}/${String(value).split("/").map(encodeURIComponent).join("/")}` : null;
    return res.json({ profile: { ...row, displayName: row.display_name,
      avatarKey: row.avatar_key, coverKey: row.cover_key,
      avatarUrl: mediaUrl(row.avatar_key), photoUrl: mediaUrl(row.avatar_key),
      coverUrl: mediaUrl(row.cover_key) } });
  } catch (error) { return next(error); }
});
// Self-profile endpoint: does not depend on a username cached by the client.
router.get("/me", async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT u.id, u.username, u.display_name, u.avatar_key, u.cover_key,
              u.bio, u.website, u.is_private, u.created_at,
              (SELECT up.last_seen_at FROM user_presence up WHERE up.user_id=u.id) AS last_seen_at,
              (SELECT (up.updated_at > NOW() - INTERVAL '75 seconds') FROM user_presence up WHERE up.user_id=u.id) AS is_online,
              (SELECT COUNT(*)::int FROM follows f WHERE f.following_id=u.id) AS followers_count,
              (SELECT COUNT(*)::int FROM follows f WHERE f.follower_id=u.id) AS following_count,
              (SELECT COUNT(*)::int FROM posts p WHERE p.author_id=u.id AND p.deleted_at IS NULL) AS posts_count,
              FALSE AS is_following, NULL::text AS follow_request_status
       FROM users u WHERE u.id=$1`,
      [req.user.sub]
    );
    if (!result.rows[0]) return res.status(404).json({ error: "PROFILE_NOT_FOUND" });
    const row = result.rows[0];
    const publicBase = (process.env.MEDIA_PUBLIC_BASE_URL || "").replace(/\/$/, "");
    const mediaUrl = (key) => key && publicBase
      ? `${publicBase}/${String(key).split("/").map(encodeURIComponent).join("/")}`
      : null;
    return res.json({ profile: {
      ...row,
      displayName: row.display_name,
      avatarKey: row.avatar_key,
      coverKey: row.cover_key,
      avatarUrl: mediaUrl(row.avatar_key),
      photoUrl: mediaUrl(row.avatar_key),
      coverUrl: mediaUrl(row.cover_key),
      isPrivate: row.is_private,
      followersCount: row.followers_count,
      followingCount: row.following_count,
      postCount: row.posts_count,
      isFollowing: false,
      followRequested: false,
      canViewPrivateContent: true,
      presence: { online: row.is_online === true, lastSeenAt: row.last_seen_at ?? null }
    }});
  } catch (error) { return next(error); }
});
router.put("/:username/follow", followUser);
router.delete("/:username/follow", unfollowUser);
router.post("/:username/block", blockUser);
router.delete("/:username/block", unblockUser);
// Cursor-paginated profile content endpoint used by Flutter ApiPageList.
// Supports the current /users/:id/posts contract and legacy /profiles/:id/posts.
async function listProfileContent(req, res, next) {
  try {
    const identifier = String(req.params.userId ?? req.params.username ?? '').trim().replace(/^@/, '');
    const type = req.query.type === 'reel' ? 'reel' : 'post';
    const limit = Math.min(50, Math.max(1, Number.parseInt(String(req.query.limit ?? '20'), 10) || 20));
    const cursor = parseCursor(req.query.cursor);
    if (cursor === undefined) return res.status(400).json({ error: 'INVALID_CURSOR' });
    const owner = await pool.query('SELECT id FROM users WHERE id::text=$1 OR LOWER(username)=LOWER($1) LIMIT 1', [identifier]);
    if (!owner.rowCount) return res.status(404).json({ error: 'PROFILE_NOT_FOUND' });
    const ownerId = owner.rows[0].id;
    const allowed = await pool.query(
      `SELECT 1 FROM users u WHERE u.id=$1 AND (u.id=$2 OR NOT u.is_private OR EXISTS(
         SELECT 1 FROM follows f WHERE f.follower_id=$2 AND f.following_id=u.id))`,
      [ownerId, req.user.sub]);
    if (!allowed.rowCount) return res.status(403).json({ error: 'PROFILE_PRIVATE' });
    let rows;
    if (type === 'reel') {
      const result = await pool.query(
        `SELECT r.id,r.author_id,r.caption,r.media_key,r.thumbnail_key,r.created_at,
                u.username,u.display_name,u.avatar_key,
                (SELECT COUNT(*)::int FROM reel_likes l WHERE l.reel_id=r.id) AS likes_count,
                (SELECT COUNT(*)::int FROM reel_comments c WHERE c.reel_id=r.id AND c.deleted_at IS NULL) AS comments_count
         FROM reels r JOIN users u ON u.id=r.author_id
         WHERE r.author_id=$1 AND r.deleted_at IS NULL AND r.processing_status='ready'
           AND ($2::timestamptz IS NULL OR (r.created_at,r.id)<($2::timestamptz,$3::uuid))
         ORDER BY r.created_at DESC,r.id DESC LIMIT $4`,
        [ownerId, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1]);
      rows = result.rows.map((r) => ({ ...r, authorId:r.author_id,
        author:{id:r.author_id,username:r.username,displayName:r.display_name,avatarKey:r.avatar_key},
        media:[{key:r.media_key,type:'video',mimeType:'video/mp4'}], mediaKey:r.media_key,
        thumbnailKey:r.thumbnail_key, likeCount:r.likes_count, commentCount:r.comments_count,
        createdAt:r.created_at }));
    } else {
      const result = await pool.query(
        `SELECT p.id,p.author_id,p.caption,p.visibility,p.created_at,p.updated_at,
                u.username,u.display_name,u.avatar_key,
                (SELECT COUNT(*)::int FROM post_likes l WHERE l.post_id=p.id) AS likes_count,
                (SELECT COUNT(*)::int FROM comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) AS comments_count,
                EXISTS(SELECT 1 FROM post_likes l WHERE l.post_id=p.id AND l.user_id=$2) AS is_liked,
                EXISTS(SELECT 1 FROM saved_posts s WHERE s.post_id=p.id AND s.user_id=$2) AS is_saved,
                COALESCE((SELECT json_agg(json_build_object('key',pm.storage_key,'type',pm.media_type,'mimeType',pm.mime_type) ORDER BY pm.created_at)
                          FROM post_media pm WHERE pm.post_id=p.id),'[]'::json) AS media
         FROM posts p JOIN users u ON u.id=p.author_id
         WHERE p.author_id=$1 AND p.deleted_at IS NULL
           AND ($3::timestamptz IS NULL OR (p.created_at,p.id)<($3::timestamptz,$4::uuid))
         ORDER BY p.created_at DESC,p.id DESC LIMIT $5`,
        [ownerId, req.user.sub, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1]);
      rows = result.rows.map((r) => ({ ...r, authorId:r.author_id,
        author:{id:r.author_id,username:r.username,displayName:r.display_name,avatarKey:r.avatar_key},
        media:(r.media ?? []).map((m) => { const base=(process.env.MEDIA_PUBLIC_BASE_URL||'').replace(/\/$/,''); const url=/^https?:\/\//i.test(m.key)?m.key:(base?`${base}/${String(m.key).split('/').map(encodeURIComponent).join('/')}`:null); return {...m,id:m.key,url,playbackUrl:url,downloadUrl:url}; }),
        likeCount:r.likes_count,commentCount:r.comments_count,likedByMe:r.is_liked,savedByMe:r.is_saved,
        createdAt:r.created_at,updatedAt:r.updated_at }));
    }
    const hasMore = rows.length > limit;
    if (hasMore) rows = rows.slice(0, limit);
    const last = rows[rows.length - 1];
    return res.json({ items: rows, nextCursor: hasMore && last ? createCursor({ created_at:last.created_at, id:last.id }) : null });
  } catch (error) { return next(error); }
}
router.get('/users/:userId/posts', listProfileContent);
router.get('/:username/posts', listProfileContent);
router.get("/:username", getProfile);

export default router;
