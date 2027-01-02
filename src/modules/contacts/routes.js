import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../config/db.js';
import { requireAuth } from '../../middleware/auth.js';
import { phoneHash, normalizePhone } from '../../utils/phone_hash.js';

const router = Router();
router.use(requireAuth);

router.post('/match', async (req, res, next) => {
  const parsed = z.object({
    phones: z.array(z.string().min(8).max(16)).max(500)
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_CONTACTS' });

  try {
    const hashToIndex = new Map();
    parsed.data.phones.forEach((raw, index) => {
      try { hashToIndex.set(phoneHash(normalizePhone(raw)), index); } catch { /* skip invalid device contact */ }
    });
    const hashes = [...hashToIndex.keys()];
    if (!hashes.length) return res.json({ items: [] });
    const result = await pool.query(
      `SELECT id, username, display_name, avatar_key, phone_hash
       FROM users WHERE phone_hash = ANY($1::text[]) AND id <> $2 LIMIT 500`,
      [hashes, req.user.sub]
    );
    return res.json({ items: result.rows.map(({ phone_hash, ...user }) => ({
      ...user, displayName: user.display_name, photoUrl: user.avatar_key,
      avatarKey: user.avatar_key, contactIndex: hashToIndex.get(phone_hash)
    })) });
  } catch (error) { next(error); }
});

export default router;
