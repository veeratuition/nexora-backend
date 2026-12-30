-- Safe, additive migration: idempotent message submission and realtime lookup indexes.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS client_message_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_sender_client_id
  ON messages(sender_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_conversation_created_id
  ON messages(conversation_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_message_receipts_user_read
  ON message_receipts(user_id, read_at);
