-- Per-user conversation visibility and notification preferences. Additive migration.
ALTER TABLE conversation_members
  ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS muted_until TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_conversation_members_visible_user
  ON conversation_members(user_id, joined_at DESC) WHERE hidden_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_conversation_members_muted
  ON conversation_members(user_id, muted_until) WHERE muted_until IS NOT NULL;
