-- Call liveness and stale-session cleanup support.
ALTER TABLE call_sessions
  ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ;

UPDATE call_sessions
SET last_heartbeat_at = COALESCE(answered_at, started_at)
WHERE last_heartbeat_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_call_sessions_active_liveness
  ON call_sessions(status, last_heartbeat_at)
  WHERE status IN ('ringing', 'accepted');
