-- Reel engagement records, isolated from regular post likes/saves.
CREATE TABLE IF NOT EXISTS reel_likes (
  reel_id UUID NOT NULL REFERENCES reels(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (reel_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_reel_likes_user ON reel_likes(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS saved_reels (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reel_id UUID NOT NULL REFERENCES reels(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, reel_id)
);
CREATE INDEX IF NOT EXISTS idx_saved_reels_user ON saved_reels(user_id, created_at DESC);
