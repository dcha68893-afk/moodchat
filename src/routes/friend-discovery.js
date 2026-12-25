const express = require('express');
const { Op } = require('sequelize');
const db = require('../models');

const router = express.Router();

// Nearby privacy: positions are kept and compared on a grid of about 1 km, and expire after a day.
const coarse = (n) => Math.round(Number(n) * 100) / 100;
const LOCATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

async function blockedIds(userId) {
  const rows = await sequelize.query('SELECT "blockerId", "blockedId" FROM "UserBlocks" WHERE "blockerId" = :userId OR "blockedId" = :userId',
    { replacements: { userId }, type: 'SELECT' });
  return rows.map(r => Number(r.blockerId) === userId ? Number(r.blockedId) : Number(r.blockerId));
}

// FIX (NEW USERS NOT DETECTED): discovery answers must never be cached by the browser/service worker/proxies, otherwise a
// user who registered a minute ago is missing from the list until the cache expires.
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const Users = db.models.Users;
const Friend = db.models.Friend;
const sequelize = db.sequelize || db;

const me = (req) => {
  const id = Number(req.user?.userId ?? req.user?.id);
  return Number.isInteger(id) && id > 0 ? id : null;
};

const publicUser = (u, extra = {}) => ({
  id: u.id,
  username: u.username,
  displayName: [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.username,
  firstName: u.firstName || null,
  lastName: u.lastName || null,
  avatar: u.avatar || null,
  bio: u.bio || null,
  isVerified: Boolean(u.isVerified),
  status: u.status || 'offline',
  lastSeen: u.lastSeen || null,
  ...extra
});

const attrs = ['id','username','firstName','lastName','avatar','bio','isVerified','status','lastSeen'];

async function relationships(userId, users) {
  const ids = users.map(u => Number(u.id)).filter(Number.isInteger);
  if (!ids.length) return new Map();
  const rows = await Friend.findAll({
    where: { [Op.and]: [
      { status: { [Op.in]: ['pending', 'accepted'] } },
      { [Op.or]: [
        { requesterId: userId, addresseeId: { [Op.in]: ids } },
        { addresseeId: userId, requesterId: { [Op.in]: ids } }
      ] }
    ] },
    attributes: ['id','requesterId','addresseeId','status']
  });
  const map = new Map();
  for (const r of rows) {
    const other = Number(r.requesterId) === userId ? Number(r.addresseeId) : Number(r.requesterId);
    map.set(other, r.status === 'accepted' ? { status:'accepted', direction:null, requestId:r.id } : {
      status:'pending', direction:Number(r.requesterId) === userId ? 'outgoing' : 'incoming', requestId:r.id
    });
  }
  return map;
}

async function mutualCounts(userId, users) {
  const ids = users.map(u => Number(u.id)).filter(Number.isInteger);
  const out = new Map(ids.map(id => [id, 0]));
  if (!ids.length) return out;
  const mineRows = await Friend.findAll({
    where: { status:'accepted', [Op.or]: [{ requesterId:userId }, { addresseeId:userId }] },
    attributes:['requesterId','addresseeId']
  });
  const mine = new Set();
  for (const r of mineRows) mine.add(Number(r.requesterId) === userId ? Number(r.addresseeId) : Number(r.requesterId));
  if (!mine.size) return out;
  const second = await Friend.findAll({
    where: { status:'accepted', [Op.or]: [
      { requesterId:{ [Op.in]: [...mine] } },
      { addresseeId:{ [Op.in]: [...mine] } }
    ] },
    attributes:['requesterId','addresseeId']
  });
  for (const r of second) {
    const a = Number(r.requesterId), b = Number(r.addresseeId);
    if (ids.includes(a) && mine.has(b)) out.set(a, (out.get(a)||0)+1);
    if (ids.includes(b) && mine.has(a)) out.set(b, (out.get(b)||0)+1);
  }
  return out;
}

async function decorate(userId, users) {
  const [rel, mutual] = await Promise.all([relationships(userId, users), mutualCounts(userId, users)]);
  return users.map(u => publicUser(u, {
    relationship: rel.get(Number(u.id)) || { status:'none', direction:null, requestId:null },
    mutualCount: mutual.get(Number(u.id)) || 0
  }));
}

router.get('/search', async (req,res) => {
  try {
    const userId=me(req); if(!userId) return res.status(401).json({success:false,message:'Authentication required'});
    const q=String(req.query.q||'').trim();
    if(q.length<2) return res.json({success:true,data:{users:[],total:0}});
    const limit=Math.min(Math.max(Number(req.query.limit)||25,1),200);
    const users=await Users.findAll({where:{id:{[Op.ne]:userId},isActive:true,[Op.or]:[
      {username:{[Op.iLike]:`%${q}%`}},{firstName:{[Op.iLike]:`%${q}%`}},{lastName:{[Op.iLike]:`%${q}%`}}
    ]},attributes:attrs,order:[['username','ASC']],limit});

    // FIX (Friends architecture audit, item #9: phone/email discovery): the
    // settings schema has had friends.discoverByPhone / discoverByEmail
    // since the start, with a working toggle in Settings UI, but there was
    // no phone/email discovery feature anywhere for those toggles to
    // actually govern — someone's phone number or email was never a way to
    // find them at all, toggle on or off. This adds that lookup, gated
    // per-target-user by their own setting (never the searcher's) since
    // discoverability is the account owner's choice to make, not the
    // searcher's — an exact match only (never partial, unlike name/username
    // above), since partially matching real contact info would leak it.
    let contactUser = null;
    const looksLikeEmail = q.includes('@') && q.includes('.');
    const digitsOnly = q.replace(/[^\d+]/g, '');
    const looksLikePhone = digitsOnly.length >= 7 && digitsOnly.length === q.replace(/[\s-]/g, '').length;
    if (looksLikeEmail || looksLikePhone) {
      const orClauses = [];
      if (looksLikeEmail) orClauses.push({ email: { [Op.iLike]: q } });
      if (looksLikePhone) orClauses.push({ phone: digitsOnly });
      const candidate = await Users.findOne({
        where: { id: { [Op.ne]: userId }, isActive: true, [Op.or]: orClauses },
        attributes: attrs.concat(['email', 'phone', 'settings']),
      });
      if (candidate) {
        const s = candidate.settings || {};
        const allowed = looksLikeEmail
          ? s.friends?.discoverByEmail !== false
          : s.friends?.discoverByPhone !== false;
        if (allowed && !users.some(u => Number(u.id) === Number(candidate.id))) {
          contactUser = candidate;
        }
      }
    }

    const allUsers = contactUser ? [contactUser, ...users] : users;
    return res.json({success:true,data:{users:await decorate(userId,allUsers),total:allUsers.length}});
  } catch(error){console.error('[FriendDiscovery] search',error);return res.status(500).json({success:false,message:'Unable to search users'});}
});

router.get('/browse', async (req,res) => {
  try {
    const userId=me(req); if(!userId) return res.status(401).json({success:false,message:'Authentication required'});
    // FIX (Discover capped at 30/60 users): allow bigger pages (up to 200) so the app can load EVERY user in few requests.
    // Paging with offset/hasMore is unchanged, so older app versions keep working.
    const limit=Math.min(Math.max(Number(req.query.limit)||30,1),200);
    const offset=Math.max(Number(req.query.offset)||0,0);
    // FIX (NEW USERS NOT DETECTED): this listed users A-Z with a 30-row page, so a newly registered user (any name sorting after the
    // first 30) never appeared in Browse. Newest accounts come first now; offset paging still reaches everyone.
    const users=await Users.findAll({where:{id:{[Op.ne]:userId},isActive:true},attributes:attrs,order:[['createdAt','DESC'],['id','DESC']],limit,offset});
    const count=await Users.count({where:{id:{[Op.ne]:userId},isActive:true}});
    return res.json({success:true,data:{users:await decorate(userId,users),total:count,offset,limit,hasMore:offset+users.length<count}});
  } catch(error){console.error('[FriendDiscovery] browse',error);return res.status(500).json({success:false,message:'Unable to browse users'});}
});

router.get('/suggestions', async (req,res) => {
  try {
    const userId=me(req); if(!userId) return res.status(401).json({success:false,message:'Authentication required'});
    const limit=Math.min(Math.max(Number(req.query.limit)||20,1),40);
    const mine=await Friend.findAll({where:{status:'accepted',[Op.or]:[{requesterId:userId},{addresseeId:userId}]},attributes:['requesterId','addresseeId']});
    const directIds=new Set(); for(const f of mine) directIds.add(Number(f.requesterId)===userId?Number(f.addresseeId):Number(f.requesterId));
    if(!directIds.size){
      const users=await Users.findAll({where:{id:{[Op.ne]:userId},isActive:true},attributes:attrs,order:[['createdAt','DESC']],limit});
      return res.json({success:true,data:{users:await decorate(userId,users),reason:'discover'}});
    }
    const second=await Friend.findAll({where:{status:'accepted',[Op.or]:[
      {requesterId:{[Op.in]:[...directIds]}},{addresseeId:{[Op.in]:[...directIds]}}
    ]},attributes:['requesterId','addresseeId']});
    const scores=new Map();
    for(const f of second){const a=Number(f.requesterId),b=Number(f.addresseeId);
      if(directIds.has(a)&&b!==userId&&!directIds.has(b)) scores.set(b,(scores.get(b)||0)+1);
      if(directIds.has(b)&&a!==userId&&!directIds.has(a)) scores.set(a,(scores.get(a)||0)+1);
    }
    // Reserve a few slots for the NEWEST accounts so a brand-new user (who has no mutual friends yet) always shows up.
    const mutualSlots=Math.max(limit-6,1);
    const ids=[...scores.entries()].sort((a,b)=>b[1]-a[1]||a[0]-b[0]).slice(0,mutualSlots).map(x=>x[0]);
    let users=ids.length?await Users.findAll({where:{id:{[Op.in]:ids},isActive:true},attributes:attrs}):[];
    const order=new Map(ids.map((id,i)=>[id,i])); users.sort((a,b)=>(order.get(Number(a.id))??999)-(order.get(Number(b.id))??999));
    if(users.length<limit){
      const skip=[userId,...directIds,...users.map(u=>Number(u.id))];
      const fill=await Users.findAll({where:{id:{[Op.notIn]:skip},isActive:true},attributes:attrs,order:[['createdAt','DESC'],['id','DESC']],limit:limit-users.length});
      users=users.concat(fill);
    }
    const decorated=await decorate(userId,users);
    for(const u of decorated) u.mutualCount=scores.get(Number(u.id))||u.mutualCount||0;
    return res.json({success:true,data:{users:decorated,reason:ids.length?'mutuals':'discover'}});
  } catch(error){console.error('[FriendDiscovery] suggestions',error);return res.status(500).json({success:false,message:'Unable to load suggestions'});}
});

router.put('/location', async (req,res) => {
  try {
    const userId=me(req); if(!userId) return res.status(401).json({success:false,message:'Authentication required'});
    const lat=coarse(req.body?.latitude),lng=coarse(req.body?.longitude);
    if(!Number.isFinite(lat)||!Number.isFinite(lng)||lat<-90||lat>90||lng<-180||lng>180)return res.status(400).json({success:false,message:'Invalid coordinates'});
    await sequelize.query('UPDATE "Users" SET "latitude" = :lat, "longitude" = :lng, "locationUpdatedAt" = CURRENT_TIMESTAMP WHERE "id" = :id',{replacements:{lat,lng,id:userId}});
    return res.json({success:true,data:{latitude:lat,longitude:lng,updatedAt:new Date().toISOString()}});
  } catch(error){console.error('[FriendDiscovery] location',error);return res.status(500).json({success:false,message:'Nearby location is not available yet'});}
});

router.get('/nearby', async (req,res) => {
  try {
    const userId=me(req); if(!userId) return res.status(401).json({success:false,message:'Authentication required'});
    const lat=Number(req.query.lat),lng=Number(req.query.lng); const radius=Math.min(Math.max(Number(req.query.radius)||25,1),100);
    if(!Number.isFinite(lat)||!Number.isFinite(lng))return res.status(400).json({success:false,message:'Location permission is required for nearby people'});
    const hidden=[userId,...await blockedIds(userId)];
    // Filter by area in the query, so the 200-row limit does not drop people who really are close.
    const span=radius/111+0.01;
    const users=await Users.findAll({where:{id:{[Op.notIn]:hidden},isActive:true,isBanned:{[Op.not]:true},latitude:{[Op.between]:[lat-span,lat+span]},longitude:{[Op.not]:null},locationUpdatedAt:{[Op.gte]:new Date(Date.now()-LOCATION_MAX_AGE_MS)}},attributes:attrs.concat(['latitude','longitude']),limit:200});
    const earth=6371, p1=coarse(lat)*Math.PI/180;
    const nearby=users.map(u=>{const la=coarse(u.get('latitude'))*Math.PI/180,lo=coarse(u.get('longitude'))*Math.PI/180,p2=coarse(lng)*Math.PI/180,dLat=la-p1,dLon=lo-p2,h=Math.sin(dLat/2)**2+Math.cos(p1)*Math.cos(la)*Math.sin(dLon/2)**2;return{user:u,km:earth*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h))};}).filter(x=>x.km<=radius).sort((a,b)=>a.km-b.km).slice(0,60);
    const decorated=await decorate(userId,nearby.map(x=>x.user)); const byId=new Map(decorated.map(x=>[Number(x.id),x]));
    return res.json({success:true,data:{users:nearby.map(x=>({...byId.get(Number(x.user.id)),distanceKm:Math.max(1,Math.round(x.km))})),radiusKm:radius}});
  } catch(error){console.error('[FriendDiscovery] nearby',error);return res.status(500).json({success:false,message:'Unable to load nearby users'});}
});

module.exports=router;
