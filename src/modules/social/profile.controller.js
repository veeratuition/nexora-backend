import { pool } from "../../config/db.js";
import { followDecisionSchema, profileUpdateSchema } from "./schemas.js";

export async function getProfile(req, res, next) {
  try {
    // The identifier can come from older app builds (UUID), the current
    // Explore screen (username), or a pasted @username. Normalize it once.
    const identifier = String(req.params.username ?? "")
      .trim()
      .replace(/^@/, "");
    if (!identifier || identifier.length > 100) {
      return res.status(400).json({ error: "INVALID_PROFILE_IDENTIFIER" });
    }

    const result = await pool.query(
      `SELECT u.id, u.username, u.display_name, u.avatar_key, u.cover_key,
              u.bio, u.website, u.is_private, u.created_at,
              (SELECT up.last_seen_at FROM user_presence up WHERE up.user_id=u.id) AS last_seen_at,
              (SELECT (up.updated_at > NOW() - INTERVAL '75 seconds') FROM user_presence up WHERE up.user_id=u.id) AS is_online,
              (SELECT COUNT(*)::int FROM follows f WHERE f.following_id = u.id) AS followers_count,
              (SELECT COUNT(*)::int FROM follows f WHERE f.follower_id = u.id) AS following_count,
              (SELECT COUNT(*)::int FROM posts p WHERE p.author_id = u.id AND p.deleted_at IS NULL) AS posts_count,
              EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = u.id) AS is_following,
              (SELECT r.status FROM follow_requests r WHERE r.requester_id = $1 AND r.target_id = u.id) AS follow_request_status
       FROM users u
       WHERE (LOWER(u.username) = LOWER($2) OR u.id::text = $2)
         AND (u.id = $1 OR NOT EXISTS (
           SELECT 1 FROM blocked_users b
           WHERE (b.blocker_id = $1 AND b.blocked_user_id = u.id)
              OR (b.blocker_id = u.id AND b.blocked_user_id = $1)
         ))
       LIMIT 1`,
      [req.user.sub, identifier]
    );
    if (!result.rows[0]) return res.status(404).json({ error: "PROFILE_NOT_FOUND" });

    const row = result.rows[0];
    const publicBase = (process.env.MEDIA_PUBLIC_BASE_URL || "").replace(/\/$/, "");
    const mediaUrl = (key) => {
      if (!key) return null;
      if (/^https?:\/\//i.test(String(key))) return String(key);
      return publicBase
        ? `${publicBase}/${String(key).split("/").map(encodeURIComponent).join("/")}`
        : null;
    };
    const profile = {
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
      isFollowing: row.is_following,
      followRequested: row.follow_request_status === "pending",
      canViewPrivateContent: !row.is_private || row.is_following || row.id === req.user.sub,
      presence: { online: row.is_online === true, lastSeenAt: row.last_seen_at ?? null }
    };
    return res.json({ profile });
  } catch (error) {
    return next(error);
  }
}

export async function updateProfile(req, res, next) {
  try {
    const input = profileUpdateSchema.parse(req.body);
    const result = await pool.query(
      `UPDATE users SET
         username = COALESCE($2, username),
         display_name = COALESCE($3, display_name),
         bio = COALESCE($4, bio),
         website = CASE WHEN $5::boolean THEN NULLIF($6, '') ELSE website END,
         is_private = COALESCE($7, is_private),
         updated_at = NOW()
       WHERE id = $1
       RETURNING id, username, display_name, avatar_key, cover_key, bio, website, is_private, created_at`,
      [
        req.user.sub,
        input.username ?? null,
        input.displayName ?? null,
        input.bio ?? null,
        Object.hasOwn(input, "website"),
        input.website ?? null,
        input.isPrivate ?? null
      ]
    );
    return res.json({ profile: result.rows[0] });
  } catch (error) {
    if (error.code === "23505" && error.constraint?.includes("username")) {
      return res.status(409).json({ error: "USERNAME_ALREADY_TAKEN" });
    }
    if (error.name === "ZodError") return res.status(400).json({ error: "VALIDATION_ERROR", details: error.issues });
    return next(error);
  }
}

export async function searchUsers(req, res, next) {
  try {
    const query = (req.query.q ?? "").toString().trim().toLowerCase();
    if (query.length < 2) return res.json({ users: [] });
    const result = await pool.query(
      `SELECT u.id, u.username, u.display_name, u.display_name AS "displayName", u.avatar_key, u.avatar_key AS "photoUrl", u.is_private,
              EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = u.id) AS is_following
       FROM users u
       WHERE u.id <> $1
         AND (u.username ILIKE $2 OR u.display_name ILIKE $2)
         AND NOT EXISTS (
           SELECT 1 FROM blocked_users b
           WHERE (b.blocker_id = $1 AND b.blocked_user_id = u.id)
              OR (b.blocker_id = u.id AND b.blocked_user_id = $1)
         )
       ORDER BY u.username ASC
       LIMIT 20`,
      [req.user.sub, `%${query.replace(/[\\%_]/g, "\\$&")}%`]
    );
    return res.json({ users: result.rows });
  } catch (error) {
    return next(error);
  }
}

export async function followUser(req, res, next) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const targetResult = await client.query(
      "SELECT id, is_private FROM users WHERE username = $1 OR id::text = $1 FOR UPDATE",
      [req.params.username.toLowerCase()]
    );
    const target = targetResult.rows[0];
    if (!target) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "USER_NOT_FOUND" });
    }
    if (target.id === req.user.sub) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "CANNOT_FOLLOW_SELF" });
    }
    const blocked = await client.query(
      `SELECT 1 FROM blocked_users
       WHERE (blocker_id = $1 AND blocked_user_id = $2)
          OR (blocker_id = $2 AND blocked_user_id = $1)`,
      [req.user.sub, target.id]
    );
    if (blocked.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "USER_NOT_FOUND" });
    }
    const alreadyFollowing = await client.query(
      "SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2",
      [req.user.sub, target.id]
    );
    if (alreadyFollowing.rowCount) {
      await client.query("COMMIT");
      return res.json({ status: "following" });
    }

    if (target.is_private) {
      await client.query(
        `INSERT INTO follow_requests (requester_id, target_id, status, created_at, updated_at)
         VALUES ($1, $2, 'pending', NOW(), NOW())
         ON CONFLICT (requester_id, target_id) DO UPDATE
           SET status = 'pending', created_at = NOW(), updated_at = NOW()
           WHERE follow_requests.status = 'declined'`,
        [req.user.sub, target.id]
      );
      const request = await client.query(
        "SELECT status FROM follow_requests WHERE requester_id = $1 AND target_id = $2",
        [req.user.sub, target.id]
      );
      await client.query("COMMIT");
      return res.status(request.rows[0].status === "pending" ? 202 : 200).json({ status: request.rows[0].status });
    }

    await client.query(
      "INSERT INTO follows (follower_id, following_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [req.user.sub, target.id]
    );
    await client.query("DELETE FROM follow_requests WHERE requester_id = $1 AND target_id = $2", [req.user.sub, target.id]);
    await client.query("COMMIT");
    return res.json({ status: "following" });
  } catch (error) {
    await client.query("ROLLBACK");
    return next(error);
  } finally {
    client.release();
  }
}

export async function unfollowUser(req, res, next) {
  try {
    const target = await pool.query("SELECT id FROM users WHERE username = $1 OR id::text = $1", [req.params.username.toLowerCase()]);
    if (!target.rows[0]) return res.status(404).json({ error: "USER_NOT_FOUND" });
    await pool.query("DELETE FROM follows WHERE follower_id = $1 AND following_id = $2", [req.user.sub, target.rows[0].id]);
    await pool.query("DELETE FROM follow_requests WHERE requester_id = $1 AND target_id = $2", [req.user.sub, target.rows[0].id]);
    return res.status(204).send();
  } catch (error) {
    return next(error);
  }
}

export async function listFollowRequests(req, res, next) {
  try {
    const result = await pool.query(
      `SELECT u.id, u.username, u.display_name, u.avatar_key, r.created_at
       FROM follow_requests r JOIN users u ON u.id = r.requester_id
       WHERE r.target_id = $1 AND r.status = 'pending'
       ORDER BY r.created_at DESC LIMIT 100`,
      [req.user.sub]
    );
    return res.json({ requests: result.rows });
  } catch (error) {
    return next(error);
  }
}

export async function decideFollowRequest(req, res, next) {
  const client = await pool.connect();
  try {
    const decision = followDecisionSchema.parse(req.body);
    await client.query("BEGIN");
    const updated = await client.query(
      `UPDATE follow_requests r SET status = $3, updated_at = NOW()
       FROM users u
       WHERE r.requester_id = u.id
         AND r.target_id = $1 AND (u.username = $2 OR u.id::text = $2) AND r.status = 'pending'
       RETURNING r.requester_id`,
      [req.user.sub, req.params.username.toLowerCase(), decision.accept ? "accepted" : "declined"]
    );
    if (!updated.rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "FOLLOW_REQUEST_NOT_FOUND" });
    }
    if (decision.accept) {
      await client.query(
        "INSERT INTO follows (follower_id, following_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [updated.rows[0].requester_id, req.user.sub]
      );
    }
    await client.query("COMMIT");
    return res.json({ status: decision.accept ? "following" : "declined" });
  } catch (error) {
    await client.query("ROLLBACK");
    if (error.name === "ZodError") return res.status(400).json({ error: "VALIDATION_ERROR", details: error.issues });
    return next(error);
  } finally {
    client.release();
  }
}

export async function blockUser(req, res, next) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const target = await client.query("SELECT id FROM users WHERE username = $1 OR id::text = $1", [req.params.username.toLowerCase()]);
    if (!target.rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "USER_NOT_FOUND" });
    }
    if (target.rows[0].id === req.user.sub) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "CANNOT_BLOCK_SELF" });
    }
    await client.query(
      "INSERT INTO blocked_users (blocker_id, blocked_user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [req.user.sub, target.rows[0].id]
    );
    await client.query(
      `DELETE FROM follows
       WHERE (follower_id = $1 AND following_id = $2) OR (follower_id = $2 AND following_id = $1)`,
      [req.user.sub, target.rows[0].id]
    );
    await client.query(
      `DELETE FROM follow_requests
       WHERE (requester_id = $1 AND target_id = $2) OR (requester_id = $2 AND target_id = $1)`,
      [req.user.sub, target.rows[0].id]
    );
    await client.query("COMMIT");
    return res.status(204).send();
  } catch (error) {
    await client.query("ROLLBACK");
    return next(error);
  } finally {
    client.release();
  }
}

export async function unblockUser(req, res, next) {
  try {
    await pool.query(
      `DELETE FROM blocked_users b USING users u
       WHERE b.blocked_user_id = u.id AND b.blocker_id = $1 AND (u.username = $2 OR u.id::text = $2)`,
      [req.user.sub, req.params.username.toLowerCase()]
    );
    return res.status(204).send();
  } catch (error) {
    return next(error);
  }
}
