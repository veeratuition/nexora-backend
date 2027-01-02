# NEXORA contact discovery and phone-number chat setup

The 503 `CONTACT_MATCH_NOT_CONFIGURED` response means the deployed backend does not have `CONTACT_MATCH_SECRET`. Add this variable in the Render service Environment settings. Generate a dedicated secret locally with PowerShell:

```powershell
$bytes = New-Object byte[] 48
[System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
$CONTACT_MATCH_SECRET = [Convert]::ToBase64String($bytes)
$CONTACT_MATCH_SECRET
```

Copy the printed value into Render as `CONTACT_MATCH_SECRET`, save, and redeploy. Do not commit it, put it in Flutter, or reuse JWT secrets. Keep the same value permanently; changing it invalidates existing phone hashes.

New registrations now save `users.phone_hash` using HMAC-SHA256 over the normalized phone number. For existing accounts, after setting the Render variable, run the one-time script from the backend repository with the same secret available in the environment:

```powershell
$env:CONTACT_MATCH_SECRET = "<the exact Render value>"
npm run backfill:phone-hashes
```

The script reads existing account phone numbers from the database and stores only their HMAC hashes. It does not upload address-book contacts. Run it once after deployment; it skips already-hashed rows. Both contact discovery and direct-by-phone chat use the same normalization and HMAC function.

## Verify

- Render logs should no longer report missing `CONTACT_MATCH_SECRET`.
- `POST /api/contacts/match` should return 200 for a valid authenticated request.
- `POST /api/messaging/direct-by-phone` should return 201 for an existing registered number, or 404 if that number is not registered.
- Existing users must be backfilled before their phone numbers can match.
