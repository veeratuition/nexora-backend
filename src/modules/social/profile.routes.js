import { Router } from "express";
import { pool } from "../../config/db.js";
import { requireAuth } from "../../middleware/auth.js";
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
// Self-profile endpoint: does not depend on a username cached by the client.
router.get("/me", async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT u.id, u.username, u.display_name, u.avatar_key, u.cover_key,
              u.bio, u.website, u.is_private, u.created_at,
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
      canViewPrivateContent: true
    }});
  } catch (error) { return next(error); }
});
router.put("/:username/follow", followUser);
router.delete("/:username/follow", unfollowUser);
router.post("/:username/block", blockUser);
router.delete("/:username/block", unblockUser);
router.get("/:username/posts", async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT p.id,p.caption,p.created_at,u.username,
        COALESCE((SELECT json_agg(json_build_object('key',pm.storage_key,'type',pm.media_type,'mimeType',pm.mime_type) ORDER BY pm.created_at) FROM post_media pm WHERE pm.post_id=p.id),'[]'::json) AS media
       FROM posts p JOIN users u ON u.id=p.author_id
       WHERE (u.username=$2 OR u.id::text=$2) AND p.deleted_at IS NULL
         AND (p.author_id=$1 OR p.visibility='public' OR EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.following_id=p.author_id))
       ORDER BY p.created_at DESC LIMIT 100`, [req.user.sub, req.params.username.toLowerCase()]);
    return res.json({ posts: result.rows });
  } catch (error) { return next(error); }
});
router.get("/:username", getProfile);

export default router;
