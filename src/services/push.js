import crypto from 'node:crypto';

let cachedAccessToken = null;
let tokenExpiresAt = 0;

async function accessToken() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  const account = JSON.parse(raw);
  if (cachedAccessToken && Date.now() < tokenExpiresAt - 60_000) return { token: cachedAccessToken, projectId: account.project_id };
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iss: account.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: account.token_uri || 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const signer = crypto.createSign('RSA-SHA256'); signer.update(unsigned); signer.end();
  const assertion = `${unsigned}.${signer.sign(account.private_key, 'base64url')}`;
  const response = await fetch(account.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })
  });
  if (!response.ok) throw new Error(`Google OAuth token request failed (${response.status})`);
  const result = await response.json(); cachedAccessToken = result.access_token; tokenExpiresAt = Date.now() + Number(result.expires_in || 3600) * 1000;
  return { token: cachedAccessToken, projectId: account.project_id };
}

export async function sendIncomingCallPush(tokens, data) {
  if (!tokens.length || !process.env.FIREBASE_SERVICE_ACCOUNT_JSON) return { sent: 0, configured: false };
  const auth = await accessToken(); let sent = 0; const stale = [];
  for (const token of tokens) {
    const response = await fetch(`https://fcm.googleapis.com/v1/projects/${auth.projectId}/messages:send`, {
      method: 'POST', headers: { authorization: `Bearer ${auth.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: { token, data: Object.fromEntries(Object.entries({ ...data, type: 'call', actorId: data.actorId || data.callerId || data.fromUserId, actorName: data.actorName || data.callerName }).filter(([,v]) => v != null).map(([k,v]) => [k, String(v)])), android: { priority: 'high', ttl: '45s', notification: { channel_id: 'nexora_incoming_calls', priority: 'PRIORITY_HIGH', title: data.callerName || 'Incoming call', body: data.callType === 'video' ? 'Incoming video call' : 'Incoming voice call', sound: 'default', visibility: 'PUBLIC' } }, apns: { headers: { 'apns-priority': '10', 'apns-expiration': String(Math.floor(Date.now()/1000)+45) }, payload: { aps: { sound: 'default', category: 'INCOMING_CALL' } } } } })
    });
    if (response.ok) sent++; else if ([400, 404].includes(response.status)) stale.push(token);
  }
  return { sent, failed: tokens.length - sent, stale };
}


export async function sendMessagePush(tokens, data) {
  if (!tokens.length || !process.env.FIREBASE_SERVICE_ACCOUNT_JSON) return { sent: 0, configured: false };
  const auth = await accessToken();
  let sent = 0;
  const stale = [];
  const payloadData = Object.fromEntries(Object.entries({
    type: 'message', conversationId: data.conversationId, messageId: data.messageId,
    senderId: data.senderId, messageType: data.messageType || 'text',
  }).filter(([, value]) => value != null).map(([key, value]) => [key, String(value)]));
  for (const token of tokens) {
    const response = await fetch(`https://fcm.googleapis.com/v1/projects/${auth.projectId}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${auth.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: {
        token,
        data: payloadData,
        android: { priority: 'high', notification: {
          channel_id: 'nexora_messages', priority: 'PRIORITY_HIGH',
          title: data.senderName || 'New message',
          body: data.messageType === 'audio' ? 'Voice message' : (data.preview || 'You received a message'),
          sound: 'default',
        } },
        apns: { headers: { 'apns-priority': '10' }, payload: { aps: { sound: 'default' } } },
      } }),
    });
    if (response.ok) sent++;
    else if ([400, 404].includes(response.status)) stale.push(token);
  }
  return { sent, failed: tokens.length - sent, stale };
}
