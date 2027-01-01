import { pool } from "../../config/db.js";
import {
  commentCreateSchema,
  createCursor,
  parseCursor,
  postCreateSchema,
  postUpdateSchema,
  reportSchema
} from "./schemas.js";

const postIdSchema = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parsePage(req, res) {
  const limit = Number(req.query.limit ?? 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    res.status(400).json({ error: "INVALID_PAGE_SIZE" });
    return null;
  }
  const cursor = parseCursor(req.query.cursor);
  if (cursor === undefined) {
    res.status(400).json({ error: "INVALID_CURSOR" });
    return null;
  }
  return { limit, cursor };
}

function validPostId(value) {
  return typeof value === "string" && postIdSchema.test(value);
}

async function canViewPost(db, viewerId, postId) {
  const result = await db.query(
    `SELECT 1
     FROM posts p JOIN users author ON author.id = p.author_id
     WHERE p.id = $2 AND p.deleted_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM blocked_users b
         WHERE (b.blocker_id = $1 AND b.blocked_user_id = p.author_id)
            OR (b.blocker_id = p.author_id AND b.blocked_user_id = $1)
       )
       AND (p.author_id = $1 OR EXISTS (
         SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = p.author_id
       ) OR (p.visibility = 'public' AND author.is_private = FALSE))`,
    [viewerId, postId]
  );
  return result.rowCount > 0;
}


function publicMediaUrl(key) {
  const base = (process.env.MEDIA_PUBLIC_BASE_URL || '').trim().replace(/\/$/, '');
  if (!base || !key) return null;
  return `${base}/${String(key).split('/').map(encodeURIComponent).join('/')}`;
}
function serializePost(row) {
  const mediaRows = Array.isArray(row.media) ? row.media : [];
  const media = mediaRows.map((item) => {
    const key = item.key ?? item.storage_key ?? item.storageKey;
    const mimeType = item.mimeType ?? item.mime_type ?? (item.type === 'video' ? 'video/mp4' : 'image/jpeg');
    const url = item.url ?? publicMediaUrl(key);
    return { ...item, id: key, key, url, playbackUrl: url, downloadUrl: url,
      contentType: mimeType, mimeType, mediaType: item.type ?? item.media_type ?? 'image' };
  });
  const author = { id: row.author_id, username: row.username, displayName: row.display_name,
    photoUrl: publicMediaUrl(row.avatar_key), avatarUrl: publicMediaUrl(row.avatar_key), avatarKey: row.avatar_key };
  return { ...row, authorId: row.author_id, author, caption: row.caption ?? '', media,
    likeCount: Number(row.likes_count ?? row.likeCount ?? 0), commentCount: Number(row.comments_count ?? row.commentCount ?? 0),
    likedByMe: row.is_liked === true, savedByMe: row.is_saved === true,
    createdAt: row.created_at, updatedAt: row.updated_at };
}

const postSelection = `
  SELECT p.id, p.author_id, p.caption, p.visibility, p.created_at, p.updated_at,
         u.username, u.display_name, u.avatar_key,
         (SELECT COUNT(*)::int FROM post_likes l WHERE l.post_id = p.id) AS likes_count,
         (SELECT COUNT(*)::int FROM comments c WHERE c.post_id = p.id AND c.deleted_at IS NULL) AS comments_count,
         EXISTS (SELECT 1 FROM post_likes l WHERE l.post_id = p.id AND l.user_id = $1) AS is_liked,
         EXISTS (SELECT 1 FROM saved_posts s WHERE s.post_id = p.id AND s.user_id = $1) AS is_saved,
         COALESCE((SELECT json_agg(json_build_object('key',pm.storage_key,'type',pm.media_type,'mimeType',pm.mime_type) ORDER BY pm.created_at) FROM post_media pm WHERE pm.post_id=p.id),'[]'::json) AS media
  FROM posts p JOIN users u ON u.id = p.author_id`;

export async function createPost(req, res, next) {
  const client = await pool.connect();
  try {
    const caption = String(req.body?.caption ?? req.body?.text ?? '').trim();
    const visibility = req.body?.visibility === 'followers' ? 'followers' : 'public';
    const kind = req.body?.type === 'reel' ? 'reel' : 'post';
    const mediaIds = Array.isArray(req.body?.mediaIds) ? req.body.mediaIds : [];
    if (caption.length > 2200 || (!caption && mediaIds.length === 0)) {
      return res.status(400).json({ error: 'INVALID_POST_CONTENT' });
    }
    if (mediaIds.length > 10 || mediaIds.some((key) => typeof key !== 'string' || !key.startsWith(`${kind}/${req.user.sub}/`))) {
      return res.status(400).json({ error: 'INVALID_POST_MEDIA' });
    }
    await client.query('BEGIN');
    if (kind === 'reel') {
      if (mediaIds.length !== 1) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'REEL_REQUIRES_ONE_VIDEO' }); }
      const reel = await client.query(
        `INSERT INTO reels(author_id,caption,media_key,processing_status)
         VALUES($1,$2,$3,'ready') RETURNING id,caption,media_key,created_at`,
        [req.user.sub, caption, mediaIds[0]]);
      await client.query('COMMIT');
      return res.status(201).json({ id: reel.rows[0].id, reel: reel.rows[0] });
    }
    const created = await client.query(
      `INSERT INTO posts (author_id, caption, visibility) VALUES ($1, $2, $3) RETURNING id`,
      [req.user.sub, caption, visibility]);
    const postId = created.rows[0].id;
    for (const key of mediaIds) {
      const extension = key.split('.').pop()?.toLowerCase();
      const mediaType = ['mp4','mov'].includes(extension) ? 'video' : 'image';
      const mimeType = mediaType === 'video' ? (extension === 'mov' ? 'video/quicktime' : 'video/mp4') : `image/${extension === 'jpg' ? 'jpeg' : extension}`;
      await client.query(
        `INSERT INTO post_media(post_id,storage_key,media_type,mime_type,byte_size)
         VALUES($1,$2,$3,$4,1)`, [postId, key, mediaType, mimeType]);
    }
    await client.query('COMMIT');
    const result = await pool.query(`${postSelection} WHERE p.id = $2`, [req.user.sub, postId]);
    const post = serializePost(result.rows[0]);
    return res.status(201).json({ id: postId, post, data: post });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    return next(error);
  } finally { client.release(); }
}

export async function getFeed(req, res, next) {
  try {
    const page = parsePage(req, res);
    if (!page) return;
    const result = await pool.query(
      `${postSelection}
       WHERE p.deleted_at IS NULL
         AND (p.author_id = $1 OR EXISTS (
           SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = p.author_id
         ))
         AND NOT EXISTS (
           SELECT 1 FROM blocked_users b
           WHERE (b.blocker_id = $1 AND b.blocked_user_id = p.author_id)
              OR (b.blocker_id = p.author_id AND b.blocked_user_id = $1)
         )
         AND (p.author_id = $1 OR p.visibility = 'public' OR EXISTS (
           SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = p.author_id
         ))
         AND (p.author_id = $1 OR u.is_private = FALSE OR EXISTS (
           SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = p.author_id
         ))
         AND ($2::timestamptz IS NULL OR (p.created_at, p.id) < ($2::timestamptz, $3::uuid))
       ORDER BY p.created_at DESC, p.id DESC
       LIMIT $4`,
      [req.user.sub, page.cursor?.createdAt ?? null, page.cursor?.id ?? null, page.limit + 1]
    );
    const hasMore = result.rows.length > page.limit;
    const posts = (hasMore ? result.rows.slice(0, page.limit) : result.rows).map(serializePost);
    return res.json({
      posts, items: posts,
      nextCursor: hasMore ? createCursor(posts.at(-1)) : null
    });
  } catch (error) {
    return next(error);
  }
}

export async function getPost(req, res, next) {
  try {
    if (!validPostId(req.params.postId)) return res.status(400).json({ error: "INVALID_POST_ID" });
    if (!(await canViewPost(pool, req.user.sub, req.params.postId))) {
      return res.status(404).json({ error: "POST_NOT_FOUND" });
    }
    const result = await pool.query(
      `${postSelection} WHERE p.id=$2 AND p.deleted_at IS NULL`,
      [req.user.sub, req.params.postId]
    );
    if (!result.rows[0]) return res.status(404).json({ error: "POST_NOT_FOUND" });
    const post = serializePost(result.rows[0]);
    return res.json({ post, data: post });
  } catch (error) {
    return next(error);
  }
}

export async function updatePost(req, res, next) {
  try {
    if (!validPostId(req.params.postId)) return res.status(400).json({ error: "INVALID_POST_ID" });
    const input = postUpdateSchema.parse(req.body);
    const result = await pool.query(
      `UPDATE posts SET caption = $3, updated_at = NOW()
       WHERE id = $1 AND author_id = $2 AND deleted_at IS NULL
       RETURNING id, caption, visibility, created_at, updated_at`,
      [req.params.postId, req.user.sub, input.caption]
    );
    if (!result.rows[0]) return res.status(404).json({ error: "POST_NOT_FOUND" });
    return res.json({ post: result.rows[0] });
  } catch (error) {
    if (error.name === "ZodError") return res.status(400).json({ error: "VALIDATION_ERROR", details: error.issues });
    return next(error);
  }
}

export async function deletePost(req, res, next) {
  try {
    if (!validPostId(req.params.postId)) return res.status(400).json({ error: "INVALID_POST_ID" });
    const result = await pool.query(
      `UPDATE posts SET deleted_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND author_id = $2 AND deleted_at IS NULL`,
      [req.params.postId, req.user.sub]
    );
    if (!result.rowCount) return res.status(404).json({ error: "POST_NOT_FOUND" });
    return res.status(204).send();
  } catch (error) {
    return next(error);
  }
}

export async function setPostLike(req, res, next) {
  try {
    if (!validPostId(req.params.postId)) return res.status(400).json({ error: "INVALID_POST_ID" });
    if (!(await canViewPost(pool, req.user.sub, req.params.postId))) return res.status(404).json({ error: "POST_NOT_FOUND" });
    if (req.method === "PUT") {
      await pool.query(
        "INSERT INTO post_likes (post_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [req.params.postId, req.user.sub]
      );
    } else {
      await pool.query("DELETE FROM post_likes WHERE post_id = $1 AND user_id = $2", [req.params.postId, req.user.sub]);
    }
    const count = await pool.query("SELECT COUNT(*)::int AS likes_count FROM post_likes WHERE post_id = $1", [req.params.postId]);
    return res.json({ isLiked: req.method === "PUT", likesCount: count.rows[0].likes_count });
  } catch (error) {
    return next(error);
  }
}

export async function setPostSaved(req, res, next) {
  try {
    if (!validPostId(req.params.postId)) return res.status(400).json({ error: "INVALID_POST_ID" });
    if (!(await canViewPost(pool, req.user.sub, req.params.postId))) return res.status(404).json({ error: "POST_NOT_FOUND" });
    if (req.method === "PUT") {
      await pool.query(
        "INSERT INTO saved_posts (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [req.user.sub, req.params.postId]
      );
    } else {
      await pool.query("DELETE FROM saved_posts WHERE user_id = $1 AND post_id = $2", [req.user.sub, req.params.postId]);
    }
    return res.json({ isSaved: req.method === "PUT" });
  } catch (error) {
    return next(error);
  }
}

export async function listComments(req, res, next) {
  try {
    if (!validPostId(req.params.postId)) return res.status(400).json({ error: "INVALID_POST_ID" });
    const page = parsePage(req, res);
    if (!page) return;
    if (!(await canViewPost(pool, req.user.sub, req.params.postId))) return res.status(404).json({ error: "POST_NOT_FOUND" });
    const result = await pool.query(
      `SELECT c.id, c.post_id, c.parent_comment_id, c.body, c.created_at, c.updated_at,
              u.id AS author_id, u.username, u.display_name, u.avatar_key
       FROM comments c JOIN users u ON u.id = c.author_id
       WHERE c.post_id = $1 AND c.deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM blocked_users b
           WHERE (b.blocker_id = $5 AND b.blocked_user_id = c.author_id)
              OR (b.blocker_id = c.author_id AND b.blocked_user_id = $5)
         )
         AND ($2::timestamptz IS NULL OR (c.created_at, c.id) < ($2::timestamptz, $3::uuid))
       ORDER BY c.created_at DESC, c.id DESC LIMIT $4`,
      [req.params.postId, page.cursor?.createdAt ?? null, page.cursor?.id ?? null, page.limit + 1, req.user.sub]
    );
    const hasMore = result.rows.length > page.limit;
    const comments = hasMore ? result.rows.slice(0, page.limit) : result.rows;
    return res.json({ comments, items: comments, nextCursor: hasMore ? createCursor(comments.at(-1)) : null });
  } catch (error) {
    return next(error);
  }
}

export async function createComment(req, res, next) {
  try {
    if (!validPostId(req.params.postId)) return res.status(400).json({ error: "INVALID_POST_ID" });
    const input = commentCreateSchema.parse(req.body);
    if (!(await canViewPost(pool, req.user.sub, req.params.postId))) return res.status(404).json({ error: "POST_NOT_FOUND" });
    if (input.parentCommentId) {
      const parent = await pool.query(
        `SELECT 1 FROM comments c
         WHERE c.id = $1 AND c.post_id = $2 AND c.deleted_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM blocked_users b
             WHERE (b.blocker_id = $3 AND b.blocked_user_id = c.author_id)
                OR (b.blocker_id = c.author_id AND b.blocked_user_id = $3)
           )`,
        [input.parentCommentId, req.params.postId, req.user.sub]
      );
      if (!parent.rowCount) return res.status(404).json({ error: "PARENT_COMMENT_NOT_FOUND" });
    }
    const created = await pool.query(
      `INSERT INTO comments (post_id, author_id, parent_comment_id, body)
       VALUES ($1, $2, $3, $4)
       RETURNING id, post_id, author_id, parent_comment_id, body, created_at`,
      [req.params.postId, req.user.sub, input.parentCommentId ?? null, input.body]
    );
    return res.status(201).json({ comment: created.rows[0] });
  } catch (error) {
    if (error.name === "ZodError") return res.status(400).json({ error: "VALIDATION_ERROR", details: error.issues });
    return next(error);
  }
}

export async function createReport(req, res, next) {
  try {
    const input = reportSchema.parse(req.body);
    if (input.targetType === "post" && !(await canViewPost(pool, req.user.sub, input.targetId))) {
      return res.status(404).json({ error: "REPORT_TARGET_NOT_FOUND" });
    }
    if (input.targetType === "comment") {
      const target = await pool.query(
        "SELECT post_id, NULL::uuid AS reel_id FROM comments WHERE id = $1 AND deleted_at IS NULL UNION ALL SELECT NULL::uuid AS post_id, reel_id FROM reel_comments WHERE id = $1 AND deleted_at IS NULL LIMIT 1",
        [input.targetId]
      );
      let visible = false;
      if (target.rows[0]?.post_id) visible = await canViewPost(pool, req.user.sub, target.rows[0].post_id);
      if (target.rows[0]?.reel_id) {
        const reel = await pool.query(
          `SELECT 1 FROM reels r JOIN users u ON u.id=r.author_id
           WHERE r.id=$2 AND r.deleted_at IS NULL AND r.processing_status='ready'
             AND (r.author_id=$1 OR NOT u.is_private OR EXISTS (SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.following_id=r.author_id))
             AND NOT EXISTS (SELECT 1 FROM blocked_users b WHERE (b.blocker_id=$1 AND b.blocked_user_id=r.author_id) OR (b.blocker_id=r.author_id AND b.blocked_user_id=$1))`,
          [req.user.sub, target.rows[0].reel_id]
        );
        visible = reel.rowCount > 0;
      }
      if (!visible) return res.status(404).json({ error: "REPORT_TARGET_NOT_FOUND" });
    } else if (input.targetType === "story") {
      const target = await pool.query(
        `SELECT 1 FROM stories s
         WHERE s.id = $2 AND s.expires_at > NOW()
           AND (s.author_id = $1 OR EXISTS (
             SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = s.author_id
           ))
           AND NOT EXISTS (
             SELECT 1 FROM blocked_users b
             WHERE (b.blocker_id = $1 AND b.blocked_user_id = s.author_id)
                OR (b.blocker_id = s.author_id AND b.blocked_user_id = $1)
           )`,
        [req.user.sub, input.targetId]
      );
      if (!target.rowCount) return res.status(404).json({ error: "REPORT_TARGET_NOT_FOUND" });
    } else if (input.targetType === "user") {
      const target = await pool.query("SELECT id FROM users WHERE id = $1", [input.targetId]);
      if (!target.rowCount) return res.status(404).json({ error: "REPORT_TARGET_NOT_FOUND" });
    } else if (input.targetType === "reel") {
      const target = await pool.query(
        `SELECT 1 FROM reels r JOIN users u ON u.id = r.author_id
         WHERE r.id = $2 AND r.processing_status = 'ready' AND r.deleted_at IS NULL
           AND (r.author_id = $1 OR u.is_private = FALSE OR EXISTS (
             SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = r.author_id
           ))
           AND NOT EXISTS (
             SELECT 1 FROM blocked_users b
             WHERE (b.blocker_id = $1 AND b.blocked_user_id = r.author_id)
                OR (b.blocker_id = r.author_id AND b.blocked_user_id = $1)
           )`,
        [req.user.sub, input.targetId]
      );
      if (!target.rowCount) return res.status(404).json({ error: "REPORT_TARGET_NOT_FOUND" });
    }
    const created = await pool.query(
      `INSERT INTO reports (reporter_id, target_type, target_id, reason)
       VALUES ($1, $2, $3, $4) RETURNING id, status, created_at`,
      [req.user.sub, input.targetType, input.targetId, input.reason]
    );
    return res.status(201).json({ report: created.rows[0] });
  } catch (error) {
    if (error.name === "ZodError") return res.status(400).json({ error: "VALIDATION_ERROR", details: error.issues });
    return next(error);
  }
}
