-- Supporting indexes for chat media, per-user conversation state and stale
-- presence cleanup. Existing message_type='audio' support is retained.
CREATE INDEX IF NOT EXISTS idx_conversation_members_muted
  ON conversation_members(conversation_id, muted_until)
  WHERE muted_until IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_user_presence_updated_at
  ON user_presence(updated_at);

CREATE INDEX IF NOT EXISTS idx_messages_audio_media
  ON messages(conversation_id, created_at DESC)
  WHERE message_type = 'audio' AND deleted_at IS NULL;


-- Per-socket presence leases allow multiple backend instances/devices to
-- contribute to a user's online state without one disconnect marking all
-- other active sessions offline.
CREATE TABLE IF NOT EXISTS user_presence_sessions (
  socket_id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_user_presence_sessions_user_heartbeat
  ON user_presence_sessions(user_id, last_heartbeat_at DESC);
