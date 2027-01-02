import { Router } from 'express';
import { randomUUID, createHash, createHmac } from 'node:crypto';
import { requireAuth } from '../../middleware/auth.js';
import { pool } from '../../config/db.js';
import { createCursor, parseCursor } from '../social/schemas.js';
const router = Router(); router.use(requireAuth);
const bucket = process.env.S3_BUCKET?.trim();
const storageConfigured = Boolean(bucket && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY && (process.env.S3_ENDPOINT || process.env.S3_REGION));
function hmac(key, value) { return createHmac('sha256', key).update(value).digest(); }
function sha(value) { return createHash('sha256').update(value).digest('hex'); }
function awsEncode(value) { return encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`); }
function createDownloadUrl(key) {
  const region = process.env.S3_REGION || 'auto';
  const endpoint = process.env.S3_ENDPOINT || `https://s3.${region}.amazonaws.com`;
  const base = new URL(endpoint);
  const path = `${base.pathname.replace(/\/$/, '')}/${awsEncode(bucket)}/${key.split('/').map(awsEncode).join('/')}`;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const query = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${process.env.S3_ACCESS_KEY_ID}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': '3600',
    'X-Amz-SignedHeaders': 'host',
  });
  const canonicalQuery = [...query.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${awsEncode(k)}=${awsEncode(v)}`).join('&');
  const canonical = `GET\n${path}\n${canonicalQuery}\nhost:${base.host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const toSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha(canonical)}`;
  const kDate = hmac(`AWS4${process.env.S3_SECRET_ACCESS_KEY}`, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(toSign).digest('hex');
  return `${base.origin}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function createUploadUrl(key) {
  const region = process.env.S3_REGION || 'auto';
  const endpoint = process.env.S3_ENDPOINT || `https://s3.${region}.amazonaws.com`;
  const base = new URL(endpoint);
  const path = `${base.pathname.replace(/\/$/, '')}/${awsEncode(bucket)}/${key.split('/').map(awsEncode).join('/')}`;
  const now = new Date(); const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); const date = amzDate.slice(0,8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const query = new URLSearchParams({ 'X-Amz-Algorithm':'AWS4-HMAC-SHA256', 'X-Amz-Credential':`${process.env.S3_ACCESS_KEY_ID}/${scope}`, 'X-Amz-Date':amzDate, 'X-Amz-Expires':'300', 'X-Amz-SignedHeaders':'host' });
  const canonicalQuery = [...query.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${awsEncode(k)}=${awsEncode(v)}`).join('&');
  const canonical = `PUT\n${path}\n${canonicalQuery}\nhost:${base.host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const toSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha(canonical)}`;
  const kDate=hmac(`AWS4${process.env.S3_SECRET_ACCESS_KEY}`,date), kRegion=hmac(kDate,region), kService=hmac(kRegion,'s3'), kSigning=hmac(kService,'aws4_request');
  const signature=createHmac('sha256',kSigning).update(toSign).digest('hex');
  return `${base.origin}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
const mimeExt = { 'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/heic':'heic','video/mp4':'mp4','video/quicktime':'mov','audio/m4a':'m4a','audio/mp4':'m4a','audio/aac':'aac','audio/mpeg':'mp3','audio/ogg':'ogg','audio/wav':'wav' };
router.post('/presign', async (req,res,next)=>{ try { if(!storageConfigured) return res.status(503).json({error:'OBJECT_STORAGE_NOT_CONFIGURED',message:'Configure S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_ENDPOINT/S3_REGION and MEDIA_PUBLIC_BASE_URL on the backend host.'}); const {contentType,byteSize,purpose='post'}=req.body||{}; if(!mimeExt[contentType] || !Number.isSafeInteger(byteSize) || byteSize<1 || byteSize>250*1024*1024 || !['post','reel','story','chat','avatar'].includes(purpose)) return res.status(400).json({error:'INVALID_MEDIA'}); const key=`${purpose}/${req.user.sub}/${new Date().toISOString().slice(0,10)}/${randomUUID()}.${mimeExt[contentType]}`;  const uploadUrl=createUploadUrl(key); res.json({key,uploadUrl,publicUrl:publicMediaUrl(key),expiresIn:300}); } catch(e){next(e);} });
router.post('/posts', async(req,res,next)=>{const cx=await pool.connect();try{const {key,caption='',visibility='public',mediaType='image',mimeType='image/jpeg',byteSize=1}=req.body||{};if(typeof key!=='string'||!key.startsWith(`post/${req.user.sub}/`)||!['image','video'].includes(mediaType)||typeof caption!=='string'||caption.length>2200||!Number.isSafeInteger(byteSize)||byteSize<1)return res.status(400).json({error:'INVALID_POST_MEDIA'});await cx.query('BEGIN');const post=await cx.query('INSERT INTO posts(author_id,caption,visibility) VALUES($1,$2,$3) RETURNING id',[req.user.sub,caption,visibility]);await cx.query('INSERT INTO post_media(post_id,storage_key,media_type,mime_type,byte_size) VALUES($1,$2,$3,$4,$5)',[post.rows[0].id,key,mediaType,mimeType,byteSize]);await cx.query('COMMIT');res.status(201).json({postId:post.rows[0].id,key});}catch(e){await cx.query('ROLLBACK');next(e);}finally{cx.release();}});
function publicMediaUrl(key) {
  const base = (process.env.MEDIA_PUBLIC_BASE_URL || '').trim().replace(/\/$/, '');
  if (!key) return null;
  if (/^https?:\/\//i.test(String(key))) return String(key);
  if (!base) return null;
  const encodedKey = String(key).split('/').map(encodeURIComponent).join('/');
  return `${base}/${encodedKey}`;
}

function mediaContentType(key) {
  const extension = String(key || '').split('.').pop()?.toLowerCase();
  if (extension === 'mov') return 'video/quicktime';
  if (extension === 'webm') return 'video/webm';
  if (extension === 'm4a') return 'audio/mp4';
  if (extension === 'aac') return 'audio/aac';
  if (extension === 'mp3') return 'audio/mpeg';
  if (extension === 'ogg') return 'audio/ogg';
  if (extension === 'wav') return 'audio/wav';
  return 'video/mp4';
}

// Resolve a storage key only when the signed-in user can see the resource.
// This gives the Flutter player a fresh URL if a feed item contains a stale or
// malformed URL, without exposing arbitrary private bucket objects.
router.get('/url', async (req, res, next) => {
  try {
    const key = String(req.query.key || '').trim();
    if (!key || key.length > 1024) return res.status(400).json({ error: 'INVALID_MEDIA_KEY' });
    const visible = await pool.query(
      `SELECT EXISTS (
         SELECT 1 FROM reels r JOIN users u ON u.id=r.author_id
         WHERE r.media_key=$1 AND r.deleted_at IS NULL AND r.processing_status='ready'
           AND (r.author_id=$2 OR NOT u.is_private OR EXISTS (
             SELECT 1 FROM follows f WHERE f.follower_id=$2 AND f.following_id=r.author_id
           ))
           AND NOT EXISTS (SELECT 1 FROM blocked_users b WHERE
             (b.blocker_id=$2 AND b.blocked_user_id=r.author_id) OR
             (b.blocker_id=r.author_id AND b.blocked_user_id=$2))
       ) OR EXISTS (
         SELECT 1 FROM post_media pm JOIN posts p ON p.id=pm.post_id JOIN users u ON u.id=p.author_id
         WHERE pm.storage_key=$1 AND p.deleted_at IS NULL
           AND (p.author_id=$2 OR (p.visibility='public' AND NOT u.is_private) OR EXISTS (
             SELECT 1 FROM follows f WHERE f.follower_id=$2 AND f.following_id=p.author_id
           ))
       ) OR EXISTS (
         SELECT 1 FROM messages m JOIN conversation_members cm ON cm.conversation_id=m.conversation_id
         WHERE $1=ANY(m.media_keys) AND cm.user_id=$2 AND m.deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM message_hidden_for h WHERE h.message_id=m.id AND h.user_id=$2)
       ) OR EXISTS (
         SELECT 1 FROM stories s WHERE s.media_key=$1 AND s.expires_at>NOW()
           AND (s.author_id=$2 OR EXISTS (SELECT 1 FROM follows f WHERE f.follower_id=$2 AND f.following_id=s.author_id))
       ) OR EXISTS (SELECT 1 FROM users u WHERE (u.avatar_key=$1 OR u.cover_key=$1) AND (u.id=$2 OR ((NOT u.is_private OR EXISTS (SELECT 1 FROM follows f WHERE f.follower_id=$2 AND f.following_id=u.id)) AND NOT EXISTS (SELECT 1 FROM blocked_users b WHERE (b.blocker_id=$2 AND b.blocked_user_id=u.id) OR (b.blocker_id=u.id AND b.blocked_user_id=$2))))) AS can_view`,
      [key, req.user.sub],
    );
    if (!visible.rows[0]?.can_view) return res.status(404).json({ error: 'MEDIA_NOT_FOUND' });
    // Prefer a short-lived signed GET URL. This works with private S3/R2
    // buckets too; a public CDN URL is only a fallback when credentials are
    // intentionally not configured for read signing.
    const canSign = Boolean(bucket && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY && (process.env.S3_ENDPOINT || process.env.S3_REGION));
    const url = canSign ? createDownloadUrl(key) : publicMediaUrl(key);
    if (!url) return res.status(503).json({ error: 'MEDIA_DELIVERY_NOT_CONFIGURED', message: 'Configure S3 credentials and endpoint, or MEDIA_PUBLIC_BASE_URL.' });
    return res.json({ url, key, contentType: mediaContentType(key), expiresIn: canSign ? 3600 : null });
  } catch (error) { return next(error); }
});

router.get('/reels', async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT r.id, r.caption, r.media_key, r.thumbnail_key, r.created_at,
              r.processing_status, u.id AS author_id, u.username,
              u.display_name, u.avatar_key
       FROM reels r
       JOIN users u ON u.id = r.author_id
       WHERE r.deleted_at IS NULL AND r.processing_status = 'ready'
         AND (r.author_id = $1 OR NOT u.is_private OR EXISTS (
           SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = r.author_id
         ))
         AND NOT EXISTS (
           SELECT 1 FROM blocked_users b
           WHERE (b.blocker_id = $1 AND b.blocked_user_id = r.author_id)
              OR (b.blocker_id = r.author_id AND b.blocked_user_id = $1)
         )
       ORDER BY r.created_at DESC
       LIMIT 50`,
      [req.user.sub]
    );

    const reels = result.rows.map((row) => {
      const url = publicMediaUrl(row.media_key);
      const thumbnailUrl = publicMediaUrl(row.thumbnail_key);
      return {
        id: row.id,
        caption: row.caption,
        authorId: row.author_id,
        username: row.username,
        displayName: row.display_name,
        avatarKey: row.avatar_key,
        createdAt: row.created_at,
        likeCount: Number(row.likes_count || 0),
        likedByMe: row.is_liked === true,
        commentCount: Number(row.comments_count || 0),
        savedByMe: row.is_saved === true,
        processingStatus: row.processing_status,
        mediaKey: row.media_key,
        media: [{
          id: row.media_key,
          key: row.media_key,
          mediaKey: row.media_key,
          url,
          playbackUrl: url,
          downloadUrl: url,
          thumbnailUrl,
          contentType: mediaContentType(row.media_key),
          processingStatus: row.processing_status || 'ready'
        }]
      };
    });

    res.json({ reels, items: reels, nextCursor: null });
  } catch (error) {
    next(error);
  }
});
async function canViewReel(userId, reelId) {
  const result = await pool.query(
    `SELECT 1 FROM reels r JOIN users u ON u.id=r.author_id
     WHERE r.id=$2 AND r.deleted_at IS NULL AND r.processing_status='ready'
       AND (r.author_id=$1 OR NOT u.is_private OR EXISTS (
         SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.following_id=r.author_id
       ))
       AND NOT EXISTS (SELECT 1 FROM blocked_users b WHERE
         (b.blocker_id=$1 AND b.blocked_user_id=r.author_id) OR
         (b.blocker_id=r.author_id AND b.blocked_user_id=$1))`,
    [userId, reelId],
  );
  return result.rowCount > 0;
}

router.put('/reels/:reelId/like', async (req, res, next) => {
  try {
    if (!await canViewReel(req.user.sub, req.params.reelId)) return res.status(404).json({ error: 'REEL_NOT_FOUND' });
    await pool.query('INSERT INTO reel_likes(reel_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.params.reelId, req.user.sub]);
    const result = await pool.query('SELECT COUNT(*)::int AS count FROM reel_likes WHERE reel_id=$1', [req.params.reelId]);
    return res.json({ liked: true, likeCount: result.rows[0].count });
  } catch (error) { return next(error); }
});
router.delete('/reels/:reelId/like', async (req, res, next) => {
  try {
    if (!await canViewReel(req.user.sub, req.params.reelId)) return res.status(404).json({ error: 'REEL_NOT_FOUND' });
    await pool.query('DELETE FROM reel_likes WHERE reel_id=$1 AND user_id=$2', [req.params.reelId, req.user.sub]);
    const result = await pool.query('SELECT COUNT(*)::int AS count FROM reel_likes WHERE reel_id=$1', [req.params.reelId]);
    return res.json({ liked: false, likeCount: result.rows[0].count });
  } catch (error) { return next(error); }
});
router.put('/reels/:reelId/save', async (req, res, next) => {
  try {
    if (!await canViewReel(req.user.sub, req.params.reelId)) return res.status(404).json({ error: 'REEL_NOT_FOUND' });
    await pool.query('INSERT INTO saved_reels(user_id,reel_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.user.sub, req.params.reelId]);
    return res.json({ saved: true });
  } catch (error) { return next(error); }
});
router.delete('/reels/:reelId/save', async (req, res, next) => {
  try {
    if (!await canViewReel(req.user.sub, req.params.reelId)) return res.status(404).json({ error: 'REEL_NOT_FOUND' });
    await pool.query('DELETE FROM saved_reels WHERE user_id=$1 AND reel_id=$2', [req.user.sub, req.params.reelId]);
    return res.json({ saved: false });
  } catch (error) { return next(error); }
});
router.get('/reels/:reelId/comments', async (req, res, next) => {
  try {
    if (!await canViewReel(req.user.sub, req.params.reelId)) return res.status(404).json({ error: 'REEL_NOT_FOUND' });
    const limit = Number(req.query.limit ?? 30);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return res.status(400).json({ error: 'INVALID_PAGE_SIZE' });
    const cursor = parseCursor(req.query.cursor);
    if (cursor === undefined) return res.status(400).json({ error: 'INVALID_CURSOR' });
    const result = await pool.query(
      `SELECT c.id,c.reel_id,c.parent_comment_id AS "parentId",c.body AS text,c.created_at AS "createdAt",
              json_build_object('id',u.id,'username',u.username,'displayName',u.display_name) AS author,
              (SELECT COUNT(*)::int FROM reel_comment_likes l WHERE l.comment_id=c.id) AS "likeCount",
              EXISTS(SELECT 1 FROM reel_comment_likes l WHERE l.comment_id=c.id AND l.user_id=$5) AS "likedByMe"
       FROM reel_comments c JOIN users u ON u.id=c.author_id
       WHERE c.reel_id=$1 AND c.deleted_at IS NULL
         AND NOT EXISTS(SELECT 1 FROM blocked_users b WHERE
           (b.blocker_id=$5 AND b.blocked_user_id=c.author_id) OR
           (b.blocker_id=c.author_id AND b.blocked_user_id=$5))
         AND ($2::timestamptz IS NULL OR (c.created_at,c.id)<($2::timestamptz,$3::uuid))
       ORDER BY c.created_at DESC,c.id DESC LIMIT $4`,
      [req.params.reelId, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1, req.user.sub],
    );
    const hasMore = result.rows.length > limit;
    const comments = hasMore ? result.rows.slice(0, limit) : result.rows;
    return res.json({ comments, items: comments, nextCursor: hasMore ? createCursor({ created_at: comments.at(-1).createdAt, id: comments.at(-1).id }) : null });
  } catch (error) { return next(error); }
});
router.post('/reels/:reelId/comments', async (req, res, next) => {
  try {
    if (!await canViewReel(req.user.sub, req.params.reelId)) return res.status(404).json({ error: 'REEL_NOT_FOUND' });
    const body = String(req.body?.body ?? req.body?.text ?? '').trim();
    const parentId = req.body?.parentCommentId ?? req.body?.parentId ?? null;
    if (!body || body.length > 2000) return res.status(400).json({ error: 'INVALID_COMMENT' });
    if (parentId) {
      const parent = await pool.query('SELECT 1 FROM reel_comments WHERE id=$1 AND reel_id=$2 AND deleted_at IS NULL', [parentId, req.params.reelId]);
      if (!parent.rowCount) return res.status(404).json({ error: 'PARENT_COMMENT_NOT_FOUND' });
    }
    const result = await pool.query(
      `INSERT INTO reel_comments(reel_id,author_id,parent_comment_id,body)
       VALUES($1,$2,$3,$4) RETURNING id,reel_id,parent_comment_id AS "parentId",body AS text,created_at AS "createdAt"`,
      [req.params.reelId, req.user.sub, parentId, body],
    );
    const author = await pool.query('SELECT id,username,display_name FROM users WHERE id=$1', [req.user.sub]);
    const comment = { ...result.rows[0], author: { id: author.rows[0].id, username: author.rows[0].username, displayName: author.rows[0].display_name }, likeCount: 0, likedByMe: false };
    return res.status(201).json({ comment, data: comment });
  } catch (error) { return next(error); }
});
router.delete('/reels/:reelId/comments/:commentId', async (req, res, next) => {
  try {
    if (!await canViewReel(req.user.sub, req.params.reelId)) return res.status(404).json({ error: 'REEL_NOT_FOUND' });
    const result = await pool.query('UPDATE reel_comments SET deleted_at=NOW() WHERE id=$1 AND reel_id=$2 AND author_id=$3 AND deleted_at IS NULL RETURNING id', [req.params.commentId, req.params.reelId, req.user.sub]);
    if (!result.rowCount) return res.status(404).json({ error: 'COMMENT_NOT_FOUND' });
    return res.json({ ok: true });
  } catch (error) { return next(error); }
});
router.put('/reels/:reelId/comments/:commentId/like', async (req, res, next) => {
  try {
    if (!await canViewReel(req.user.sub, req.params.reelId)) return res.status(404).json({ error: 'REEL_NOT_FOUND' });
    const visible = await pool.query('SELECT 1 FROM reel_comments WHERE id=$1 AND reel_id=$2 AND deleted_at IS NULL', [req.params.commentId, req.params.reelId]);
    if (!visible.rowCount) return res.status(404).json({ error: 'COMMENT_NOT_FOUND' });
    await pool.query('INSERT INTO reel_comment_likes(comment_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.params.commentId, req.user.sub]);
    const count = await pool.query('SELECT COUNT(*)::int AS count FROM reel_comment_likes WHERE comment_id=$1', [req.params.commentId]);
    return res.json({ liked: true, likeCount: count.rows[0].count });
  } catch (error) { return next(error); }
});
router.delete('/reels/:reelId/comments/:commentId/like', async (req, res, next) => {
  try {
    if (!await canViewReel(req.user.sub, req.params.reelId)) return res.status(404).json({ error: 'REEL_NOT_FOUND' });
    await pool.query('DELETE FROM reel_comment_likes WHERE comment_id=$1 AND user_id=$2', [req.params.commentId, req.user.sub]);
    const count = await pool.query('SELECT COUNT(*)::int AS count FROM reel_comment_likes WHERE comment_id=$1', [req.params.commentId]);
    return res.json({ liked: false, likeCount: count.rows[0].count });
  } catch (error) { return next(error); }
});

router.post('/reels',async(req,res,next)=>{try{const {key,caption=''}=req.body||{};if(typeof key!=='string'||!key.startsWith(`reel/${req.user.sub}/`)||typeof caption!=='string'||caption.length>2200)return res.status(400).json({error:'INVALID_REEL'});const r=await pool.query(`INSERT INTO reels(author_id,caption,media_key,processing_status) VALUES($1,$2,$3,'ready') RETURNING id,caption,media_key,created_at`,[req.user.sub,caption,key]);res.status(201).json({id:r.rows[0].id,reel:r.rows[0]});}catch(e){next(e);}});
router.delete('/reels/:id',async(req,res,next)=>{try{const r=await pool.query('UPDATE reels SET deleted_at=NOW() WHERE id=$1 AND author_id=$2 AND deleted_at IS NULL RETURNING id',[req.params.id,req.user.sub]);if(!r.rowCount)return res.status(404).json({error:'REEL_NOT_FOUND'});return res.status(204).end();}catch(e){return next(e);}});
export default router;
