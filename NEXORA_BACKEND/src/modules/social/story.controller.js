import { pool } from "../../config/db.js";
import { z } from "zod";

const storyIdSchema = z.string().uuid();
const createStorySchema = z.object({ caption: z.string().trim().max(500).optional(), mediaId: z.string().optional(), audience: z.enum(['followers', 'everyone']).optional() }).strict();
const reactionSchema = z.object({ reaction: z.string().trim().min(1).max(32) }).strict();

function storyMediaUrl(key) {
  const base = (process.env.MEDIA_PUBLIC_BASE_URL || '').trim().replace(/\/$/, '');
  if (!base || !key) return null;
  return `${base}/${String(key).split('/').map(encodeURIComponent).join('/')}`;
}

function serializeStory(row, viewerId) {
  const mediaKey = row.media_key ?? row.mediaKey ?? null;
  const mediaType = row.media_type ?? row.mediaType ?? (mediaKey ? 'image' : 'text');
  const url = storyMediaUrl(mediaKey);
  const ownerId = row.author_id ?? row.authorId;
  const username = row.username ?? row.owner_username ?? null;
  const avatarKey = row.avatar_key ?? row.avatarKey ?? null;
  const ownerPhotoUrl = storyMediaUrl(avatarKey);
  return {
    id: row.id,
    caption: row.caption ?? '',
    createdAt: row.created_at ?? row.createdAt,
    expiresAt: row.expires_at ?? row.expiresAt,
    isViewed: row.is_viewed ?? row.isViewed ?? false,
    isReacted: row.is_reacted ?? row.isReacted ?? false,
    viewerCount: row.viewer_count ?? row.viewerCount ?? null,
    isMine: ownerId === viewerId,
    owner: {
      id: ownerId,
      username,
      displayName: row.display_name ?? row.displayName ?? username,
      photoUrl: ownerPhotoUrl,
      avatarKey,
    },
    media: {
      id: mediaKey,
      key: mediaKey,
      mediaKey,
      url,
      playbackUrl: url,
      downloadUrl: url,
      contentType: mediaType === 'video'
        ? (String(mediaKey || '').toLowerCase().endsWith('.mov') ? 'video/quicktime' : 'video/mp4')
        : (mediaType === 'image' ? 'image/jpeg' : 'text/plain'),
      mediaType,
    },
  };
}

export async function createTextStory(req, res, next) {
  try {
    const input = createStorySchema.parse(req.body);
    const caption = (input.caption ?? '').trim();
    const mediaKey = input.mediaId ?? null;
    if (mediaKey && !mediaKey.startsWith(`story/${req.user.sub}/`)) {
      return res.status(400).json({ error: 'INVALID_STORY_MEDIA' });
    }
    if (!mediaKey && !caption) return res.status(400).json({ error: 'STORY_CONTENT_REQUIRED' });
    const extension = mediaKey?.split('.').pop()?.toLowerCase();
    const mediaType = mediaKey ? (['mp4','mov'].includes(extension) ? 'video' : 'image') : 'text';
    const result = await pool.query(
      `INSERT INTO stories (author_id, caption, media_key, media_type, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '24 hours')
       RETURNING id, caption, media_key, media_type, created_at, expires_at`,
      [req.user.sub, caption, mediaKey, mediaType]
    );
    return res.status(201).json({ story: serializeStory({ ...result.rows[0], author_id: req.user.sub }, req.user.sub) });
  } catch (error) {
    if (error.name === 'ZodError') return res.status(400).json({ error: 'VALIDATION_ERROR', details: error.issues });
    return next(error);
  }
}

export async function listStories(req, res, next) {
  try {
    const result = await pool.query(
      `SELECT s.id, s.author_id, s.caption, s.media_key, s.media_type, s.created_at, s.expires_at,
              u.username, u.display_name, u.avatar_key,
              EXISTS (SELECT 1 FROM story_views v WHERE v.story_id = s.id AND v.viewer_id = $1) AS is_viewed,
              EXISTS (SELECT 1 FROM story_reactions r WHERE r.story_id = s.id AND r.user_id = $1) AS is_reacted,
              CASE WHEN s.author_id = $1 THEN
                (SELECT COUNT(*)::int FROM story_views v WHERE v.story_id = s.id)
                ELSE NULL END AS viewer_count
       FROM stories s JOIN users u ON u.id = s.author_id
       WHERE s.expires_at > NOW()
         AND (s.author_id = $1 OR EXISTS (
           SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = s.author_id
         ))
         AND (s.author_id = $1 OR u.is_private = FALSE OR EXISTS (
           SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = s.author_id
         ))
         AND NOT EXISTS (
           SELECT 1 FROM blocked_users b
           WHERE (b.blocker_id = $1 AND b.blocked_user_id = s.author_id)
              OR (b.blocker_id = s.author_id AND b.blocked_user_id = $1)
         )
       ORDER BY s.created_at DESC`,
      [req.user.sub]
    );
    const stories = result.rows.map((row) => serializeStory(row, req.user.sub));
    return res.json({ stories, items: stories, nextCursor: null });
  } catch (error) {
    return next(error);
  }
}

export async function viewStory(req, res, next) {
  try {
    const parsedId = storyIdSchema.safeParse(req.params.storyId);
    if (!parsedId.success) return res.status(400).json({ error: "INVALID_STORY_ID" });
    const visible = await pool.query(
      `SELECT s.id, s.author_id, s.caption, s.media_key, s.media_type, s.created_at, s.expires_at,
              u.username, u.display_name, u.avatar_key
       FROM stories s JOIN users u ON u.id = s.author_id
       WHERE s.id = $2 AND s.expires_at > NOW()
         AND (s.author_id = $1 OR EXISTS (
           SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = s.author_id
         ))
         AND NOT EXISTS (
           SELECT 1 FROM blocked_users b
           WHERE (b.blocker_id = $1 AND b.blocked_user_id = s.author_id)
              OR (b.blocker_id = s.author_id AND b.blocked_user_id = $1)
         )`,
      [req.user.sub, parsedId.data]
    );
    const story = visible.rows[0];
    if (!story) return res.status(404).json({ error: "STORY_NOT_FOUND" });
    if (story.author_id !== req.user.sub) {
      await pool.query(
        `INSERT INTO story_views (story_id, viewer_id) VALUES ($1, $2)
         ON CONFLICT (story_id, viewer_id) DO UPDATE SET viewed_at = NOW()`,
        [story.id, req.user.sub]
      );
    }
    return res.json({ story: serializeStory(story, req.user.sub) });
  } catch (error) {
    return next(error);
  }
}

export async function reactToStory(req, res, next) {
  try {
    const parsedId = storyIdSchema.safeParse(req.params.storyId);
    if (!parsedId.success) return res.status(400).json({ error: "INVALID_STORY_ID" });
    const input = reactionSchema.parse(req.body);
    const result = await pool.query(
      `INSERT INTO story_reactions (story_id, user_id, reaction)
       SELECT s.id, $2, $3 FROM stories s
       WHERE s.id = $1 AND s.expires_at > NOW()
         AND (s.author_id = $2 OR EXISTS (
           SELECT 1 FROM follows f WHERE f.follower_id = $2 AND f.following_id = s.author_id
         ))
       ON CONFLICT (story_id, user_id) DO UPDATE SET reaction = EXCLUDED.reaction, created_at = NOW()
       RETURNING story_id, reaction, created_at`,
      [parsedId.data, req.user.sub, input.reaction]
    );
    if (!result.rows[0]) return res.status(404).json({ error: "STORY_NOT_FOUND" });
    return res.json({ reaction: result.rows[0] });
  } catch (error) {
    if (error.name === "ZodError") return res.status(400).json({ error: "VALIDATION_ERROR", details: error.issues });
    return next(error);
  }
}

export async function listStoryViewers(req, res, next) {
  try {
    const parsedId = storyIdSchema.safeParse(req.params.storyId);
    if (!parsedId.success) return res.status(400).json({ error: "INVALID_STORY_ID" });
    const result = await pool.query(
      `SELECT u.id, u.username, u.display_name, u.avatar_key, v.viewed_at
       FROM stories s JOIN story_views v ON v.story_id = s.id
       JOIN users u ON u.id = v.viewer_id
       WHERE s.id = $1 AND s.author_id = $2
       ORDER BY v.viewed_at DESC LIMIT 500`,
      [parsedId.data, req.user.sub]
    );
    return res.json({ viewers: result.rows });
  } catch (error) {
    return next(error);
  }
}

export async function deleteStory(req, res, next) {
  try {
    const parsedId = storyIdSchema.safeParse(req.params.storyId);
    if (!parsedId.success) return res.status(400).json({ error: "INVALID_STORY_ID" });
    const deleted = await pool.query(
      "DELETE FROM stories WHERE id = $1 AND author_id = $2",
      [parsedId.data, req.user.sub]
    );
    if (!deleted.rowCount) return res.status(404).json({ error: "STORY_NOT_FOUND" });
    return res.status(204).send();
  } catch (error) {
    return next(error);
  }
}
