# Profile & Presence Deployment

- Run `npm ci` then `npm test` before deployment.
- Existing migration runner applies `migrations/015_user_presence.sql` at startup.
- Confirm `DATABASE_URL`, JWT secrets and `MEDIA_PUBLIC_BASE_URL` are configured.
- Deploy, then verify `/health/ready` and authenticated `/api/profiles/:username/posts?limit=20&type=post` and `...type=reel`.
- Presence is currently coordinated in-process. Keep one backend instance until Redis/shared adapter presence coordination is implemented.
