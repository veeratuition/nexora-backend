import { Router } from 'express';
import { createHmac } from 'node:crypto';
import { sendIncomingCallPush } from '../../services/push.js';
import { requireAuth } from '../../middleware/auth.js';
import { pool } from '../../config/db.js';

const router = Router();
router.use(requireAuth);
const uid = (req) => req.user.sub;
const emitToConversation = (req, conversationId, event, payload) => {
  req.app.get('io')?.to(`conversation:${conversationId}`).emit(event, payload);
};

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
        (SELECT json_build_object('id',u.id,'username',u.username,'displayName',u.display_name,'photoUrl',u.avatar_key)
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
           AND m.created_at>COALESCE(cm.last_read_at,'epoch'::timestamptz)) AS unread_count
       FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id
       WHERE cm.user_id=$1 ORDER BY c.updated_at DESC LIMIT 100`,
      [uid(req)],
    );
    return res.json({ conversations: result.rows });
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
  const phone = String(req.body?.phoneNumber || '').replace(/[\s()-]/g, '');
  if (!/^\+?[1-9]\d{7,14}$/.test(phone)) return res.status(400).json({ error: 'INVALID_PHONE_NUMBER' });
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
        ARRAY(SELECT cm2.user_id::text FROM conversation_members cm2
          WHERE cm2.conversation_id=c.id ORDER BY cm2.joined_at) AS participant_ids,
        COALESCE((SELECT json_agg(json_build_object('id',u.id,'username',u.username,'displayName',u.display_name,'photoUrl',u.avatar_key))
          FROM conversation_members cm2 JOIN users u ON u.id=cm2.user_id
          WHERE cm2.conversation_id=c.id AND cm2.user_id<>$2),'[]'::json) AS participants,
        (SELECT json_build_object('id',u.id,'username',u.username,'displayName',u.display_name,'photoUrl',u.avatar_key)
          FROM conversation_members cm2 JOIN users u ON u.id=cm2.user_id
          WHERE cm2.conversation_id=c.id AND cm2.user_id<>$2 LIMIT 1) AS peer
       FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id
       WHERE c.id=$1 AND cm.user_id=$2`, [req.params.id, uid(req)]);
    if (!result.rowCount) return res.sendStatus(404);
    return res.json({ conversation: { ...result.rows[0], current_user_id: uid(req) } });
  } catch (error) { return next(error); }
});

router.get('/:id/messages', async (req, res, next) => {
  try {
    if (!await isMember(req.params.id, uid(req))) return res.sendStatus(404);
    const before = req.query.before || null;
    const result = await pool.query(
      `SELECT m.*,u.username,u.display_name,
        (SELECT mr.delivered_at FROM message_receipts mr
         WHERE mr.message_id=m.id AND mr.user_id=$2) AS delivered_at,
        (SELECT mr.read_at FROM message_receipts mr
         WHERE mr.message_id=m.id AND mr.user_id=$2) AS read_at
       FROM messages m JOIN users u ON u.id=m.sender_id
       WHERE m.conversation_id=$1 AND m.deleted_at IS NULL
         AND ($3::timestamptz IS NULL OR m.created_at<$3)
       ORDER BY m.created_at DESC,m.id DESC LIMIT 50`,
      [req.params.id, uid(req), before]);
    return res.json({ messages: result.rows.reverse() });
  } catch (error) { return next(error); }
});

router.post('/:id/messages', async (req, res, next) => {
  const client = await pool.connect();
  try {
    const conversationId = req.params.id;
    if (!await isMember(conversationId, uid(req), client)) {
      return res.sendStatus(404);
    }
    const body = String(req.body?.body || '').trim();
    const type = req.body?.messageType || 'text';
    const mediaKey = req.body?.mediaKey || null;
    const clientMessageId = req.body?.clientMessageId == null
      ? null : String(req.body.clientMessageId).slice(0, 100);
    if (!body && !mediaKey) return res.status(400).json({ error: 'EMPTY_MESSAGE' });
    if (body.length > 10000) return res.status(400).json({ error: 'MESSAGE_TOO_LONG' });
    if (!['text', 'image', 'video', 'audio', 'file'].includes(type)) {
      return res.status(400).json({ error: 'INVALID_MESSAGE_TYPE' });
    }
    if (mediaKey && (typeof mediaKey !== 'string' || mediaKey.length > 1024)) {
      return res.status(400).json({ error: 'INVALID_MEDIA_KEY' });
    }

    await client.query('BEGIN');
    let result;
    let created = true;
    if (clientMessageId) {
      result = await client.query(
        `INSERT INTO messages(conversation_id,sender_id,message_type,body,media_key,client_message_id)
         VALUES($1,$2,$3,$4,$5,$6)
         ON CONFLICT(sender_id,client_message_id) WHERE client_message_id IS NOT NULL
         DO NOTHING RETURNING *`,
        [conversationId, uid(req), type, body, mediaKey, clientMessageId]);
      if (!result.rowCount) {
        created = false;
        result = await client.query(
          'SELECT * FROM messages WHERE sender_id=$1 AND client_message_id=$2',
          [uid(req), clientMessageId]);
      }
    } else {
      result = await client.query(
        `INSERT INTO messages(conversation_id,sender_id,message_type,body,media_key)
         VALUES($1,$2,$3,$4,$5) RETURNING *`,
        [conversationId, uid(req), type, body, mediaKey]);
    }
    const message = result.rows[0];
    if (message.conversation_id !== conversationId) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'IDEMPOTENCY_KEY_REUSED' });
    }
    await client.query('UPDATE conversations SET updated_at=NOW() WHERE id=$1', [conversationId]);
    const recipients = await client.query(
      `SELECT user_id FROM conversation_members WHERE conversation_id=$1 AND user_id<>$2`,
      [conversationId, uid(req)]);
    await client.query(
      `INSERT INTO message_receipts(message_id,user_id,delivered_at)
       SELECT $1,user_id,NOW() FROM conversation_members
       WHERE conversation_id=$2 AND user_id<>$3
       ON CONFLICT(message_id,user_id) DO NOTHING`,
      [message.id, conversationId, uid(req)]);
    await client.query('COMMIT');

    const payload = { message, conversationId, senderId: uid(req) };
    emitToConversation(req, conversationId, 'message:new', payload);
    for (const recipient of recipients.rows) {
      req.app.get('io')?.to(`user:${recipient.user_id}`).emit('conversation:updated', {
        conversationId, message,
      });
    }
    return res.status(created ? 201 : 200).json({ message, deduplicated: !created });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* transaction may already be closed */ }
    return next(error);
  } finally { client.release(); }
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
       DO UPDATE SET delivered_at=COALESCE(message_receipts.delivered_at,NOW()),read_at=NOW()
       RETURNING message_id`, [conversationId, uid(req)]);
    emitToConversation(req, conversationId, 'messages:read', {
      conversationId, userId: uid(req), messageIds: result.rows.map((row) => row.message_id),
      readAt: new Date().toISOString(),
    });
    return res.json({ ok: true, updated: result.rowCount });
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
    const result = await pool.query(
      `INSERT INTO call_sessions(caller_id,callee_id,call_type,conversation_id)
       VALUES($1,$2,$3,$4) RETURNING *`, [uid(req), calleeId, callType, conversationId || null]);
    const caller = await pool.query('SELECT username,display_name FROM users WHERE id=$1', [uid(req)]);
    const incoming = {
      callId: result.rows[0].id,
      callerId: uid(req),
      fromUserId: uid(req),
      conversationId: conversationId || null,
      callerName: caller.rows[0]?.display_name || caller.rows[0]?.username || 'NEXORA user',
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
       WHERE c.caller_id=$1 OR c.callee_id=$1 ORDER BY c.started_at DESC LIMIT 100`, [uid(req)]);
    return res.json({ calls: result.rows });
  } catch (error) { return next(error); }
});

router.delete('/calls', async (req, res, next) => {
  try {
    await pool.query('DELETE FROM call_sessions WHERE caller_id=$1 OR callee_id=$1', [uid(req)]);
    return res.json({ ok: true });
  } catch (error) { return next(error); }
});

router.delete('/calls/:id', async (req, res, next) => {
  try {
    const result = await pool.query(
      'DELETE FROM call_sessions WHERE id=$1 AND (caller_id=$2 OR callee_id=$2) RETURNING id',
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
    return res.json({ call: result.rows[0] });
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
