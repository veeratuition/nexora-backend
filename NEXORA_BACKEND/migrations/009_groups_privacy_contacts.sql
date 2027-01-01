-- Additive group/privacy/contact migration. Existing auth and social records remain intact.
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_hash_unique ON users(phone_hash) WHERE phone_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_conversation_members_conversation_role ON conversation_members(conversation_id,role);
CREATE INDEX IF NOT EXISTS idx_blocked_users_blocker_created ON blocked_users(blocker_id,created_at DESC);
