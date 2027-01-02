-- Extend currently-valid sessions once during deployment. Revoked and already
-- expired sessions remain invalid; users with an expired/revoked session must
-- sign in again. Subsequent refreshes use the rolling REFRESH_TOKEN_DAYS value.
UPDATE refresh_sessions
SET expires_at = GREATEST(expires_at, NOW() + INTERVAL '365 days')
WHERE revoked_at IS NULL
  AND expires_at > NOW();
