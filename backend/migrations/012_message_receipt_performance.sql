-- Messaging receipt query support and correction for the previous send-time delivery bug.
-- Earlier builds stamped delivered_at when the sender inserted a message, even if
-- the recipient had not received it. Preserve confirmed reads and clear unconfirmed
-- delivery timestamps; recipients will acknowledge again on the next chat sync.
UPDATE message_receipts
SET delivered_at = NULL
WHERE read_at IS NULL AND delivered_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_message_receipts_message_status
  ON message_receipts(message_id)
  INCLUDE (delivered_at, read_at);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_sender_created
  ON messages(conversation_id, sender_id, created_at DESC, id DESC);
