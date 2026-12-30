# NEXORA backend

Node.js 20+, Express, PostgreSQL, bcrypt, JWT, and Socket.IO. The API implements account registration, login, access-token authentication, refresh-token rotation, logout, profiles, privacy-aware follows, blocks, cursor-paginated text posts, likes, comments/replies, saved posts, user search, report intake, and expiring text stories. Socket.IO authenticates access tokens and joins a per-user room; messaging, calls, and presence events are not implemented.

See the repository root for [setup](../SETUP.md), [API documentation](../API_DOCUMENTATION.md), [migration details](../DATABASE_MIGRATIONS.md), [deployment steps](../DEPLOYMENT.md), and the [test report](../TEST_REPORT.md).

The backend applies only migrations missing from `schema_migrations`, each in a transaction under a PostgreSQL advisory lock. Text posts are the only implemented post type; do not attach unverified media keys. Never put `.env` or real credentials in source control.
