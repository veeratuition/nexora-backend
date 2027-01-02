import { Router } from 'express';
import { z } from 'zod';
import { createHmac } from 'node:crypto';
import { pool } from '../../config/db.js';
import { requireAuth } from '../../middleware/auth.js';
const router=Router();router.use(requireAuth);
router.post('/match',async(req,res,next)=>{
  const p=z.object({phones:z.array(z.string().min(8).max(20)).max(500)}).safeParse(req.body);
  if(!p.success)return res.status(400).json({error:'INVALID_CONTACTS'});
  const secret=process.env.CONTACT_MATCH_SECRET;
  if(!secret)return res.status(503).json({error:'CONTACT_MATCH_NOT_CONFIGURED'});
  try{
    const normalized=p.data.phones.map((raw)=>{
      let v=String(raw).trim().replace(/[^0-9+]/g,'');
      if(v.startsWith('00')) v=`+${v.slice(2)}`;
      if(!v.startsWith('+')) {
        if(/^[6-9]\d{9}$/.test(v)) v=`+91${v}`;
        else if(/^0[6-9]\d{9}$/.test(v)) v=`+91${v.slice(1)}`;
        else v=`+${v}`;
      }
      return v;
    });
    if(normalized.some(v=>!/^\+[1-9]\d{7,14}$/.test(v))) return res.status(400).json({error:'INVALID_CONTACTS'});
    const hashToIndex=new Map();
    normalized.forEach((phone,index)=>hashToIndex.set(createHmac('sha256',secret).update(phone).digest('hex'),index));
    const hashes=[...hashToIndex.keys()];
    const r=await pool.query(
      `SELECT id,username,display_name,avatar_key,phone_hash FROM users
       WHERE phone_hash=ANY($1::text[]) AND id<>$2 LIMIT 500`,[hashes,req.user.sub]);
    res.json({items:r.rows.map(({phone_hash,...user})=>({...user,displayName:user.display_name,photoUrl:user.avatar_key,avatarKey:user.avatar_key,contactIndex:hashToIndex.get(phone_hash)}))});
  }catch(e){next(e)}
});
export default router;
