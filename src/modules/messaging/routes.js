import { Router } from 'express';
import { createHmac } from 'node:crypto';
import { sendIncomingCallPush, sendMessagePush } from '../../services/push.js';
import { requireAuth } from '../../middleware/auth.js';
import { pool } from '../../config/db.js';

const router = Router();
router.use(requireAuth);
const uid = (req) => req.user.sub;
const emitToConversation = (req, conversationId, event, payload) => {
  req.app.get('io')?.to(`conversation:${conversationId}`).emit(event, payload);
};


function publicMediaUrl(key) {
  const base = (process.env.MEDIA_PUBLIC_BASE_URL || '').trim().replace(/\/$/, '');
  if (!base || !key) return null;
  return `${base}/${String(key).split('/').map(encodeURIComponent).join('/')}`;
}
function mediaContentType(key, messageType) {
  const ext = String(key || '').split('.').pop()?.toLowerCase();
  if (messageType === 'video' || ['mp4','mov','m4v','webm'].includes(ext)) return ext === 'mov' ? 'video/quicktime' : 'video/mp4';
  if (messageType === 'audio' || ['m4a','aac','mp3','ogg','wav'].includes(ext)) return ({m4a:'audio/mp4',aac:'audio/aac',ogg:'audio/ogg',mp3:'audio/mpeg',wav:'audio/wav'})[ext] || 'audio/mp4';
  const types = { jpg:'image/jpeg', jpeg:'image/jpeg', png:'image/png', webp:'image/webp', pdf:'application/pdf' };
  return types[ext] || (messageType === 'file' ? 'application/octet-stream' : 'image/jpeg');
}
function serializeMessage(row) {
  const keys = Array.isArray(row.media_keys) && row.media_keys.length
    ? row.media_keys : (row.media_key ? [row.media_key] : []);
  const media = keys.map((key) => ({ id: key, key, mediaKey: key, url: publicMediaUrl(key),
    playbackUrl: publicMediaUrl(key), downloadUrl: publicMediaUrl(key),
    contentType: mediaContentType(key, row.message_type), mediaType: row.message_type }));
  const deleted = Boolean(row.deleted_at);
  const replyTo = row.reply_to_id ? { id: row.reply_to_id, text: row.reply_body || '', senderId: row.reply_sender_id || null, deletedAt: Boolean(row.reply_deleted_at) } : null;
  return { id: row.id, conversationId: row.conversation_id, senderId: row.sender_id,
    sender: { id: row.sender_id, username: row.username || null, displayName: row.display_name || null },
    text: deleted ? '' : (row.body || ''), body: deleted ? '' : (row.body || ''),
    messageType: row.message_type, mediaId: keys[0] || null, mediaIds: keys,
    media, replyTo, createdAt: row.created_at, editedAt: row.edited_at,
    deletedAt: row.deleted_at, deliveredAt: row.delivered_at, readAt: row.read_at,
    clientMessageId: row.client_message_id };
}

async function isMember(conversationId, userId, db = pool) {
  const result = await db.query(
    'SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2',
    [conversationId, userId],
  );
  return result.rowCount > 0;
}

router.post('/devices/push-token', async (req, res, next) => {
  try {
    const token = String(req.body?.token || '').trim();
    const platform = req.body?.platform;
    if (token.length < 20 || !['android', 'ios', 'web'].includes(platform)) {
      return res.status(400).json({ error: 'INVALID_PUSH_TOKEN' });
    }
    await pool.query(
      `INSERT INTO push_devices(user_id,token,platform)
       VALUES($1,$2,$3)
       ON CONFLICT(token) DO UPDATE SET user_id=EXCLUDED.user_id,
         platform=EXCLUDED.platform, updated_at=NOW()`,
      [uid(req), token, platform],
    );
    return res.status(201).json({ ok: true });
  } catch (error) { return next(error); }
});

router.delete('/devices/push-token', async (req, res, next) => {
  try {
    await pool.query('DELETE FROM push_devices WHERE user_id=$1 AND token=$2',
      [uid(req), String(req.body?.token || '')]);
    return res.json({ ok: true });
  } catch (error) { return next(error); }
});

router.get('/conversations', async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT c.id,c.kind,c.title,c.updated_at,
        ARRAY(SELECT cm2.user_id::text FROM conversation_members cm2
          WHERE cm2.conversation_id=c.id ORDER BY cm2.joined_at) AS participant_ids,
        (SELECT json_build_object('id',u.id,'username',u.username,'displayName',u.display_name,'photoUrl',u.avatar_key,'avatarKey',u.avatar_key)
          FROM conversation_members cm2 JOIN users u ON u.id=cm2.user_id
          WHERE cm2.conversation_id=c.id AND cm2.user_id<>$1 LIMIT 1) AS peer,
        (SELECT cm2.user_id FROM conversation_members cm2
         WHERE cm2.conversation_id=c.id AND cm2.user_id<>$1 LIMIT 1) AS peer_id,
        (SELECT json_build_object('id',m.id,'sender_id',m.sender_id,'body',m.body,
          'message_type',m.message_type,'created_at',m.created_at)
         FROM messages m WHERE m.conversation_id=c.id AND m.deleted_at IS NULL
         ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS last_message,
        (SELECT COUNT(*)::int FROM messages m
         WHERE m.conversation_id=c.id AND m.sender_id<>$1 AND m.deleted_at IS NULL
           AND m.created_at>GREATEST(COALESCE(cm.last_read_at,'epoch'::timestamptz), COALESCE(cm.cleared_at,'epoch'::timestamptz))) AS unread_count
       FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id
       WHERE cm.user_id=$1 AND cm.hidden_at IS NULL ORDER BY c.updated_at DESC,c.id DESC LIMIT 100`,
      [uid(req)],
    );
    const conversations = result.rows.map((row) => ({
      ...row,
      peer: row.peer ? { ...row.peer, photoUrl: publicMediaUrl(row.peer.photoUrl) } : row.peer,
    }));
    return res.json({ conversations });
  } catch (error) { return next(error); }
});

router.post('/direct/:username', async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query('SELECT id FROM users WHERE username=$1',
      [String(req.params.username).toLowerCase()]);
    if (!target.rowCount || target.rows[0].id === uid(req)) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'USER_NOT_FOUND' });
    }
    const other = target.rows[0].id;
    const existing = await client.query(
      `SELECT c.id FROM conversations c
       JOIN conversation_members a ON a.conversation_id=c.id AND a.user_id=$1
       JOIN conversation_members b ON b.conversation_id=c.id AND b.user_id=$2
       WHERE c.kind='direct'
         AND (SELECT COUNT(*) FROM conversation_members x WHERE x.conversation_id=c.id)=2
       LIMIT 1`, [uid(req), other]);
    let conversationId = existing.rows[0]?.id;
    if (!conversationId) {
      const created = await client.query(
        "INSERT INTO conversations(kind,created_by) VALUES('direct',$1) RETURNING id", [uid(req)]);
      conversationId = created.rows[0].id;
      await client.query(
        'INSERT INTO conversation_members(conversation_id,user_id) VALUES($1,$2),($1,$3)',
        [conversationId, uid(req), other]);
    }
    await client.query('COMMIT');
    return res.status(201).json({ conversationId });
  } catch (error) {
    await client.query('ROLLBACK');
    return next(error);
  } finally { client.release(); }
});


// Start or reuse a direct conversation from a profile/contact result.
async function findOrCreateDirectConversation(client, currentUserId, otherUserId) {
  if (otherUserId === currentUserId) {
    const error = new Error('CANNOT_MESSAGE_SELF'); error.status = 400; throw error;
  }
  const existing = await client.query(
    `SELECT c.id FROM conversations c
     JOIN conversation_members a ON a.conversation_id=c.id AND a.user_id=$1
     JOIN conversation_members b ON b.conversation_id=c.id AND b.user_id=$2
     WHERE c.kind='direct'
       AND (SELECT COUNT(*) FROM conversation_members x WHERE x.conversation_id=c.id)=2
     LIMIT 1`, [currentUserId, otherUserId]);
  if (existing.rows[0]) return existing.rows[0].id;
  const created = await client.query(
    "INSERT INTO conversations(kind,created_by) VALUES('direct',$1) RETURNING id", [currentUserId]);
  const conversationId = created.rows[0].id;
  await client.query(
    'INSERT INTO conversation_members(conversation_id,user_id) VALUES($1,$2),($1,$3)',
    [conversationId, currentUserId, otherUserId]);
  return conversationId;
}

router.post('/conversations', async (req, res, next) => {
  const participantIds = req.body?.participantIds;
  if (!Array.isArray(participantIds) || participantIds.length !== 1 || typeof participantIds[0] !== 'string') {
    return res.status(400).json({ error: 'INVALID_DIRECT_CONVERSATION' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query('SELECT id FROM users WHERE id::text=$1', [participantIds[0]]);
    if (!target.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'USER_NOT_FOUND' }); }
    const conversationId = await findOrCreateDirectConversation(client, uid(req), target.rows[0].id);
    await client.query('COMMIT');
    return res.status(201).json({ id: conversationId });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    if (error.status) return res.status(error.status).json({ error: error.message });
    return next(error);
  } finally { client.release(); }
});

router.post('/direct-by-phone', async (req, res, next) => {
  let phone = String(req.body?.phoneNumber || '').trim().replace(/[^0-9+]/g, '');
  if (phone.startsWith('00')) phone = `+${phone.slice(2)}`;
  if (!phone.startsWith('+')) {
    if (/^[6-9]\d{9}$/.test(phone)) phone = `+91${phone}`;
    else if (/^0[6-9]\d{9}$/.test(phone)) phone = `+91${phone.slice(1)}`;
    else if (/^91[6-9]\d{9}$/.test(phone)) phone = `+${phone}`;
  }
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) return res.status(400).json({ error: 'INVALID_PHONE_NUMBER' });
  const secret = process.env.CONTACT_MATCH_SECRET;
  if (!secret) return res.status(503).json({ error: 'CONTACT_MATCH_NOT_CONFIGURED' });
  const normalized = phone.startsWith('+') ? phone : `+${phone}`;
  const hash = createHmac('sha256', secret).update(normalized).digest('hex');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query('SELECT id FROM users WHERE phone_hash=$1', [hash]);
    if (!target.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'USER_NOT_FOUND' }); }
    const conversationId = await findOrCreateDirectConversation(client, uid(req), target.rows[0].id);
    await client.query('COMMIT');
    return res.status(201).json({ id: conversationId });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    if (error.status) return res.status(error.status).json({ error: error.message });
    return next(error);
  } finally { client.release(); }
});

router.get('/conversations/:id', async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT c.id,c.kind,c.title,c.updated_at,
        cm.muted_until, cm.cleared_at,
        ARRAY(SELECT cm2.user_id::text FROM conversation_members cm2
          WHERE cm2.conversation_id=c.id ORDER BY cm2.joined_at) AS participant_ids,
        COALESCE((SELECT json_agg(json_build_object('id',u.id,'username',u.username,'displayName',u.display_name,'photoUrl',u.avatar_key,'avatarKey',u.avatar_key))
          FROM conversation_members cm2 JOIN users u ON u.id=cm2.user_id
          WHERE cm2.conversation_id=c.id AND cm2.user_id<>$2),'[]'::json) AS participants,
        (SELECT json_build_object('id',u.id,'username',u.username,'displayName',u.display_name,'photoUrl',u.avatar_key,'avatarKey',u.avatar_key,
          'presence',json_build_object('online',COALESCE(up.updated_at > NOW() - INTERVAL '90 seconds',FALSE),'lastSeenAt',up.last_seen_at))
          FROM conversation_members cm2 JOIN users u ON u.id=cm2.user_id
          LEFT JOIN user_presence up ON up.user_id=u.id
          WHERE cm2.conversation_id=c.id AND cm2.user_id<>$2 LIMIT 1) AS peer,
        EXISTS(SELECT 1 FROM blocked_users b JOIN conversation_members peer ON peer.conversation_id=c.id AND peer.user_id<>$2
          WHERE b.blocker_id=$2 AND b.blocked_user_id=peer.user_id) AS blocked
       FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id
       WHERE c.id=$1 AND cm.user_id=$2`, [req.params.id, uid(req)]);
    if (!result.rowCount) return res.sendStatus(404);
    const row = result.rows[0];
    const peer = row.peer ? { ...row.peer, photoUrl: publicMediaUrl(row.peer.photoUrl) } : row.peer;
    const participants = (row.participants || []).map((item) => ({
      ...item, photoUrl: publicMediaUrl(item.photoUrl),
    }));
    return res.json({ conversation: { ...row, peer, participants, current_user_id: uid(req), muted: Boolean(row.muted_until && new Date(row.muted_until) > new Date()) } });
  } catch (error) { return next(error); }
});

router.get('/:id/messages', async (req, res, next) => {
  try {
    const conversationId = req.params.id;
    const userId = uid(req);
    if (!await isMember(conversationId, userId)) return res.sendStatus(404);

    // Flutter requests `cursor` and `limit`; accept the older `before` name too.
    // Cursor carries timestamp + UUID so messages sharing a timestamp are not skipped.
    const rawCursor = String(req.query.cursor || req.query.before || '');
    const [cursorTime, cursorId] = rawCursor ? rawCursor.split('|', 2) : [];
    const before = cursorTime && !Number.isNaN(Date.parse(cursorTime)) ? cursorTime : null;
    const beforeId = before && cursorId && /^[0-9a-f-]{36}$/i.test(cursorId) ? cursorId : null;
    const limit = Math.max(1, Math.min(100, Number.parseInt(String(req.query.limit || '40'), 10) || 40));

    const result = await pool.query(
      `SELECT m.*,u.username,u.display_name,
        reply.id AS reply_to_id, reply.body AS reply_body, reply.sender_id AS reply_sender_id,
        reply.deleted_at AS reply_deleted_at,
        CASE WHEN m.sender_id=$2 THEN
          (SELECT MAX(mr.delivered_at) FROM message_receipts mr WHERE mr.message_id=m.id)
          ELSE NULL END AS delivered_at,
        CASE WHEN m.sender_id=$2 THEN
          (SELECT MAX(mr.read_at) FROM message_receipts mr WHERE mr.message_id=m.id)
          ELSE NULL END AS read_at
       FROM messages m JOIN users u ON u.id=m.sender_id
       LEFT JOIN messages reply ON reply.id=m.reply_to
       WHERE m.conversation_id=$1
         -- A clear/delete is per-member: never return messages created before
         -- this member's clear watermark, even on a fresh history request.
         AND m.created_at > COALESCE((
           SELECT cm.cleared_at FROM conversation_members cm
           WHERE cm.conversation_id=$1 AND cm.user_id=$2
         ), 'epoch'::timestamptz)
         AND ($3::timestamptz IS NULL OR m.created_at<$3::timestamptz
              OR ($4::uuid IS NOT NULL AND m.created_at=$3::timestamptz AND m.id<$4::uuid))
         AND NOT EXISTS (SELECT 1 FROM message_hidden_for h WHERE h.message_id=m.id AND h.user_id=$2)
       ORDER BY m.created_at DESC,m.id DESC LIMIT $5`,
      [conversationId, userId, before, beforeId, limit]);
    const rows = result.rows;
    const messages = rows.slice().reverse().map(serializeMessage);
    const oldest = rows.length === limit ? rows[rows.length - 1] : null;
    const nextCursor = oldest
      ? `${new Date(oldest.created_at).toISOString()}|${oldest.id}`
      : null;
    const peerRead = await pool.query(
      `SELECT MAX(last_read_at) AS peer_last_read_at
       FROM conversation_members
       WHERE conversation_id=$1 AND user_id<>$2`,
      [conversationId, userId]);
    return res.json({
      messages,
      items: messages,
      nextCursor,
      peerLastReadAt: peerRead.rows[0]?.peer_last_read_at || null,
    });
  } catch (error) { return next(error); }
});

router.post('/:id/messages', async (req, res, next) => {
  const client = await pool.connect();
  try {
    const conversationId = req.params.id;
    if (!await isMember(conversationId, uid(req), client)) return res.sendStatus(404);
    const blocked = await client.query(
      `SELECT 1 FROM blocked_users b JOIN conversation_members peer
         ON peer.conversation_id=$1 AND peer.user_id=b.blocked_user_id
       WHERE b.blocker_id=peer.user_id AND b.blocked_user_id=$2
       UNION ALL
       SELECT 1 FROM blocked_users b JOIN conversation_members peer
         ON peer.conversation_id=$1 AND peer.user_id=b.blocker_id
       WHERE b.blocker_id=$2 AND b.blocked_user_id=peer.user_id LIMIT 1`,
      [conversationId, uid(req)],
    );
    if (blocked.rowCount) return res.status(403).json({error:'USER_BLOCKED'});
    const body = String(req.body?.body ?? req.body?.text ?? '').trim();
    const suppliedKeys = Array.isArray(req.body?.mediaIds) ? req.body.mediaIds : [];
    const mediaKey = req.body?.mediaKey || req.body?.mediaId || suppliedKeys[0] || null;
    const mediaKeys = [...new Set([...(suppliedKeys.filter((v) => typeof v === 'string')), ...(mediaKey ? [mediaKey] : [])])];
    const inferredType = mediaKey ? ( /\.(mp4|mov|m4v|webm)$/i.test(mediaKey) ? 'video' : /\.(m4a|aac|mp3|ogg|wav)$/i.test(mediaKey) ? 'audio' : 'image') : 'text';
    const type = req.body?.messageType || inferredType;
    const replyToMessageId = req.body?.replyToMessageId || req.body?.replyTo || null;
    const clientMessageId = req.body?.clientMessageId == null ? null : String(req.body.clientMessageId).slice(0, 100);
    if (!body && mediaKeys.length === 0) return res.status(400).json({ error: 'EMPTY_MESSAGE' });
    if (body.length > 10000) return res.status(400).json({ error: 'MESSAGE_TOO_LONG' });
    if (!['text', 'image', 'video', 'audio', 'file'].includes(type)) return res.status(400).json({ error: 'INVALID_MESSAGE_TYPE' });
    if (mediaKeys.length > 25 || mediaKeys.some((key) => !key.startsWith(`chat/${uid(req)}/`) || key.length > 1024)) return res.status(400).json({ error: 'INVALID_MEDIA_KEY' });
    if (replyToMessageId) {
      const reply = await client.query('SELECT id FROM messages WHERE id=$1 AND conversation_id=$2 AND deleted_at IS NULL', [replyToMessageId, conversationId]);
      if (!reply.rowCount) return res.status(404).json({ error: 'REPLY_MESSAGE_NOT_FOUND' });
    }
    await client.query('BEGIN');
    let result; let created = true;
    if (clientMessageId) {
      result = await client.query(
        `INSERT INTO messages(conversation_id,sender_id,message_type,body,media_key,media_keys,reply_to,client_message_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT(sender_id,client_message_id) WHERE client_message_id IS NOT NULL DO NOTHING RETURNING *`,
        [conversationId, uid(req), type, body, mediaKeys[0] || null, mediaKeys, replyToMessageId, clientMessageId]);
      if (!result.rowCount) {
        created = false;
        result = await client.query('SELECT * FROM messages WHERE sender_id=$1 AND client_message_id=$2', [uid(req), clientMessageId]);
      }
    } else {
      result = await client.query(
        `INSERT INTO messages(conversation_id,sender_id,message_type,body,media_key,media_keys,reply_to)
         VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [conversationId, uid(req), type, body, mediaKeys[0] || null, mediaKeys, replyToMessageId]);
    }
    const messageRow = result.rows[0];
    if (!messageRow || messageRow.conversation_id !== conversationId) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'IDEMPOTENCY_KEY_REUSED' });
    }
    await client.query('UPDATE conversations SET updated_at=NOW() WHERE id=$1', [conversationId]);
    const recipients = await client.query(
      'SELECT user_id FROM conversation_members WHERE conversation_id=$1 AND user_id<>$2',
      [conversationId, uid(req)]);
    const sender = await client.query('SELECT COALESCE(display_name, username) AS name FROM users WHERE id=$1', [uid(req)]);
    await client.query(
      `INSERT INTO message_receipts(message_id,user_id)
       SELECT $1,user_id FROM conversation_members WHERE conversation_id=$2 AND user_id<>$3
       ON CONFLICT(message_id,user_id) DO NOTHING`, [messageRow.id, conversationId, uid(req)]);
    await client.query('COMMIT');
    const full = await pool.query(
      `SELECT m.*,u.username,u.display_name,reply.id AS reply_to_id,reply.body AS reply_body,reply.sender_id AS reply_sender_id,reply.deleted_at AS reply_deleted_at
       FROM messages m JOIN users u ON u.id=m.sender_id LEFT JOIN messages reply ON reply.id=m.reply_to WHERE m.id=$1`, [messageRow.id]);
    const message = serializeMessage(full.rows[0] || messageRow);
    const payload = { message, ...message, conversationId, senderId: uid(req) };
    if (created) {
      emitToConversation(req, conversationId, 'message:new', payload);
      emitToConversation(req, conversationId, 'message:created', payload);
      for (const recipient of recipients.rows) req.app.get('io')?.to(`user:${recipient.user_id}`).emit('conversation:updated', { conversationId, message });
      // Messages remain persisted and available over realtime; FCM is sent only
      // to conversation members whose mute window has expired.
      try {
        const recipientIds = recipients.rows.map((row) => row.user_id);
        if (recipientIds.length) {
          const devices = await pool.query(
            `SELECT pd.token FROM push_devices pd
             JOIN conversation_members cm ON cm.user_id=pd.user_id
             WHERE cm.conversation_id=$1 AND pd.user_id = ANY($2::uuid[])
               AND (cm.muted_until IS NULL OR cm.muted_until <= NOW())`,
            [conversationId, recipientIds]);
          await sendMessagePush(devices.rows.map((row) => row.token), {
            conversationId, messageId: message.id, senderId: uid(req),
            senderName: sender.rows[0]?.name || 'NEXORA user',
            messageType: type, preview: type === 'audio' ? 'Voice message' : (body || 'You received a message'),
          });
        }
      } catch (pushError) { console.error('Message push failed:', pushError.message); }
    }
    return res.status(created ? 201 : 200).json({ message, data: message, deduplicated: !created });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    return next(error);
  } finally { client.release(); }
});

router.post('/:id/messages/delivered-batch', async (req, res, next) => {
  try {
    const conversationId = req.params.id;
    if (!await isMember(conversationId, uid(req))) return res.sendStatus(404);
    const ids = Array.isArray(req.body?.messageIds)
      ? [...new Set(req.body.messageIds.filter((id) => typeof id === 'string'))].slice(0, 100)
      : [];
    if (!ids.length) return res.json({ ok: true, updated: 0 });
    const result = await pool.query(
      `UPDATE message_receipts mr SET delivered_at=COALESCE(mr.delivered_at,NOW())
       FROM messages m WHERE mr.message_id=m.id AND m.id=ANY($1::uuid[])
         AND m.conversation_id=$2 AND mr.user_id=$3 AND m.sender_id<>$3
       RETURNING m.id AS message_id,m.sender_id,mr.delivered_at`,
      [ids, conversationId, uid(req)]);
    for (const row of result.rows) {
      req.app.get('io')?.to(`user:${row.sender_id}`).emit('message:delivered', {
        conversationId, id: row.message_id, messageId: row.message_id, deliveredAt: row.delivered_at,
      });
    }
    return res.json({
      ok: true,
      updated: result.rowCount,
      messageIds: result.rows.map((row) => row.message_id),
      acknowledged: result.rows.map((row) => ({
        id: row.message_id,
        deliveredAt: row.delivered_at,
      })),
    });
  } catch (error) { return next(error); }
});

router.patch('/:id/messages/:messageId', async (req, res, next) => {
  try {
    const text = String(req.body?.text ?? req.body?.body ?? '').trim();
    if (!text || text.length > 10000) return res.status(400).json({ error: 'INVALID_MESSAGE_TEXT' });
    const result = await pool.query(
      `UPDATE messages SET body=$3,edited_at=NOW() WHERE id=$1 AND conversation_id=$2 AND sender_id=$4 AND deleted_at IS NULL AND message_type='text' RETURNING id,conversation_id,sender_id,body,edited_at`,
      [req.params.messageId, req.params.id, text, uid(req)]);
    if (!result.rowCount) return res.status(404).json({ error: 'MESSAGE_NOT_FOUND' });
    const row = result.rows[0];
    const payload = { id: row.id, conversationId: row.conversation_id, text: row.body, editedAt: row.edited_at };
    emitToConversation(req, req.params.id, 'message:updated', payload);
    return res.json({ message: payload, data: payload });
  } catch (error) { return next(error); }
});

router.delete('/:id/messages/:messageId', async (req, res, next) => {
  try {
    const conversationId = req.params.id;
    const messageId = req.params.messageId;
    const userId = uid(req);
    if (!await isMember(conversationId, userId)) return res.sendStatus(404);
    const rawFlag = req.query.forEveryone ?? req.body?.forEveryone;
    const forEveryone = String(rawFlag ?? '').toLowerCase() === 'true';
    const existing = await pool.query(
      'SELECT id,sender_id,deleted_at FROM messages WHERE id=$1 AND conversation_id=$2',
      [messageId, conversationId],
    );
    if (!existing.rowCount) return res.status(404).json({ error: 'MESSAGE_NOT_FOUND' });
    const row = existing.rows[0];
    if (forEveryone) {
      if (row.sender_id !== userId) return res.status(403).json({ error: 'ONLY_SENDER_CAN_DELETE_FOR_EVERYONE' });
      if (!row.deleted_at) {
        await pool.query(
          `UPDATE messages SET deleted_at=NOW(),body='',media_key=NULL,media_keys='{}'::text[]
           WHERE id=$1 AND conversation_id=$2 AND sender_id=$3 AND deleted_at IS NULL`,
          [messageId, conversationId, userId],
        );
        const payload = { id: messageId, conversationId, forEveryone: true };
        emitToConversation(req, conversationId, 'message:deleted', payload);
      }
      return res.json({ ok: true, id: messageId, conversationId, forEveryone: true, alreadyDeleted: Boolean(row.deleted_at) });
    }
    await pool.query(
      `INSERT INTO message_hidden_for(message_id,user_id) VALUES($1,$2)
       ON CONFLICT(message_id,user_id) DO UPDATE SET hidden_at=EXCLUDED.hidden_at`,
      [messageId, userId],
    );
    const hiddenPayload = { id: messageId, conversationId, userId, forEveryone: false };
    req.app.get('io')?.to(`user:${userId}`).emit('message:hidden', hiddenPayload);
    return res.json({ ok: true, ...hiddenPayload });
  } catch (error) { return next(error); }
});

router.post('/:id/read', async (req, res, next) => {
  try {
    const conversationId = req.params.id;
    if (!await isMember(conversationId, uid(req))) return res.sendStatus(404);
    await pool.query('UPDATE conversation_members SET last_read_at=NOW() WHERE conversation_id=$1 AND user_id=$2',
      [conversationId, uid(req)]);
    const result = await pool.query(
      `INSERT INTO message_receipts(message_id,user_id,delivered_at,read_at)
       SELECT id,$2,NOW(),NOW() FROM messages
       WHERE conversation_id=$1 AND sender_id<>$2 AND deleted_at IS NULL
       ON CONFLICT(message_id,user_id)
       DO UPDATE SET delivered_at=COALESCE(message_receipts.delivered_at,NOW()),
                     read_at=COALESCE(message_receipts.read_at,NOW())
       RETURNING message_id, delivered_at, read_at`,
      [conversationId, uid(req)]);
    const readAt = new Date().toISOString();
    const readPayload = {
      conversationId,
      userId: uid(req),
      readerId: uid(req),
      messageIds: result.rows.map((row) => row.message_id),
      readAt,
    };
    // Emit to the conversation for open chat views and directly to each sender
    // so read receipts also arrive when the sender is viewing another screen.
    emitToConversation(req, conversationId, 'messages:read', readPayload);
    emitToConversation(req, conversationId, 'message:read', readPayload);
    const senders = await pool.query(
      `SELECT DISTINCT sender_id FROM messages
       WHERE id=ANY($1::uuid[]) AND sender_id<>$2`,
      [readPayload.messageIds, uid(req)]);
    for (const row of senders.rows) {
      req.app.get('io')?.to(`user:${row.sender_id}`).emit('message:read', readPayload);
    }
    return res.json({ ok: true, updated: result.rowCount, readAt, messageIds: readPayload.messageIds });
  } catch (error) { return next(error); }
});

router.get('/calls/ice-servers', async (req, res) => {
  const urls = (process.env.TURN_URLS || '').split(',').map((v) => v.trim()).filter(Boolean);
  const secret = process.env.TURN_SHARED_SECRET;
  const ttl = Math.max(300, Math.min(86400, Number(process.env.TURN_CREDENTIAL_TTL_SECONDS || 3600)));
  if (!urls.length || !secret) {
    res.set('Cache-Control', 'no-store');
    return res.json({ iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] });
  }
  const crypto = await import('node:crypto');
  const username = `${Math.floor(Date.now() / 1000) + ttl}:${uid(req)}`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  res.set('Cache-Control', 'no-store');
  return res.json({ iceServers: [
    { urls: ['stun:stun.l.google.com:19302'] }, { urls, username, credential },
  ] });
});

router.post('/calls', async (req, res, next) => {
  try {
    const { calleeId, callType, conversationId } = req.body || {};
    if (!calleeId || !['audio', 'video'].includes(callType) || calleeId === uid(req)) {
      return res.status(400).json({ error: 'INVALID_CALL' });
    }
    if (conversationId && (!await isMember(conversationId, uid(req)) || !await isMember(conversationId, calleeId))) {
      return res.status(403).json({ error: 'CALL_NOT_ALLOWED' });
    }
    const blockCheck = await pool.query(
      `SELECT 1 FROM blocked_users WHERE (blocker_id=$1 AND blocked_user_id=$2)
       OR (blocker_id=$2 AND blocked_user_id=$1) LIMIT 1`, [uid(req), calleeId]);
    if (blockCheck.rowCount) return res.status(403).json({ error: 'USER_BLOCKED' });
    // Prevent simultaneous active sessions for either participant. Expired
    // ringing/accepted sessions are closed before checking for a new call.
    await pool.query(
      `UPDATE call_sessions SET status=CASE WHEN status='ringing' THEN 'missed' ELSE 'ended' END, ended_at=COALESCE(ended_at,NOW())
       WHERE status IN ('ringing','accepted') AND started_at < NOW() - INTERVAL '2 minutes'`,
    );
    const busy = await pool.query(
      `SELECT id FROM call_sessions WHERE status IN ('ringing','accepted')
       AND (caller_id IN ($1,$2) OR callee_id IN ($1,$2)) LIMIT 1`, [uid(req), calleeId],
    );
    if (busy.rowCount) return res.status(409).json({ error: 'USER_BUSY', callId: busy.rows[0].id });
    const result = await pool.query(
      `INSERT INTO call_sessions(caller_id,callee_id,call_type,conversation_id)
       VALUES($1,$2,$3,$4) RETURNING *`, [uid(req), calleeId, callType, conversationId || null]);
    const caller = await pool.query('SELECT username,display_name FROM users WHERE id=$1', [uid(req)]);
    const incoming = {
      type: 'call',
      callId: result.rows[0].id,
      callerId: uid(req),
      fromUserId: uid(req),
      actorId: uid(req),
      conversationId: conversationId || null,
      callerName: caller.rows[0]?.display_name || caller.rows[0]?.username || 'NEXORA user',
      actorName: caller.rows[0]?.display_name || caller.rows[0]?.username || 'NEXORA user',
      media: callType,
      callType,
      createdAt: result.rows[0].started_at,
    };
    req.app.get('io')?.to(`user:${calleeId}`).emit('call:incoming', incoming);
    const devices = await pool.query('SELECT token FROM push_devices WHERE user_id=$1', [calleeId]);
    try { await sendIncomingCallPush(devices.rows.map((row) => row.token), { type: 'incoming_call', ...incoming }); }
    catch (pushError) { console.error('Incoming call push failed:', pushError.message); }
    return res.status(201).json({ call: result.rows[0] });
  } catch (error) { return next(error); }
});

// Conversation actions used by the Flutter chat menu.
// Compatibility endpoints used by the Flutter call controller. All state
// transitions are participant-scoped and idempotent.
router.get('/calls/:id/ice-config', async (req, res, next) => {
  try {
    const allowed = await pool.query(
      `SELECT 1 FROM call_sessions WHERE id=$1 AND (caller_id=$2 OR callee_id=$2)`,
      [req.params.id, uid(req)],
    );
    if (!allowed.rowCount) return res.sendStatus(404);
    const urls = (process.env.TURN_URLS || '').split(',').map((v) => v.trim()).filter(Boolean);
    const secret = process.env.TURN_SHARED_SECRET;
    const ttl = Math.max(300, Math.min(86400, Number(process.env.TURN_CREDENTIAL_TTL_SECONDS || 3600)));
    const iceServers = [{ urls: ['stun:stun.l.google.com:19302'] }];
    if (urls.length && secret) {
      const username = `${Math.floor(Date.now() / 1000) + ttl}:${uid(req)}`;
      const credential = createHmac('sha1', secret).update(username).digest('base64');
      iceServers.push({ urls, username, credential });
    }
    res.set('Cache-Control', 'no-store');
    return res.json({ data: { iceServers } });
  } catch (error) { return next(error); }
});

router.post('/calls/:id/answer', async (req, res, next) => {
  try {
    const result = await pool.query(
      `UPDATE call_sessions SET status='accepted', answered_at=COALESCE(answered_at,NOW()), last_heartbeat_at=NOW()
       WHERE id=$1 AND callee_id=$2 AND status='ringing' RETURNING *`,
      [req.params.id, uid(req)],
    );
    if (!result.rowCount) {
      const existing = await pool.query(
        `SELECT * FROM call_sessions WHERE id=$1 AND (caller_id=$2 OR callee_id=$2)`,
        [req.params.id, uid(req)],
      );
      if (!existing.rowCount || existing.rows[0].status !== 'accepted') return res.status(409).json({ error: 'CALL_NOT_ANSWERABLE' });
      return res.json({ data: existing.rows[0] });
    }
    const call = result.rows[0];
    const event = { callId: call.id, status: 'accepted', byUserId: uid(req) };
    req.app.get('io')?.to(`user:${call.caller_id}`).emit('call:status', event);
    req.app.get('io')?.to(`user:${call.callee_id}`).emit('call:status', event);
    return res.json({ data: call });
  } catch (error) { return next(error); }
});

router.post('/calls/:id/end', async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || 'ended').toLowerCase();
    const status = reason === 'timeout' ? 'missed' : reason === 'declined' ? 'declined' : 'ended';
    const result = await pool.query(
      `UPDATE call_sessions SET status=$2, ended_at=COALESCE(ended_at,NOW())
       WHERE id=$1 AND (caller_id=$3 OR callee_id=$3)
         AND status IN ('ringing','accepted') RETURNING *`,
      [req.params.id, status, uid(req)],
    );
    if (!result.rowCount) {
      const existing = await pool.query('SELECT * FROM call_sessions WHERE id=$1 AND (caller_id=$2 OR callee_id=$2)', [req.params.id, uid(req)]);
      if (!existing.rowCount) return res.sendStatus(404);
      return res.json({ data: existing.rows[0] });
    }
    const call = result.rows[0];
    const event = { callId: call.id, status, byUserId: uid(req) };
    const io = req.app.get('io');
    io?.to(`user:${call.caller_id}`).emit('call:status', event);
    io?.to(`user:${call.callee_id}`).emit('call:status', event);
    io?.to(`user:${call.caller_id}`).emit('call:ended', event);
    io?.to(`user:${call.callee_id}`).emit('call:ended', event);
    return res.json({ data: call });
  } catch (error) { return next(error); }
});

router.post('/:id/actions', async (req, res, next) => {
  const client = await pool.connect();
  try {
    const conversationId = req.params.id;
    const userId = uid(req);
    const requestedAction = String(req.body?.action || req.params.action || '').toLowerCase();
    const action = ({ mute_notifications: 'mute', unmute_notifications: 'unmute', block_user: 'block', unblock_user: 'unblock', delete_chat: 'delete', clear_chat: 'clear' })[requestedAction] || requestedAction;
    await client.query('BEGIN');
    const membership = await client.query(
      `SELECT cm.user_id, peer.user_id AS peer_id
       FROM conversation_members cm
       LEFT JOIN LATERAL (SELECT user_id FROM conversation_members x
         WHERE x.conversation_id=cm.conversation_id AND x.user_id<>cm.user_id LIMIT 1) peer ON TRUE
       WHERE cm.conversation_id=$1 AND cm.user_id=$2 FOR UPDATE OF cm`,
      [conversationId, userId],
    );
    if (!membership.rowCount) { await client.query('ROLLBACK'); return res.sendStatus(404); }
    const peerId = membership.rows[0].peer_id;
    let data = {};
    if (action === 'clear') {
      const r = await client.query(
        `UPDATE conversation_members SET cleared_at=NOW(),last_read_at=NOW()
         WHERE conversation_id=$1 AND user_id=$2 RETURNING cleared_at`, [conversationId,userId]);
      data = { clearedAt: r.rows[0].cleared_at };
    } else if (action === 'delete') {
      const r = await client.query(
        `UPDATE conversation_members SET hidden_at=NOW() WHERE conversation_id=$1 AND user_id=$2 RETURNING hidden_at`,
        [conversationId,userId]);
      data = { deletedAt: r.rows[0].hidden_at };
    } else if (action === 'mute' || action === 'unmute') {
      let mutedUntil = null;
      if (action === 'mute' && req.body?.muted !== false) {
        const duration = String(req.body?.duration || 'always').toLowerCase();
        const intervals = { '8_hours': "NOW() + INTERVAL '8 hours'", '1_week': "NOW() + INTERVAL '7 days'", 'always': "'infinity'::timestamptz" };
        if (!intervals[duration]) { await client.query('ROLLBACK'); return res.status(400).json({error:'INVALID_MUTE_DURATION'}); }
        const r = await client.query(`UPDATE conversation_members SET muted_until=${intervals[duration]} WHERE conversation_id=$1 AND user_id=$2 RETURNING muted_until`,[conversationId,userId]);
        mutedUntil = r.rows[0].muted_until;
      } else {
        await client.query('UPDATE conversation_members SET muted_until=NULL WHERE conversation_id=$1 AND user_id=$2',[conversationId,userId]);
      }
      data = { muted: action === 'mute' && req.body?.muted !== false, mutedUntil };
    } else if (action === 'block' || action === 'unblock') {
      if (!peerId) { await client.query('ROLLBACK'); return res.status(400).json({error:'BLOCK_REQUIRES_DIRECT_CONVERSATION'}); }
      if (action === 'block' && req.body?.blocked !== false) {
        await client.query('INSERT INTO blocked_users(blocker_id,blocked_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[userId,peerId]);
      } else {
        await client.query('DELETE FROM blocked_users WHERE blocker_id=$1 AND blocked_user_id=$2',[userId,peerId]);
      }
      data = { blocked: action === 'block' && req.body?.blocked !== false };
    } else if (action === 'report') {
      // Reporting is not silently accepted without an existing report schema.
      await client.query('ROLLBACK');
      return res.status(501).json({error:'REPORTING_NOT_CONFIGURED'});
    } else {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'UNSUPPORTED_CONVERSATION_ACTION' });
    }
    await client.query('COMMIT');
    const io = req.app.get('io');
    io?.to(`user:${userId}`).emit(action === 'delete' ? 'conversation:deleted' : action === 'clear' ? 'conversation:cleared' : 'conversation:action', {conversationId,userId,action,...data});
    if (peerId && action === 'block') io?.to(`user:${peerId}`).emit('user:blocked', {userId});
    return res.json({ok:true,action,data,...data});
  } catch (error) {
    await client.query('ROLLBACK').catch(()=>{});
    return next(error);
  } finally { client.release(); }
});

// Keep the static history route before /calls/:id so Express does not
// interpret the word 'history' as a call UUID.
router.get('/calls/history', async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT c.id,c.conversation_id AS "conversationId",
        c.call_type AS media,c.status,c.started_at AS "createdAt",
        c.answered_at AS "answeredAt",c.ended_at AS "endedAt",
        (c.callee_id=$1) AS incoming,
        json_build_object('id',CASE WHEN c.caller_id=$1 THEN b.id ELSE a.id END,
          'username',CASE WHEN c.caller_id=$1 THEN b.username ELSE a.username END,
          'displayName',CASE WHEN c.caller_id=$1 THEN b.display_name ELSE a.display_name END,
          'photoUrl',CASE WHEN c.caller_id=$1 THEN b.avatar_key ELSE a.avatar_key END) AS peer
       FROM call_sessions c JOIN users a ON a.id=c.caller_id JOIN users b ON b.id=c.callee_id
       WHERE (c.caller_id=$1 OR c.callee_id=$1)
         AND NOT EXISTS (SELECT 1 FROM call_history_hidden h WHERE h.call_id=c.id AND h.user_id=$1)
       ORDER BY c.started_at DESC LIMIT 100`, [uid(req)]);
    const calls = result.rows.map((row) => ({
      ...row,
      peer: row.peer ? { ...row.peer, photoUrl: publicMediaUrl(row.peer.photoUrl) } : row.peer,
    }));
    return res.json({ calls });
  } catch (error) { return next(error); }
});

router.delete('/calls', async (req, res, next) => {
  try {
    await pool.query(
      `INSERT INTO call_history_hidden(call_id,user_id)
       SELECT c.id,$1 FROM call_sessions c
       WHERE c.caller_id=$1 OR c.callee_id=$1
       ON CONFLICT(call_id,user_id) DO UPDATE SET hidden_at=NOW()`,
      [uid(req)],
    );
    return res.json({ ok: true });
  } catch (error) { return next(error); }
});

router.delete('/calls/:id', async (req, res, next) => {
  try {
    const result = await pool.query(
      `INSERT INTO call_history_hidden(call_id,user_id)
       SELECT id,$2 FROM call_sessions
       WHERE id=$1 AND (caller_id=$2 OR callee_id=$2)
       ON CONFLICT(call_id,user_id) DO UPDATE SET hidden_at=NOW()
       RETURNING call_id`,
      [req.params.id, uid(req)],
    );
    if (!result.rowCount) return res.status(404).json({ error: 'CALL_NOT_FOUND' });
    return res.json({ ok: true });
  } catch (error) { return next(error); }
});

router.get('/calls/:id', async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT c.*,u.username AS caller_username,u.display_name AS caller_name
       FROM call_sessions c JOIN users u ON u.id=c.caller_id
       WHERE c.id=$1 AND (c.caller_id=$2 OR c.callee_id=$2)`, [req.params.id, uid(req)]);
    if (!result.rowCount) return res.sendStatus(404);
    return res.json({ call: result.rows[0], data: result.rows[0] });
  } catch (error) { return next(error); }
});

router.patch('/calls/:id', async (req, res, next) => {
  try {
    const status = req.body?.status;
    if (!['accepted', 'declined', 'ended', 'missed'].includes(status)) {
      return res.status(400).json({ error: 'INVALID_CALL_STATUS' });
    }
    const result = await pool.query(
      `UPDATE call_sessions SET status=$2,
        answered_at=CASE WHEN $2='accepted' THEN COALESCE(answered_at,NOW()) ELSE answered_at END,
        ended_at=CASE WHEN $2 IN ('declined','ended','missed') THEN COALESCE(ended_at,NOW()) ELSE ended_at END
       WHERE id=$1 AND (caller_id=$3 OR callee_id=$3)
         AND status NOT IN ('declined','ended','missed') RETURNING *`,
      [req.params.id, status, uid(req)]);
    if (!result.rowCount) return res.sendStatus(404);
    const call = result.rows[0];
    const other = call.caller_id === uid(req) ? call.callee_id : call.caller_id;
    const io = req.app.get('io');
    const statusEvent = { callId: call.id, status: call.status, byUserId: uid(req) };
    io?.to(`user:${other}`).emit('call:status', statusEvent);
    if (['declined', 'ended', 'missed'].includes(call.status)) {
      io?.to(`user:${call.caller_id}`).emit('call:ended', statusEvent);
      io?.to(`user:${call.callee_id}`).emit('call:ended', statusEvent);
    }
    return res.json({ call });
  } catch (error) { return next(error); }
});


export default router;
