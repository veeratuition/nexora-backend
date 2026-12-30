import { Router } from 'express';
import { randomUUID, createHash, createHmac } from 'node:crypto';
import { requireAuth } from '../../middleware/auth.js';
import { pool } from '../../config/db.js';
const router = Router(); router.use(requireAuth);
const bucket = process.env.S3_BUCKET?.trim();
const storageConfigured = Boolean(bucket && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY && process.env.MEDIA_PUBLIC_BASE_URL && (process.env.S3_ENDPOINT || process.env.S3_REGION));
function hmac(key, value) { return createHmac('sha256', key).update(value).digest(); }
function sha(value) { return createHash('sha256').update(value).digest('hex'); }
function awsEncode(value) { return encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`); }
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
const mimeExt = { 'image/jpeg':'jpg','image/png':'png','image/webp':'webp','video/mp4':'mp4','video/quicktime':'mov','audio/m4a':'m4a','audio/aac':'aac','audio/mpeg':'mp3','audio/ogg':'ogg' };
router.post('/presign', async (req,res,next)=>{ try { if(!storageConfigured) return res.status(503).json({error:'OBJECT_STORAGE_NOT_CONFIGURED',message:'Configure S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_ENDPOINT/S3_REGION and MEDIA_PUBLIC_BASE_URL on the backend host.'}); const {contentType,byteSize,purpose='post'}=req.body||{}; if(!mimeExt[contentType] || !Number.isSafeInteger(byteSize) || byteSize<1 || byteSize>250*1024*1024 || !['post','reel','story','chat','avatar'].includes(purpose)) return res.status(400).json({error:'INVALID_MEDIA'}); const key=`${purpose}/${req.user.sub}/${new Date().toISOString().slice(0,10)}/${randomUUID()}.${mimeExt[contentType]}`;  const uploadUrl=createUploadUrl(key); res.json({key,uploadUrl,publicUrl:`${process.env.MEDIA_PUBLIC_BASE_URL?.replace(/\/$/,'')}/${key}`,expiresIn:300}); } catch(e){next(e);} });
router.post('/posts', async(req,res,next)=>{const cx=await pool.connect();try{const {key,caption='',visibility='public',mediaType='image',mimeType='image/jpeg',byteSize=1}=req.body||{};if(typeof key!=='string'||!key.startsWith(`post/${req.user.sub}/`)||!['image','video'].includes(mediaType)||typeof caption!=='string'||caption.length>2200||!Number.isSafeInteger(byteSize)||byteSize<1)return res.status(400).json({error:'INVALID_POST_MEDIA'});await cx.query('BEGIN');const post=await cx.query('INSERT INTO posts(author_id,caption,visibility) VALUES($1,$2,$3) RETURNING id',[req.user.sub,caption,visibility]);await cx.query('INSERT INTO post_media(post_id,storage_key,media_type,mime_type,byte_size) VALUES($1,$2,$3,$4,$5)',[post.rows[0].id,key,mediaType,mimeType,byteSize]);await cx.query('COMMIT');res.status(201).json({postId:post.rows[0].id,key});}catch(e){await cx.query('ROLLBACK');next(e);}finally{cx.release();}});
router.get('/reels',async(req,res,next)=>{try{const r=await pool.query(`SELECT r.id,r.caption,r.media_key,r.thumbnail_key,r.created_at,u.username,u.display_name FROM reels r JOIN users u ON u.id=r.author_id WHERE r.deleted_at IS NULL AND r.processing_status='ready' AND (r.author_id=$1 OR NOT u.is_private OR EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.following_id=r.author_id)) ORDER BY r.created_at DESC LIMIT 50`,[req.user.sub]);res.json({reels:r.rows});}catch(e){next(e);}});
router.post('/reels',async(req,res,next)=>{try{const {key,caption=''}=req.body||{};if(typeof key!=='string'||!key.startsWith(`reel/${req.user.sub}/`)||typeof caption!=='string'||caption.length>2200)return res.status(400).json({error:'INVALID_REEL'});const r=await pool.query(`INSERT INTO reels(author_id,caption,media_key,processing_status) VALUES($1,$2,$3,'ready') RETURNING id,caption,media_key,created_at`,[req.user.sub,caption,key]);res.status(201).json({id:r.rows[0].id,reel:r.rows[0]});}catch(e){next(e);}});
router.delete('/reels/:id',async(req,res,next)=>{try{const r=await pool.query('UPDATE reels SET deleted_at=NOW() WHERE id=$1 AND author_id=$2 AND deleted_at IS NULL RETURNING id',[req.params.id,req.user.sub]);if(!r.rowCount)return res.status(404).json({error:'REEL_NOT_FOUND'});return res.status(204).end();}catch(e){return next(e);}});
export default router;
