# NEXORA backend

Node.js 20+, Express, PostgreSQL, JWT and Socket.IO.

The API includes phone/password authentication, profiles, social graph, posts/stories/reels foundations, direct/group messaging routes, message idempotency, media metadata, delivery/read receipts, typing events, call sessions and signalling, notifications, and storage integrations. Exact production capability still depends on configured external services and end-to-end testing.

## Messaging delivery semantics

- A message is `sent` after the API transaction commits.
- It becomes `delivered` only after the receiving client acknowledges it (or after that client fetches it during chat history sync).
- It becomes `read` after the receiving client opens the conversation and posts the read watermark.
- The message send endpoint accepts `clientMessageId` for safe retry/idempotency.
- The client batches delivery acknowledgements; the API returns `acknowledged: [{ id, deliveredAt }]` for UI reconciliation.

The server does not mark a message delivered at insert time. This prevents false double ticks when the recipient is offline.

## Operations

Use `/health/live` for process liveness and `/health/ready` for database readiness. See the repository root `DEPLOYMENT.md` for Render settings and always-on hosting guidance. A free/suspended web-service plan cannot be kept awake reliably by application code.

The backend applies missing SQL migrations under a PostgreSQL advisory lock. Back up production data before deploying schema changes. Never commit `.env`, database credentials, JWT secrets, storage credentials, Firebase Admin credentials, or TURN shared secrets.
