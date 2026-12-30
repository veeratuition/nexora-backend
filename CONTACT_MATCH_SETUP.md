# Contact match setup

Set `CONTACT_MATCH_SECRET` to a dedicated random secret (at least 32 bytes). The API expects `users.phone_hash` to contain lowercase hex HMAC-SHA256 of each user's normalized E.164 phone number using that secret. Existing records need a one-time controlled backfill before matches appear. Never store uploaded address-book numbers or expose raw phone numbers in contact-match responses.
