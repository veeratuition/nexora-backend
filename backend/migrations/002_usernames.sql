-- Add public handles without replacing or deleting existing user records.
ALTER TABLE users ADD COLUMN IF NOT EXISTS username VARCHAR(30);

-- Existing accounts receive a deterministic handle that can be changed later.
UPDATE users
SET username = 'user_' || substr(replace(id::text, '-', ''), 1, 20)
WHERE username IS NULL;

ALTER TABLE users ALTER COLUMN username SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique_idx ON users (username);
