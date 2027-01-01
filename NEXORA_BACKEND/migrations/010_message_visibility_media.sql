-- Additive messaging support for per-user deletion and multiple attachments.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_keys TEXT[] NOT NULL DEFAULT '{}';
UPDATE messages SET media_keys = ARRAY[media_key] WHERE media_key IS NOT NULL AND cardinality(media_keys)=0;
CREATE TABLE IF NOT EXISTS message_hidden_for (
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hidden_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (message_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_message_hidden_for_user ON message_hidden_for(user_id, hidden_at DESC);
