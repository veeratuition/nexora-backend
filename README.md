# NEXORA Backend — Foundation v1

This is the first backend foundation: PostgreSQL connectivity, phone-number + password registration/login (no OTP), JWT access tokens, rotating refresh tokens, logout, health check, and a Socket.IO connection placeholder.

## Requirements
- Node.js 20+
- PostgreSQL 14+
- npm

## Local setup
1. Copy `.env.example` to `.env`.
2. Set `DATABASE_URL` and two independent random JWT secrets (32+ characters each).
3. Create the PostgreSQL database named `nexora`.
4. Run `npm install`.
5. Run `npm run dev` (the backend applies and verifies the idempotent initial schema before listening).

## Endpoints
- `GET /health`
- `POST /api/auth/register` body: `{ "phone": "+919876543210", "password": "a-long-password", "displayName": "Your Name" }`
- `POST /api/auth/login` body: `{ "phone": "+919876543210", "password": "a-long-password" }`
- `POST /api/auth/refresh` body: `{ "refreshToken": "..." }`
- `POST /api/auth/logout` with Bearer access token and body `{ "refreshToken": "..." }`
- `GET /api/auth/me` with Bearer access token

## Important security notes
- Phone number + password is not phone ownership verification. Someone may register another person's number. Before public launch, add a safe account recovery and phone verification flow.
- Do not commit `.env` or secrets.
- Use HTTPS in production.
- Configure CORS to the exact production app/web origins.
- Add authenticated Socket.IO middleware before implementing messaging.
- This is a foundation, not a complete social network or production-certified release.


## Render database migration
The service applies `migrations/001_initial.sql` automatically at startup, before opening its HTTP port. The migration uses `IF NOT EXISTS` and is safe to run again; this also repairs a database where the migration tracking record exists but the auth tables are missing. Check Render logs for `Database schema verified: users, refresh_sessions`. If startup fails, inspect the database permission/connection error in the logs.
