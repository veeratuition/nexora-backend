-- Media references and profile/reel query indexes. Binary objects live in S3-compatible storage.
CREATE INDEX IF NOT EXISTS idx_post_media_post_created ON post_media(post_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reels_ready_created ON reels(created_at DESC, id DESC) WHERE processing_status='ready' AND deleted_at IS NULL;
