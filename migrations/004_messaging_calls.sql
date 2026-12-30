CREATE TABLE IF NOT EXISTS conversations (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 kind TEXT NOT NULL DEFAULT 'direct' CHECK (kind IN ('direct','group')),
 title TEXT,
 created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS conversation_members (
 conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member','admin')),
 joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_read_at TIMESTAMPTZ,
 PRIMARY KEY(conversation_id,user_id)
);
CREATE INDEX IF NOT EXISTS idx_conversation_members_user ON conversation_members(user_id,joined_at DESC);
CREATE TABLE IF NOT EXISTS messages (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 message_type TEXT NOT NULL DEFAULT 'text' CHECK(message_type IN ('text','image','video','audio','file','system')),
 body TEXT NOT NULL DEFAULT '', media_key TEXT, reply_to UUID REFERENCES messages(id) ON DELETE SET NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), edited_at TIMESTAMPTZ, deleted_at TIMESTAMPTZ,
 CHECK (length(body) <= 10000)
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id,created_at DESC,id DESC);
CREATE TABLE IF NOT EXISTS message_receipts (
 message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
 user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 delivered_at TIMESTAMPTZ, read_at TIMESTAMPTZ,
 PRIMARY KEY(message_id,user_id)
);
CREATE TABLE IF NOT EXISTS call_sessions (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
 caller_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 callee_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 call_type TEXT NOT NULL CHECK(call_type IN ('audio','video')),
 status TEXT NOT NULL DEFAULT 'ringing' CHECK(status IN ('ringing','accepted','declined','ended','missed')),
 started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), answered_at TIMESTAMPTZ, ended_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_call_sessions_participants ON call_sessions(caller_id,callee_id,started_at DESC);
