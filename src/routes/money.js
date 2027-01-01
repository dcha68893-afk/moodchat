'use strict';
const express=require('express');
const jwt=require('jsonwebtoken');
const { comparePassword }=require('../utils/passwordUtils');
const { authenticator } = require('otplib');
const stk=require('../services/mpesaStkService');
const eco=require('../services/ecosystemLink');
const rot=require('../services/chamaRotation');
const router=express.Router();
const { requireAdult, isAdultConfirmed, confirmAdult } = require('../middleware/requireAdult');
const db=()=>{const m=require('../models');
 // The models index exports the user model as `User` (getter), never `Users`. money.js read `d.Users`,
 // which was always undefined, so names fell back to "User <id>" and member search/add found nobody.
 return new Proxy(m,{get:(t,k)=>k==='Users'?(t.User||t.Users||(t.sequelize&&t.sequelize.models&&(t.sequelize.models.Users||t.sequelize.models.User))||null):t[k]});};
const uid=req=>Number(req.user?.id||req.user?.userId||req.user?.sub||req.userId);
const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(e=>{console.error('[money]',e.message);if(!res.headersSent)res.status(e.status||500).json({success:false,message:e.message||'Server error'});});
function ok(res,data,status=200){return res.status(status).json({success:true,...data});}
const moneyJwtSecret=()=>process.env.JWT_ACCESS_SECRET||process.env.JWT_SECRET||'';
function verifyMoneyStepUp(req,userId){const token=String(req.get('X-Money-Step-Up')||'').trim();const secret=moneyJwtSecret();if(!token||!secret)return false;try{const p=jwt.verify(token,secret);return p&&p.type==='money_step_up'&&Number(p.userId)===Number(userId);}catch(_){return false;}}
function requireMoneyStepUp(req,res,userId){if(!verifyMoneyStepUp(req,userId)){res.status(401).json({success:false,message:'Fresh account authentication is required for this money action.',errorCode:'MONEY_STEP_UP_REQUIRED'});return false;}return true;}

/* ---- 18+ confirmation (server-enforced; see middleware/requireAdult.js) ---- */
router.get('/adult-status',wrap(async(req,res)=>ok(res,{adultConfirmed:await isAdultConfirmed(uid(req))})));
router.post('/adult-confirm',wrap(async(req,res)=>{const at=await confirmAdult(uid(req));ok(res,{adultConfirmed:true,confirmedAt:at});}));
// Everything that changes money state needs the confirmation. Reads, the adult endpoints and payment-provider callbacks are exempt.
router.use((req,res,next)=>{
  if(req.method==='GET'||req.method==='HEAD'||req.method==='OPTIONS')return next();
  if(/callback/i.test(req.path)||req.path==='/adult-confirm'||req.path==='/adult-status')return next();
  return requireAdult(req,res,next);
});
function normalizePhone(phone){let d=String(phone||'').replace(/\D/g,'');if(/^0[17]\d{8}$/.test(d))d='254'+d.slice(1);else if(/^[17]\d{8}$/.test(d))d='254'+d;if(!/^254[17]\d{8}$/.test(d))throw Object.assign(new Error('Enter a valid Kenyan M-Pesa number (07XX XXX XXX)'),{status:400});return d;}
// STK prompts are sent ONLY by the shared service (services/mpesaStkService.js).
async function handleMoneyCallback(body){
 const d=db(),checkoutId=body?.CheckoutRequestID;if(!checkoutId)return;
 const items=body?.CallbackMetadata?.Item||[];const receipt=items.find(i=>i.Name==='MpesaReceiptNumber')?.Value;const amount=Number(items.find(i=>i.Name==='Amount')?.Value||0);
 const C=d.MoneyContribution&&await d.MoneyContribution.findOne({where:{paymentRef:checkoutId}});
 if(C){if(Number(C.amount)!==amount)return;if(body.ResultCode===0||String(body.ResultCode)==='0'){if(C.status!=='paid'){const [moved]=await d.MoneyContribution.update({status:'paid',paymentRef:receipt||checkoutId,metadata:{...(C.metadata||{}),checkoutRequestId:checkoutId,receipt}},{where:{id:C.id,status:{[d.Op.ne]:'paid'}}});if(moved){await d.MoneyCircle.increment('collectedAmount',{by:amount,where:{id:C.circleId}});eco.announcePaid(d,C.circleId,C.contributorId,amount);}}}else if(C.status==='pending')await C.update({status:'failed',metadata:{...(C.metadata||{}),failureCode:body.ResultCode,failureDescription:body.ResultDesc}});return;}
 const R=d.MoneyRequest&&await d.MoneyRequest.findOne({where:{paymentRef:checkoutId}});if(R){if(Number(R.amount)!==amount)return;if(body.ResultCode===0||String(body.ResultCode)==='0'){if(R.status!=='paid')await R.update({status:'paid',paymentRef:receipt||checkoutId,metadata:{...(R.metadata||{}),checkoutRequestId:checkoutId,receipt}});}else if(R.status==='requested')await R.update({metadata:{...(R.metadata||{}),failureCode:body.ResultCode,failureDescription:body.ResultDesc}});}
}

router.post('/security/step-up',wrap(async(req,res)=>{const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});const password=String(req.body?.password||'');const otp=String(req.body?.otp||'').replace(/\D/g,'');if(!password)return res.status(400).json({success:false,message:'Account password is required'});const User=d.Users||d.User;if(!User)return res.status(500).json({success:false,message:'User service unavailable'});const user=await User.findByPk(userId);if(!user)return res.status(401).json({success:false,message:'Account not found'});if(user.hasLocalPassword===false)return res.status(400).json({success:false,message:'This account has no local password. Set a password in account security before using Money.',errorCode:'MONEY_PASSWORD_NOT_SET'});const valid=await comparePassword(password,user.password);if(!valid)return res.status(401).json({success:false,message:'Incorrect account password. Use the same password you use for NECPRA sign-in.',errorCode:'MONEY_STEP_UP_FAILED'});if(user.mfaEnabled){if(!otp)return res.status(428).json({success:false,message:'Enter the 6-digit authenticator code to continue.',errorCode:'MONEY_OTP_REQUIRED'});authenticator.options={...authenticator.options,window:1};if(otp.length!==6||!user.mfaSecret||!authenticator.verify({token:otp,secret:user.mfaSecret}))return res.status(401).json({success:false,message:'Invalid or expired authenticator code. Open your authenticator app and enter the current 6-digit code.',errorCode:'MONEY_OTP_FAILED'});}const secret=moneyJwtSecret();if(!secret)return res.status(503).json({success:false,message:'Money security is not configured',errorCode:'MONEY_SECURITY_NOT_CONFIGURED'});const stepUpToken=jwt.sign({userId:Number(userId),type:'money_step_up'},secret,{expiresIn:'10m'});return ok(res,{stepUpToken,expiresIn:600},200);}));

router.get('/overview',wrap(async(req,res)=>{
 const d=db(), userId=uid(req); if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const memberRows=d.MoneyCircleMember?await d.MoneyCircleMember.findAll({where:{userId,status:'active'},attributes:['circleId']}):[];
 const memberIds=memberRows.map(x=>x.circleId);
 const [circles,requests,contributions]=await Promise.all([
  d.MoneyCircle?.findAll({where:{[d.Op.and]:[memberIds.length?{[d.Op.or]:[{ownerId:userId},{id:memberIds}]}:{ownerId:userId},{status:{[d.Op.ne]:'cancelled'}}]},order:[['createdAt','DESC']],limit:30})||[],
  d.MoneyRequest?.findAll({where:{requesterId:userId},order:[['createdAt','DESC']],limit:20})||[],
  d.MoneyContribution?.findAll({where:{contributorId:userId},order:[['createdAt','DESC']],limit:20})||[]
 ]);
 const activity=[
  ...requests.map(x=>({kind:'request',title:x.purpose||'Payment request',subtitle:x.status+' · '+x.recipientPhone.replace(/^(\\+?254|0)(\\d{2})\\d{5}(\\d{2})$/,'$1$2*****$3'),amount:x.amount,createdAt:x.createdAt})),
  ...contributions.map(x=>({kind:'contribution',title:'Circle contribution',subtitle:x.status,amount:x.amount,createdAt:x.createdAt}))
 ].sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt)).slice(0,20);
 const circleRows=circles.map(x=>x.toJSON());
 const cids=circleRows.map(c=>c.id),memberCounts=new Map(),myTotals=new Map();
 if(cids.length){
  const [ms,mc]=await Promise.all([
   d.MoneyCircleMember?d.MoneyCircleMember.findAll({where:{circleId:cids,status:'active'},attributes:['circleId']}):[],
   d.MoneyContribution?d.MoneyContribution.findAll({where:{circleId:cids,contributorId:userId,status:'paid'},attributes:['circleId','amount']}):[]
  ]);
  ms.forEach(m=>memberCounts.set(m.circleId,(memberCounts.get(m.circleId)||0)+1));
  mc.forEach(x=>myTotals.set(x.circleId,(myTotals.get(x.circleId)||0)+Number(x.amount||0)));
 }
 // Contributions this user still owes (fixed-amount circles, due within 3 days or overdue) - drives the bottom reminder ticker in the app shell
 const dues=[];
 try{const W=require('../services/moneyReminderWorker'),today=W.nairobiParts();
  for(const c of circles){const sc=c.settings&&c.settings.schedule;if(!sc||!sc.dueDate||sc.remindersEnabled===false)continue;
   const daysLeft=W.dayDiff(sc.dueDate,today);if(daysLeft>3)continue;if(daysLeft<=0&&W.remindersExpired(sc))continue; /* saver's reminder time limit is over: ticker stops too */
   const pm=await W.paidByMember(d,c);if(W.hasPaid(sc,pm.get(Number(userId))||0))continue;
   dues.push({circleId:c.id,name:c.name,amount:Number(sc.amountPerMember||0),dueDate:sc.dueDate,daysLeft});}}catch(e){console.error('[money] dues',e.message);}
 const tracked=circles.reduce((n,x)=>n+Number(x.collectedAmount||0),0);
 const pendingIncoming=d.MoneyRequest?await d.MoneyRequest.count({where:{recipientUserId:userId,status:'requested',expiresAt:{[d.Op.gt]:new Date()}}}):0;
 const pendingOutgoing=requests.filter(x=>x.status==='requested').length;
 return ok(res,{overview:{trackedAmount:tracked,circleCount:circleRows.length,pendingIncoming,pendingOutgoing},circles:circleRows.map(c=>({...c,isOwner:c.ownerId===userId,memberCount:memberCounts.get(c.id)||1,myContributed:myTotals.get(c.id)||0})),activity,dues});
}));

router.get('/circles',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const Member=d.MoneyCircleMember;
 let circles=[];
 if(Member){
  const rows=await Member.findAll({where:{userId,status:'active'},attributes:['circleId']});
  const ids=rows.map(x=>x.circleId);
  if(ids.length)circles=await d.MoneyCircle.findAll({where:{id:ids,status:{[d.Op.ne]:'cancelled'}},order:[['createdAt','DESC']]});
 }
 if(!circles.length&&d.MoneyCircle)circles=await d.MoneyCircle.findAll({where:{ownerId:userId,status:{[d.Op.ne]:'cancelled'}},order:[['createdAt','DESC']]});
 return ok(res,{circles});
}));

router.post('/circles',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const {name,purpose,targetAmount,type='other'}=req.body||{};
 const target=Number(targetAmount||0);
 if(!name||name.length>120)return res.status(400).json({success:false,message:'Circle name is required'});
 if(!Number.isFinite(target)||target<0)return res.status(400).json({success:false,message:'Invalid target amount'});
 const allowed=['chama','family','trip','event','emergency','project','purchase','other'];
 const circle=await d.MoneyCircle.create({ownerId:userId,name:name.trim(),purpose:String(purpose||'').trim()||null,targetAmount:target,type:allowed.includes(type)?type:'other'});
 if(d.MoneyCircleMember)await d.MoneyCircleMember.create({circleId:circle.id,userId,role:'owner',status:'active'});
 // Optional: create this chama FROM a group (groupChatId). The creator must be an admin of that group; all group members join the chama.
 let linkedGroup=null;
 const gcid=Number(req.body?.groupChatId);
 if(Number.isInteger(gcid)&&gcid>0){
  if(!(await eco.isGroupAdmin(d,gcid,userId))){await circle.destroy().catch(()=>{});return res.status(403).json({success:false,message:'Only an admin of that group can create a chama for it'});}
  const added=await eco.linkCircleToGroup(d,circle,gcid);linkedGroup={chatId:gcid,membersAdded:added};
 }
 // Where this chama receives money. Default = the owner's NECPRA wallet account so contributions work immediately.
 let receiving=null,receivingWarning=null;
 try{receiving=await setReceiving(d,circle,userId,req.body?.receiving||{method:'wallet'});}
 catch(e){receivingWarning=e.message||'Receiving account could not be set';console.warn('[money] receiving on create',e.message);}
 return ok(res,{circle,receiving,receivingWarning,linkedGroup},201);
}));

router.get('/circles/:id',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle||circle.status==='cancelled')return res.status(404).json({success:false,message:'Circle not found (it may have been deleted)'});
 const member=d.MoneyCircleMember?await d.MoneyCircleMember.findOne({where:{circleId:circle.id,userId,status:'active'}}):null;
 if(!member)return res.status(403).json({success:false,message:'Not a circle member'});
 // Every figure below comes from MoneyContribution rows. A row only becomes 'paid' inside
 // handleMoneyCallback after Safaricom confirms the payment, so neither the owner nor the
 // member can type a contribution in by hand.
 const allContribs=d.MoneyContribution?await d.MoneyContribution.findAll({where:{circleId:circle.id,status:['paid','pending']},order:[['createdAt','DESC']],limit:5000}):[];
 const memberRows=d.MoneyCircleMember?await d.MoneyCircleMember.findAll({where:{circleId:circle.id,status:'active'},order:[['createdAt','ASC']]}):[];
 const ids=[...new Set([...memberRows.map(m=>m.userId),...allContribs.map(c=>c.contributorId)])];
 const us=d.Users&&ids.length?await d.Users.findAll({where:{id:ids},attributes:['id','username','firstName','lastName','avatar']}):[];
 const nm=new Map(us.map(u=>[Number(u.id),[u.firstName,u.lastName].filter(Boolean).join(' ')||u.username||('User '+u.id)]));
 const av=new Map(us.map(u=>[Number(u.id),u.avatar||null]));
 const un=new Map(us.map(u=>[Number(u.id),u.username||null]));
 const stats=new Map(),guestMap=new Map();
 const now=Date.now();
 const isOffline=c=>!!c.method&&c.method!=='mpesa';
 allContribs.forEach(c=>{const k=Number(c.contributorId),meta=c.metadata||{},amt=Number(c.amount||0),off=isOffline(c);
  if(off&&k===0){ // cash/goods from someone who is not on Necpra, recorded by the owner under a typed name
   if(c.status!=='paid')return;const label=String(meta.guestName||'Guest').trim()||'Guest',gk=label.toLowerCase();
   const g=guestMap.get(gk)||{name:label,contributed:0,contributionCount:0,items:[],lastPaidAt:null};
   g.contributed+=amt;g.contributionCount++;if(meta.item)g.items.push(meta.item);if(!g.lastPaidAt||new Date(c.createdAt)>new Date(g.lastPaidAt))g.lastPaidAt=c.createdAt;guestMap.set(gk,g);return;}
  const e=stats.get(k)||{contributed:0,contributionCount:0,pendingAmount:0,lastPaidAt:null,mpesaAmount:0,cashAmount:0,items:[]};
  if(c.status==='paid'){e.contributed+=amt;e.contributionCount++;if(off){e.cashAmount+=amt;if(meta.item)e.items.push(meta.item);}else e.mpesaAmount+=amt;if(!e.lastPaidAt||new Date(c.createdAt)>new Date(e.lastPaidAt))e.lastPaidAt=c.createdAt;}
  else if(c.status==='pending'&&now-new Date(c.createdAt).getTime()<30*60*1000)e.pendingAmount+=amt;
  stats.set(k,e);});
 const blank={contributed:0,contributionCount:0,pendingAmount:0,lastPaidAt:null,mpesaAmount:0,cashAmount:0,items:[]};
 const members=memberRows.map(m=>{const k=Number(m.userId),e=stats.get(k)||blank;return {...m.toJSON(),name:nm.get(k)||('User '+m.userId),username:un.get(k)||null,avatar:av.get(k)||null,isYou:k===Number(userId),...e};})
  .sort((a,b)=>(b.contributed-a.contributed)||(a.role==='owner'?-1:b.role==='owner'?1:0)||String(a.name).localeCompare(String(b.name)));
 const W=require('../services/moneyReminderWorker');
 const sched=(circle.settings&&circle.settings.schedule&&circle.settings.schedule.dueDate)?circle.settings.schedule:null;
 if(sched){const pm=await W.paidByMember(d,circle);members.forEach(m=>{m.cyclePaid=pm.get(Number(m.userId))||0;m.owes=!W.hasPaid(sched,m.cyclePaid);});}
 const paidList=allContribs.filter(c=>c.status==='paid');
 const ledgerTotal=paidList.reduce((n,c)=>n+Number(c.amount||0),0);
 const cashTotal=paidList.filter(isOffline).reduce((n,c)=>n+Number(c.amount||0),0);
 const guests=[...guestMap.values()].sort((a,b)=>(b.contributed-a.contributed)||a.name.localeCompare(b.name));
 const rotState=(await rot.loadState(d,circle)).state;
 return ok(res,{circle,isOwner:circle.ownerId===userId,receiving:await receivingSummary(d,circle.id),groupChatId:eco.groupChatIdOf(circle),rotation:rotState,members,guests,schedule:sched?{...sched,daysLeft:W.dayDiff(sched.dueDate,W.nairobiParts())}:null,
  totals:{collected:ledgerTotal,mpesa:ledgerTotal-cashTotal,cash:cashTotal,paidCount:paidList.length,membersPaid:members.filter(m=>m.contributed>0||m.items.length>0).length,membersUnpaid:members.filter(m=>!(m.contributed>0||m.items.length>0)).length},
  contributions:paidList.slice(0,100).map(c=>{const meta=c.metadata||{},k=Number(c.contributorId),off=isOffline(c);return {...c.toJSON(),offline:off,item:meta.item||null,contributorName:(off&&k===0)?(meta.guestName||'Guest'):(nm.get(k)||'Member')}})});
}));

// Chama rotation (who receives now / next / already received). Owner-only writes. Records only: no money moves here.
router.put('/circles/:id/rotation',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 try{const circle=await rot.setOrder(d,req.params.id,userId,req.body?.order);const st=(await rot.loadState(d,circle)).state;return ok(res,{rotation:st});}
 catch(e){return res.status(e.status||500).json({success:false,message:e.message||'Could not save the rotation',errorCode:e.errorCode});}
}));
router.post('/circles/:id/rotation/payout',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 if(!requireMoneyStepUp(req,res,userId))return;
 try{
  const out=await rot.recordPayout(d,req.params.id,userId,{payoutId:req.body?.id,amount:req.body?.amount,note:req.body?.note});
  const st=(await rot.loadState(d,out.circle)).state;
  if(out.entry){try{const nm=(st.history[0]&&st.history[0].name)||'a member';
   await eco.announce(d,out.circle,'payout','Payout recorded: '+out.circle.name,nm+' received KSh '+Number(out.entry.amount).toLocaleString('en-KE')+' from the chama.'+(st.current?' Next in line: '+st.current.name+'.':''));}catch(e){console.warn('[money] payout notify failed',e.message);}}
  return ok(res,{rotation:st,replay:!!out.replay},out.replay?200:201);
 }catch(e){return res.status(e.status||500).json({success:false,message:e.message||'Could not record the payout',errorCode:e.errorCode});}
}));

// Type-to-search for the "Add member" box (owner only, same rule as adding).
router.get('/circles/:id/member-search',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle)return res.status(404).json({success:false,message:'Circle not found'});
 if(circle.ownerId!==userId)return res.status(403).json({success:false,message:'Only the circle owner can add members'});
 const U=d.Users;if(!U)return res.status(503).json({success:false,message:'User service unavailable'});
 const q=String(req.query.q||'').trim().replace(/^@/,'').slice(0,40);
 const have=new Set((await d.MoneyCircleMember.findAll({where:{circleId:circle.id,status:'active'},attributes:['userId']})).map(m=>Number(m.userId)));
 let friendUsers=[];
 try{if(d.Friend&&d.Friend.getUserFriends){friendUsers=(await d.Friend.getUserFriends(userId)).map(r=>r.user).filter(Boolean);}}catch(_){friendUsers=[];}
 const friendIds=new Set(friendUsers.map(u=>Number(u.id)));
 let users=[];
 if(q.length>=2){
  const like=q.replace(/[\\%_]/g,'\\$&'),Op=d.Op;
  const or=[{username:{[Op.iLike]:'%'+like+'%'}},{firstName:{[Op.iLike]:'%'+like+'%'}},{lastName:{[Op.iLike]:'%'+like+'%'}}];
  const digits=q.replace(/\D/g,'');
  if(digits.length>=9)or.push({phone:{[Op.like]:'%'+digits.slice(-9)}});
  users=await U.findAll({where:{isActive:true,[Op.or]:or},attributes:['id','username','firstName','lastName','avatar'],limit:25});
 }else if(!q){users=friendUsers.slice(0,30);}
 const out=users.filter(u=>!have.has(Number(u.id))).map(u=>({id:u.id,username:u.username||null,displayName:[u.firstName,u.lastName].filter(Boolean).join(' ')||u.username||('User '+u.id),avatar:u.avatar||null,isFriend:friendIds.has(Number(u.id))}))
  .sort((a,b)=>(b.isFriend-a.isFriend)||String(a.displayName).localeCompare(String(b.displayName)));
 return ok(res,{users:out,query:q,suggestions:!q});
}));

router.post('/circles/:id/members',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle)return res.status(404).json({success:false,message:'Circle not found'});
 if(circle.ownerId!==userId)return res.status(403).json({success:false,message:'Only the circle owner can add members'});
 let targetId=Number(req.body?.userId);
 if(!Number.isInteger(targetId)||targetId<1){
  const U=d.Users,phoneRaw=String(req.body?.phone||'').trim(),uname=String(req.body?.username||'').trim().replace(/^@/,'');
  let found=null;
  if(U&&phoneRaw){let ph;try{ph=normalizePhone(phoneRaw);}catch(e){return res.status(400).json({success:false,message:e.message});}found=await U.findOne({where:{phone:{[d.Op.or]:[ph,'+'+ph,'0'+ph.slice(3)]}}});}
  else if(U&&uname){found=await U.findOne({where:{username:{[d.Op.iLike]:uname.replace(/[\\%_]/g,'\\$&')}}});}
  if(!found)return res.status(404).json({success:false,message:'No Necpra account matches that. Ask them to join Necpra first, or pick them from the search results.',errorCode:'MONEY_MEMBER_NOT_FOUND'});
  targetId=Number(found.id);
 }
 const [member,created]=await d.MoneyCircleMember.findOrCreate({where:{circleId:circle.id,userId:targetId},defaults:{circleId:circle.id,userId:targetId,role:'member',status:'active'}});
 if(!created&&member.status!=='active')await member.update({status:'active'});
 if(created&&targetId!==userId){try{const W=require('../services/moneyReminderWorker'),sc=circle.settings&&circle.settings.schedule;
  const amt=sc&&Number(sc.amountPerMember)>0?' Contribution: KSh '+Number(sc.amountPerMember).toLocaleString('en-KE')+(sc.dueDate?' by '+sc.dueDate:'')+'.':'';
  await W.notify(targetId,circle,'You were added to "'+circle.name+'"','You are now a member of this Money Circle.'+amt,'added');}catch(e){console.warn('[money] add-member notify failed',e.message);}}
 return ok(res,{member,created},created?201:200);
}));

// Join by code: the code is the circle id, shared by the owner. Nothing is visible to the applicant until the owner accepts.
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Row lock so two requests arriving together cannot overwrite each other in settings.joinRequests.
const withCircle=(d,id,fn)=>d.sequelize.transaction(async t=>{
 const circle=UUID_RE.test(id)?await d.MoneyCircle.findByPk(id,{transaction:t,lock:t.LOCK.UPDATE}):null;
 if(!circle||circle.status==='cancelled')throw Object.assign(new Error('No chama matches that code'),{status:404});
 return fn(circle,t,(circle.settings&&circle.settings.joinRequests)||[]);
});
const notifyQuietly=async(userId,circle,title,body,kind)=>{try{await require('../services/moneyReminderWorker').notify(userId,circle,title,body,kind);}catch(e){console.warn('[money] join notify failed',e.message);}};
router.post('/circles/:id/join-request',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const u=await d.Users.findByPk(userId,{attributes:['id','username','firstName','lastName']});
 const name=(u&&([u.firstName,u.lastName].filter(Boolean).join(' ')||u.username))||('User '+userId);
 const r=await withCircle(d,req.params.id,async(circle,t,list)=>{
  const member=await d.MoneyCircleMember.findOne({where:{circleId:circle.id,userId,status:'active'},transaction:t});
  if(member)throw Object.assign(new Error('You are already a member of this chama'),{status:409});
  if(list.some(x=>Number(x.userId)===userId))return {circle,isNew:false};
  if(list.length>=50)throw Object.assign(new Error('This chama has too many pending requests'),{status:429});
  await circle.update({settings:{...circle.settings,joinRequests:[...list,{userId,name,at:new Date().toISOString()}]}},{transaction:t});
  return {circle,isNew:true};
 });
 if(r.isNew)await notifyQuietly(r.circle.ownerId,r.circle,name+' wants to join "'+r.circle.name+'"','Open the chama to accept or decline.','join_request');
 return ok(res,{name:r.circle.name},201);
}));
router.post('/circles/:id/join-requests/:userId',wrap(async(req,res)=>{
 const d=db(),userId=uid(req),target=Number(req.params.userId),approve=req.body?.approve===true;
 const circle=await withCircle(d,req.params.id,async(circle,t,list)=>{
  if(circle.ownerId!==userId)throw Object.assign(new Error('Only the chama owner can answer requests'),{status:403});
  if(!list.some(x=>Number(x.userId)===target))throw Object.assign(new Error('That request is no longer pending'),{status:404});
  if(approve){
   const [member,created]=await d.MoneyCircleMember.findOrCreate({where:{circleId:circle.id,userId:target},defaults:{circleId:circle.id,userId:target,role:'member',status:'active'},transaction:t});
   if(!created&&member.status!=='active')await member.update({status:'active'},{transaction:t});
  }
  await circle.update({settings:{...circle.settings,joinRequests:list.filter(x=>Number(x.userId)!==target)}},{transaction:t});
  return circle;
 });
 if(approve)await notifyQuietly(target,circle,'You joined "'+circle.name+'"','The owner accepted your request.','added');
 return ok(res,{approved:approve});
}));

// Groups the caller administers (to pick one when creating a chama for a group).
router.get('/my-groups',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const parts=await d.ChatParticipant.findAll({where:{userId,role:'admin'},attributes:['chatId']});
 const Chat=d.Chat;const chats=Chat&&parts.length?await Chat.findAll({where:{id:parts.map(p=>p.chatId),type:'group'},attributes:['id','name']}):[];
 return ok(res,{groups:chats.map(c=>({id:c.id,name:c.name||('Group '+c.id)}))});
}));

// ───── Admin review of chama receiving numbers ─────
// A chama that picks "a contact / M-Pesa number" that is NOT the owner's own registered number stays 'pending' (contributions paused)
// until a platform admin approves it here. Same admin rule as /api/voice: ADMIN_USER_IDS, ADMIN_EMAIL/ADMIN_USERNAME, token role, or DB role.
async function moneyIsAdmin(req){
 const id=uid(req);if(!id)return false;
 if(String(process.env.ADMIN_USER_IDS||'').split(',').map(v=>Number(v.trim())).filter(Number.isFinite).includes(id))return true;
 const lc=v=>String(v||'').toLowerCase().trim(),R=['admin','superadmin','administrator'];
 const ee=lc(process.env.ADMIN_EMAIL),eu=lc(process.env.ADMIN_USERNAME);
 if((ee&&lc(req.user&&req.user.email)===ee)||(eu&&lc(req.user&&req.user.username)===eu))return true;
 if(R.includes(lc(req.user&&req.user.role)))return true;
 const u=await db().Users?.findByPk(id,{attributes:['id','role']}).catch(()=>null);
 return R.includes(lc(u&&u.role));
}
router.get('/admin/receiving-accounts',wrap(async(req,res)=>{
 if(!(await moneyIsAdmin(req)))return res.status(403).json({success:false,message:'Admin access required'});
 const d=db(),st=['pending','approved','rejected'].includes(String(req.query.status))?String(req.query.status):'pending';
 const rows=await d.ReceivingAccount.findAll({where:{ownerType:'circle',status:st},order:[['createdAt','DESC']],limit:100});
 const circles=await d.MoneyCircle.findAll({where:{id:rows.map(r=>r.ownerId)},attributes:['id','name','ownerId']});
 const cm=new Map(circles.map(c=>[String(c.id),c]));
 const accounts=rows.map(r=>{const c=cm.get(String(r.ownerId));return {id:r.id,circleId:r.ownerId,circleName:c?c.name:null,ownerUserId:c?c.ownerId:null,method:r.method,accountNumber:r.accountNumber,accountName:r.accountName,status:r.status,rejectionReason:r.rejectionReason||null,submittedAt:r.createdAt};});
 return ok(res,{accounts});
}));
async function decideReceiving(req,res,approve){
 if(!(await moneyIsAdmin(req)))return res.status(403).json({success:false,message:'Admin access required'});
 const d=db(),adminId=uid(req);
 const ra=await d.ReceivingAccount.findOne({where:{id:req.params.id,ownerType:'circle'}});if(!ra)return res.status(404).json({success:false,message:'Receiving account not found'});
 if(ra.status!=='pending')return res.status(409).json({success:false,message:'This request was already '+ra.status});
 const reason=String(req.body?.reason||'').trim().slice(0,255);
 if(!approve&&!reason)return res.status(400).json({success:false,message:'Give a short reason so the chama owner knows what to fix'});
 if(approve){
  // The newly approved number replaces the previously approved one (only one active receiving account per chama).
  await d.ReceivingAccount.update({status:'suspended'},{where:{ownerType:'circle',ownerId:ra.ownerId,status:'approved',id:{[d.Op.ne]:ra.id}}});
  await ra.update({status:'approved',approvedBy:adminId,approvedAt:new Date(),rejectionReason:null});
 }else await ra.update({status:'rejected',rejectionReason:reason});
 try{const circle=await d.MoneyCircle.findByPk(ra.ownerId);if(circle)await require('../services/moneyReminderWorker').notify(circle.ownerId,circle,approve?'Receiving number approved: '+circle.name:'Receiving number not approved: '+circle.name,approve?'Your chama can now receive contributions on that number.':'Reason: '+reason+'. Open the chama settings to choose another number or use your Necpra account.',approve?'recv_ok':'recv_no');}catch(e){console.warn('[money] receiving notify failed',e.message);}
 return ok(res,{id:ra.id,status:ra.status});
}
router.post('/admin/receiving-accounts/:id/approve',wrap((req,res)=>decideReceiving(req,res,true)));
router.post('/admin/receiving-accounts/:id/reject',wrap((req,res)=>decideReceiving(req,res,false)));

// ───── Ecosystem: link an existing chama to a group, re-sync group members, and one shared status view ─────
router.post('/circles/:id/link-group',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle)return res.status(404).json({success:false,message:'Circle not found'});
 if(circle.ownerId!==userId)return res.status(403).json({success:false,message:'Only the circle owner can link it to a group'});
 const chatId=Number(req.body?.chatId);if(!Number.isInteger(chatId)||chatId<1)return res.status(400).json({success:false,message:'Choose a group'});
 if(!(await eco.isGroupAdmin(d,chatId,userId)))return res.status(403).json({success:false,message:'You must be an admin of that group'});
 const added=await eco.linkCircleToGroup(d,circle,chatId);
 return ok(res,{linked:true,chatId,membersAdded:added});
}));
// Group admin/owner pulls in people who joined the group after it was linked (never automatic: joining a chama means being asked for money).
router.post('/circles/:id/sync-group',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle)return res.status(404).json({success:false,message:'Circle not found'});
 if(circle.ownerId!==userId)return res.status(403).json({success:false,message:'Only the circle owner can sync members'});
 const chatId=eco.groupChatIdOf(circle);if(!chatId)return res.status(409).json({success:false,message:'This chama is not linked to a group'});
 return ok(res,{membersAdded:await eco.syncGroupMembers(d,circle,chatId)});
}));
// One view for the group screen / chama screen: who paid, what is collected, linked DUKA group-buy orders.
router.get('/circles/:id/ecosystem',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle)return res.status(404).json({success:false,message:'Circle not found'});
 const me=await d.MoneyCircleMember.findOne({where:{circleId:circle.id,userId,status:'active'}});if(!me)return res.status(404).json({success:false,message:'Circle not found'});
 const sm=await eco.summary(d,circle),isOwner=circle.ownerId===userId;
 // Other members see paid / not paid only; the owner also sees the amounts per member.
 const members=sm.members.map(m=>isOwner?m:{userId:m.userId,hasPaid:m.hasPaid});
 return ok(res,{circle:{id:circle.id,name:circle.name,status:circle.status},groupChatId:eco.groupChatIdOf(circle),summary:{...sm,members},orders:await eco.linkedOrders(d,circle.id),isOwner});
}));
// The chama(s) attached to a group chat (for the group screen). Group members only.
router.get('/by-group/:chatId',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const chatId=Number(req.params.chatId);if(!Number.isInteger(chatId)||chatId<1)return res.status(400).json({success:false,message:'Bad group'});
 const mine=await d.ChatParticipant.findOne({where:{chatId,userId}});if(!mine)return res.status(404).json({success:false,message:'Group not found'});
 const rows=await d.MoneyCircle.findAll({where:{status:'active'},attributes:['id','name','ownerId','collectedAmount','settings']});
 const circles=rows.filter(c=>eco.groupChatIdOf(c)===chatId).map(c=>({id:c.id,name:c.name,isOwner:c.ownerId===userId,collectedAmount:Number(c.collectedAmount||0),dueDate:c.settings&&c.settings.schedule&&c.settings.schedule.dueDate||null}));
 return ok(res,{circles});
}));

// Owner sets / changes / clears the contribution schedule. Changing it starts a new cycle (startedAt = now),
// so earlier payments no longer count as "paid" for the new due date.
router.put('/circles/:id/schedule',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle)return res.status(404).json({success:false,message:'Circle not found'});
 if(circle.ownerId!==userId)return res.status(403).json({success:false,message:'Only the circle owner can set the schedule'});
 const W=require('../services/moneyReminderWorker');
 const settings={...(circle.settings||{})};
 if(req.body?.clear===true){delete settings.schedule;delete settings.reminderLog;}
 else{
  const dueDate=String(req.body?.dueDate||'').trim(),amount=Number(req.body?.amountPerMember||0);
  if(!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)||isNaN(Date.parse(dueDate+'T00:00:00Z')))return res.status(400).json({success:false,message:'Choose a valid due date'});
  if(!Number.isFinite(amount)||amount<0||amount>1000000)return res.status(400).json({success:false,message:'Enter a valid amount per member'});
  // How long reminders keep coming after the due date: { value, unit:'hours'|'days' } (max 90 days). Omitted => keep the existing choice, else 7 days.
  let reminderDuration=W.parseDuration(circle.settings&&circle.settings.schedule&&circle.settings.schedule.reminderDuration)||{value:7,unit:'days'};
  if(req.body?.reminderDuration!==undefined){
   const pd=W.parseDuration(req.body.reminderDuration);
   if(!pd)return res.status(400).json({success:false,message:'Choose how long reminders should appear: 1 hour up to 90 days'});
   reminderDuration=pd;
  }
  settings.schedule={dueDate,amountPerMember:amount,remindersEnabled:req.body?.remindersEnabled!==false,startedAt:new Date().toISOString(),reminderDuration:{value:reminderDuration.value,unit:reminderDuration.unit}};
  delete settings.reminderLog;
 }
 circle.settings=settings;circle.changed('settings',true);await circle.save();
 if(settings.schedule){ // tell every other member right away
  const members=await d.MoneyCircleMember.findAll({where:{circleId:circle.id,status:'active'},attributes:['userId']});
  const sc=settings.schedule,amt=sc.amountPerMember>0?'KSh '+Number(sc.amountPerMember).toLocaleString('en-KE'):'your contribution';
  for(const m of members){if(Number(m.userId)===userId)continue;try{await W.notify(Number(m.userId),circle,'New contribution schedule: '+circle.name,'Please pay '+amt+' by '+sc.dueDate+'. You will get reminders before the due date.','schedule');}catch(_){}}
 }
 return ok(res,{schedule:settings.schedule||null});
}));

// Owner prompts one chosen member (or all unpaid members) at any time. Paid members are never prompted.
router.post('/circles/:id/prompt',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle)return res.status(404).json({success:false,message:'Circle not found'});
 if(circle.ownerId!==userId)return res.status(403).json({success:false,message:'Only the circle owner can send prompts'});
 const W=require('../services/moneyReminderWorker');
 const sc=circle.settings&&circle.settings.schedule;
 const unpaid=sc&&sc.dueDate?await W.unpaidMembers(d,circle):(await d.MoneyCircleMember.findAll({where:{circleId:circle.id,status:'active'},attributes:['userId']})).map(m=>Number(m.userId));
 const target=req.body?.userId!=null?[Number(req.body.userId)]:unpaid;
 const log={...((circle.settings&&circle.settings.manualPrompts)||{})};const now=Date.now();let sent=0,skippedPaid=0,throttled=0;
 for(const t of target){
  if(t===userId)continue;
  if(!unpaid.includes(t)){skippedPaid++;continue;}
  if(log[t]&&now-log[t]<10*60*1000){throttled++;continue;} // max one manual prompt per member per 10 minutes
  const amt=sc&&Number(sc.amountPerMember)>0?'KSh '+Number(sc.amountPerMember).toLocaleString('en-KE'):'your contribution';
  try{await W.notify(t,circle,'Payment reminder: '+circle.name,'The circle owner is reminding you to pay '+amt+(sc&&sc.dueDate?' (due '+sc.dueDate+')':'')+'.','prompt');log[t]=now;sent++;}catch(e){console.warn('[money] prompt failed',e.message);}
 }
 circle.settings={...(circle.settings||{}),manualPrompts:log};circle.changed('settings',true);await circle.save();
 return ok(res,{sent,skippedPaid,throttled});
}));

// Cash / goods received outside M-Pesa (e.g. "1 goat + 1,000"). Only the circle owner can record these, they need a fresh
// password step-up, they are labelled as owner-recorded everywhere, and they can be voided (never silently edited).
router.post('/circles/:id/offline-contributions',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle)return res.status(404).json({success:false,message:'Circle not found'});
 if(circle.ownerId!==userId)return res.status(403).json({success:false,message:'Only the circle owner can record cash or goods'});
 if(!requireMoneyStepUp(req,res,userId))return;
 const b=req.body||{},amount=Number(b.amount||0),item=String(b.item||'').trim().slice(0,120),note=String(b.note||'').trim().slice(0,255);
 if(!Number.isFinite(amount)||amount<0||amount>10000000)return res.status(400).json({success:false,message:'Enter a valid cash amount (0 if only goods)'});
 if(!(amount>0)&&!item)return res.status(400).json({success:false,message:'Enter a cash amount or describe the goods (e.g. 1 goat)'});
 let contributorId=0,guestName=null;
 const targetId=Number(b.userId);
 if(Number.isInteger(targetId)&&targetId>0){
  const m=await d.MoneyCircleMember.findOne({where:{circleId:circle.id,userId:targetId,status:'active'}});
  if(!m)return res.status(400).json({success:false,message:'That person is not a member of this circle'});
  contributorId=targetId;
 }else{
  guestName=String(b.guestName||'').trim().replace(/\s+/g,' ').slice(0,80);
  if(guestName.length<2)return res.status(400).json({success:false,message:'Choose a member or type the contributor\'s name'});
 }
 const recent=await d.MoneyContribution.count({where:{circleId:circle.id,method:['cash','in_kind'],createdAt:{[d.Op.gte]:new Date(Date.now()-60*1000)}}});
 if(recent>=30)return res.status(429).json({success:false,message:'Too many entries in a minute. Wait a moment and try again.'});
 const contribution=await d.MoneyContribution.create({circleId:circle.id,contributorId,amount,method:item?'in_kind':'cash',status:'paid',note:note||null,
  metadata:{offline:true,recordedBy:userId,recordedAt:new Date().toISOString(),item:item||null,guestName}});
 if(amount>0){await d.MoneyCircle.increment('collectedAmount',{by:amount,where:{id:circle.id}});eco.announcePaid(d,circle.id,contributorId,amount);
  if(contributorId)require('../services/emailService').chamaNotice(contributorId,{title:'Contribution recorded: '+circle.name,body:'KSh '+Number(amount).toLocaleString('en-KE')+' was recorded as your contribution on '+new Date().toLocaleDateString('en-KE',{timeZone:'Africa/Nairobi'})+'. Reference: '+contribution.id+'.',dedupeKey:'contribution:'+contribution.id});}
 return ok(res,{contribution},201);
}));

router.post('/circles/:id/offline-contributions/:contributionId/void',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle)return res.status(404).json({success:false,message:'Circle not found'});
 if(circle.ownerId!==userId)return res.status(403).json({success:false,message:'Only the circle owner can void an entry'});
 if(!requireMoneyStepUp(req,res,userId))return;
 const c=await d.MoneyContribution.findOne({where:{id:req.params.contributionId,circleId:circle.id,method:['cash','in_kind'],status:'paid'}});
 if(!c)return res.status(404).json({success:false,message:'Cash or goods entry not found'});
 const [moved]=await d.MoneyContribution.update({status:'refunded',metadata:{...(c.metadata||{}),voided:true,voidedBy:userId,voidedAt:new Date().toISOString()}},{where:{id:c.id,status:'paid'}});
 if(moved&&Number(c.amount)>0)await d.MoneyCircle.decrement('collectedAmount',{by:Number(c.amount),where:{id:circle.id}});
 return ok(res,{voided:!!moved});
}));

router.post('/circles/:id/contributions',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle)return res.status(404).json({success:false,message:'Circle not found'});
 if(circle.status==='cancelled')return res.status(410).json({success:false,message:'This chama was deleted by its owner and no longer accepts contributions.'});
 const member=await d.MoneyCircleMember?.findOne({where:{circleId:circle.id,userId,status:'active'}});if(!member)return res.status(403).json({success:false,message:'Not a circle member'});
 const sc0=circle.settings&&circle.settings.schedule,fixedAmt=sc0&&Number(sc0.amountPerMember)>0?Number(sc0.amountPerMember):0; // owner turned "same amount for every member" on: prompt is exactly that amount
 const amount=fixedAmt||Number(req.body?.amount);if(!Number.isFinite(amount)||amount<=0)return res.status(400).json({success:false,message:'Valid amount required'});
 const contribution=await d.MoneyContribution.create({circleId:circle.id,contributorId:userId,amount,method:'mpesa',status:'pending',note:req.body?.note||null});
 return ok(res,{contribution,nextStep:'Call /money/circles/:id/contributions/:contributionId/pay with the payer phone.'},201);
}));

router.post('/circles/:id/contributions/:contributionId/pay',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const c=await d.MoneyContribution?.findOne({where:{id:req.params.contributionId,circleId:req.params.id,contributorId:userId,status:'pending'}});if(!c)return res.status(404).json({success:false,message:'Pending contribution not found'});
 const circle=await d.MoneyCircle.findByPk(c.circleId);if(!circle)return res.status(404).json({success:false,message:'Circle not found'});
 const isFund=/fundrais/i.test(circle.name||'')||(circle.settings&&circle.settings.kind==='fundraiser');
 // Beneficiary = the circle (its APPROVED receiving account is resolved + saved before the prompt is sent).
 const out=await stk.initiate({req,module:'money',txType:isFund?'fundraiser_contribution':'circle_contribution',reference:c.id,
  description:isFund?stk.text.fundraiser(circle.name):stk.text.circleContribution(circle.name),
  stkReference:stk.clean(circle.name,12),stkDesc:isFund?'Fundraiser':'Contribution',
  payer:{userId,phone:req.body?.phone},amount:Number(c.amount),beneficiaries:[{type:'circle',id:circle.id,name:circle.name}],payload:{circleId:circle.id,contributionId:c.id}});
 await c.update({paymentRef:out.checkoutRequestId,metadata:{...(c.metadata||{}),checkoutRequestId:out.checkoutRequestId,stkTransactionId:out.transaction.id}});
 return ok(res,{status:'pending',contributionId:c.id,checkoutRequestId:out.checkoutRequestId,payment:out.transaction,description:out.transaction.description,customerMessage:out.customerMessage},202);
}));


/* ───────── Chama receiving destination + delete ─────────
 * Receiving account = where the chama's money is meant to go. Two choices:
 *   wallet : the owner's NECPRA wallet account. NECPRA controls it, so it is approved immediately.
 *   phone  : an M-Pesa contact number. It is approved immediately only when it is the owner's OWN registered number
 *            (or CHAMA_PHONE_AUTO_APPROVE=true). Any other number goes to admin approval first, and contributions
 *            stay paused until it is approved, so nobody can point a chama at a stranger's number unchecked.
 * Only the owner can change it, with the same fresh-password step-up as other money actions. */
function _maskPhone(p){p=String(p||'');return p.length>=9?p.slice(0,5)+'•••'+p.slice(-3):p;}
function _acctView(r){if(!r)return null;return {id:r.id,method:r.method==='wallet'?'wallet':'phone',status:r.status,accountName:r.accountName,
 label:r.method==='wallet'?'Necpra account (wallet)':'M-Pesa '+_maskPhone(r.accountNumber),rejectionReason:r.rejectionReason||null};}
async function receivingSummary(d,circleId){
 try{const RA=d.ReceivingAccount;if(!RA)return {active:null,pending:null};
  const rows=await RA.findAll({where:{ownerType:'circle',ownerId:String(circleId),status:['approved','pending','rejected']},order:[['createdAt','DESC']],limit:10});
  const active=rows.find(r=>r.status==='approved')||null;
  const pending=rows.find(r=>r.status==='pending'&&(!active||new Date(r.createdAt)>new Date(active.approvedAt||active.createdAt)))||null;
  const rejected=!pending?rows.find(r=>r.status==='rejected'&&(!active||new Date(r.createdAt)>new Date(active.approvedAt||active.createdAt))):null;
  return {active:_acctView(active),pending:_acctView(pending),rejected:_acctView(rejected)};
 }catch(e){return {active:null,pending:null};}
}
async function setReceiving(d,circle,userId,spec){
 const RA=d.ReceivingAccount;if(!RA)throw Object.assign(new Error('Receiving accounts are unavailable'),{status:503});
 const method=String(spec.method||'wallet').toLowerCase()==='phone'||String(spec.method||'').toLowerCase()==='mpesa_phone'?'mpesa_phone':'wallet';
 const owner=d.Users?await d.Users.findByPk(userId,{attributes:['id','username','firstName','lastName','phone']}):null;
 const ownerName=owner?([owner.firstName,owner.lastName].filter(Boolean).join(' ')||owner.username||'Owner'):'Owner';
 const ownerKey=String(circle.id);
 if(method==='wallet'){
  await RA.update({status:'suspended'},{where:{ownerType:'circle',ownerId:ownerKey,status:['approved','pending']}});
  const row=await RA.create({ownerType:'circle',ownerId:ownerKey,method:'wallet',accountName:(circle.name+' (Necpra account)').slice(0,160),status:'approved',submittedBy:userId,approvedBy:userId,approvedAt:new Date(),metadata:{auto:'wallet',walletOwnerId:userId}});
  return _acctView(row);
 }
 let phone;try{phone=stk.normalizePhone(String(spec.phone||''));}catch(_){throw Object.assign(new Error('Enter a valid Safaricom number, e.g. 0712 345 678'),{status:400});}
 let own='';try{own=owner&&owner.phone?stk.normalizePhone(String(owner.phone)):'';}catch(_){own='';}
 const auto=(own&&own===phone)||String(process.env.CHAMA_PHONE_AUTO_APPROVE||'').toLowerCase()==='true';
 const name=String(spec.accountName||'').trim()||(auto&&own===phone?ownerName:'');
 if(!name)throw Object.assign(new Error('Enter the name registered on that M-Pesa number'),{status:400});
 const dup=await RA.findOne({where:{ownerType:'circle',ownerId:ownerKey,method:'mpesa_phone',accountNumber:phone,status:['approved','pending']}});
 if(dup)return _acctView(dup);
 if(auto)await RA.update({status:'suspended'},{where:{ownerType:'circle',ownerId:ownerKey,status:['approved','pending']}});
 else await RA.update({status:'suspended'},{where:{ownerType:'circle',ownerId:ownerKey,status:'pending'}}); // the old approved account keeps working until the new number is approved
 const row=await RA.create({ownerType:'circle',ownerId:ownerKey,method:'mpesa_phone',accountNumber:phone,accountName:name.slice(0,160),status:auto?'approved':'pending',submittedBy:userId,approvedBy:auto?userId:null,approvedAt:auto?new Date():null,metadata:{auto:auto?'owner_phone':null}});
 return _acctView(row);
}

router.get('/circles/:id/receiving',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle||circle.status==='cancelled')return res.status(404).json({success:false,message:'Circle not found'});
 const member=await d.MoneyCircleMember?.findOne({where:{circleId:circle.id,userId,status:'active'}});if(!member)return res.status(403).json({success:false,message:'Not a circle member'});
 return ok(res,{isOwner:circle.ownerId===userId,...(await receivingSummary(d,circle.id))});
}));

router.put('/circles/:id/receiving',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle||circle.status==='cancelled')return res.status(404).json({success:false,message:'Circle not found'});
 if(circle.ownerId!==userId)return res.status(403).json({success:false,message:'Only the chama owner can choose where money is received'});
 if(!requireMoneyStepUp(req,res,userId))return;
 const acct=await setReceiving(d,circle,userId,req.body||{});
 const pending=acct&&acct.status==='pending';
 return ok(res,{account:acct,...(await receivingSummary(d,circle.id)),message:pending?'Saved. This number must be approved before it receives money. Until then the current account is used.':'Saved. New contributions will be received there.'});
}));

// Delete a chama (owner only). Nothing collected -> removed completely. Money already collected -> the chama is closed and hidden but its
// ledger is kept (cancelled), because deleting records of real money would make it untraceable. Open M-Pesa prompts must finish first.
router.delete('/circles/:id',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const circle=await d.MoneyCircle?.findByPk(req.params.id);if(!circle)return res.status(404).json({success:false,message:'Circle not found'});
 if(circle.ownerId!==userId)return res.status(403).json({success:false,message:'Only the chama owner can delete it'});
 if(circle.status==='cancelled')return ok(res,{deleted:true,archived:true});
 if(!requireMoneyStepUp(req,res,userId))return;
 const pending=await d.MoneyContribution.count({where:{circleId:circle.id,status:'pending',createdAt:{[d.Op.gte]:new Date(Date.now()-15*60*1000)}}});
 if(pending>0)return res.status(409).json({success:false,message:'A member has an M-Pesa payment in progress. Wait a few minutes and try again.'});
 const paidRows=await d.MoneyContribution.count({where:{circleId:circle.id,status:'paid'}});
 const collected=Number(circle.collectedAmount||0);
 const memberIds=(await d.MoneyCircleMember.findAll({where:{circleId:circle.id,status:'active'},attributes:['userId']})).map(m=>Number(m.userId)).filter(x=>x&&x!==userId);
 let archived=false;
 await d.sequelize.transaction(async t=>{
  if(d.ReceivingAccount)await d.ReceivingAccount.update({status:'suspended'},{where:{ownerType:'circle',ownerId:String(circle.id),status:['approved','pending']},transaction:t});
  if(paidRows>0||collected>0){archived=true;await circle.update({status:'cancelled',settings:{...(circle.settings||{}),deletedAt:new Date().toISOString(),deletedBy:userId}},{transaction:t});}
  else{await d.MoneyContribution.destroy({where:{circleId:circle.id},transaction:t});await d.MoneyCircleMember.destroy({where:{circleId:circle.id},transaction:t});await circle.destroy({transaction:t});}
 });
 try{const W=require('../services/moneyReminderWorker');for(const m of memberIds)await W.notify(m,circle,'Chama closed: '+circle.name,'The owner has deleted this chama. It no longer accepts contributions.','closed');}catch(e){console.warn('[money] delete notify failed',e.message);}
 return ok(res,{deleted:true,archived,message:archived?'Chama closed and removed from your lists. Its contribution records were kept because money had already been collected.':'Chama deleted.'});
}));

router.get('/requests',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const now=new Date();
 await d.MoneyRequest?.update({status:'expired'},{where:{requesterId:userId,status:'requested',expiresAt:{[d.Op.lt]:now}}});
 const requests=await d.MoneyRequest?.findAll({where:{requesterId:userId},order:[['createdAt','DESC']],limit:50})||[];
 return ok(res,{requests:requests.map(x=>{const j=x.toJSON();j.recipientPhone=j.recipientPhone.replace(/^(\\+?254|0)(\\d{2})\\d{5}(\\d{2})$/,'$1$2*****$3');return j;})});
}));

router.get('/requests/incoming',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const now=new Date();
 await d.MoneyRequest?.update({status:'expired'},{where:{recipientUserId:userId,status:'requested',expiresAt:{[d.Op.lt]:now}}});
 const requests=await d.MoneyRequest?.findAll({where:{recipientUserId:userId},order:[['createdAt','DESC']],limit:50})||[];
 const User=d.Users;
 const requesterIds=[...new Set(requests.map(x=>x.requesterId))];
 const users=User&&requesterIds.length?await User.findAll({where:{id:requesterIds},attributes:['id','username','firstName','lastName','avatar','isVerified']}):[];
 const byId=new Map(users.map(u=>[u.id,u]));
 return ok(res,{requests:requests.map(x=>{const j=x.toJSON();delete j.recipientPhone;const u=byId.get(x.requesterId);j.requester=u?{id:u.id,username:u.username,displayName:u.displayName,avatar:u.avatar,isVerified:!!u.isVerified}:null;return j;})});
}));

router.get('/requests/:id',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const request=await d.MoneyRequest?.findByPk(req.params.id);if(!request)return res.status(404).json({success:false,message:'Payment request not found'});
 if(request.requesterId!==userId&&request.recipientUserId!==userId)return res.status(403).json({success:false,message:'You are not allowed to view this request'});
 if(request.status==='requested'&&request.expiresAt&&new Date(request.expiresAt)<new Date()){await request.update({status:'expired'});}
 const j=request.toJSON();
 if(request.recipientUserId!==userId)j.recipientPhone=j.recipientPhone.replace(/^(\\+?254|0)(\\d{2})\\d{5}(\\d{2})$/,'$1$2*****$3');
 else delete j.recipientPhone;
 return ok(res,{request:j});
}));

router.post('/requests/:id/cancel',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const request=await d.MoneyRequest?.findOne({where:{id:req.params.id,requesterId:userId,status:'requested'}});if(!request)return res.status(404).json({success:false,message:'Active payment request not found'});
 await request.update({status:'cancelled'});
 return ok(res,{request});
}));

router.post('/requests',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 if(!requireMoneyStepUp(req,res,userId))return;
 const amount=Number(req.body?.amount),rawPhone=String(req.body?.recipientPhone||'').trim(),purpose=String(req.body?.purpose||'').trim().slice(0,255);
 let phone;try{phone=normalizePhone(rawPhone);}catch(e){return res.status(400).json({success:false,message:'Enter a valid Kenyan M-Pesa number'});}
 if(!Number.isFinite(amount)||amount<=0||amount>50000)return res.status(400).json({success:false,message:'Amount must be between KSh 1 and KSh 50,000'});
 if(!purpose)return res.status(400).json({success:false,message:'A clear payment purpose is required'});
 const User=d.Users;
 let recipient=null;
 if(User)recipient=await User.findOne({where:{phone:{[d.Op.or]:[phone,'+'+phone,'0'+phone.slice(3)]}}});
 if(recipient&&d.UserBlock&&await d.UserBlock.findOne({where:{[d.Op.or]:[{blockerId:recipient.id,blockedId:userId},{blockerId:userId,blockedId:recipient.id}]}})){
  return res.status(403).json({success:false,message:'You cannot send a payment request to this person'});
 }
 const requester=User?await User.findByPk(userId,{attributes:['id','phone','username','firstName','lastName','isVerified']}):null;
 if(requester?.phone){try{if(normalizePhone(requester.phone)===phone)return res.status(400).json({success:false,message:'You cannot create a payment request to your own number'});}catch(_){}}
 const dayStart=new Date(Date.now()-24*60*60*1000);
 const recent=await d.MoneyRequest.count({where:{requesterId:userId,createdAt:{[d.Op.gte]:dayStart}}});
 if(recent>=20)return res.status(429).json({success:false,message:'Too many payment requests today. Try again tomorrow.'});
 const duplicate=await d.MoneyRequest.findOne({where:{requesterId:userId,recipientPhone:phone,amount,purpose,status:'requested',createdAt:{[d.Op.gte]:new Date(Date.now()-10*60*1000)}}});
 if(duplicate)return ok(res,{request:duplicate,nextStep:'This request already exists. Do not create another copy.'},200);
 const idem=String(req.get('Idempotency-Key')||'').trim().slice(0,120)||null;
 if(idem){const existing=await d.MoneyRequest.findOne({where:{requesterId:userId,idempotencyKey:idem}});if(existing)return ok(res,{request:existing,nextStep:'This request was already created.'},200);}
 const expiresAt=new Date(Date.now()+24*60*60*1000);
 const request=await d.MoneyRequest.create({requesterId:userId,recipientUserId:recipient?.id||null,recipientPhone:phone,amount,purpose,status:'requested',expiresAt,idempotencyKey:idem,metadata:{security:{recipientMatchedToNecpraAccount:!!recipient,requesterAccountVerified:!!requester?.isVerified,createdFromAuthenticatedSession:true},warning:recipient?'Verified NECPRA recipient account matched to this phone.':'This phone is not currently matched to a NECPRA account; verify the recipient through a trusted channel before any payment.'}});
 return ok(res,{request,nextStep:recipient?'Request created for a matched NECPRA account. The payer must independently verify the recipient and purpose before approving any future payment.':'Request created, but the recipient is not a matched NECPRA account. Do not pay based on the request alone.'},201);
}));

router.post('/requests/:id/pay',wrap(async(req,res)=>{
 const d=db(),userId=uid(req);if(!userId)return res.status(401).json({success:false,message:'Unauthorized'});
 const R=await d.MoneyRequest?.findOne({where:{id:req.params.id,recipientUserId:userId,status:'requested'}});
 if(!R)return res.status(404).json({success:false,message:'Active payment request not found'});
 if(R.expiresAt&&new Date(R.expiresAt)<new Date()){await R.update({status:'expired'});return res.status(410).json({success:false,message:'This request has expired'});}

 // Beneficiary = the person who made the request (the NECPRA account that will receive the money).
 const User=d.Users;const requester=User?await User.findByPk(R.requesterId):null;
 const reqName=requester?(requester.displayName||requester.username):'NECPRA user';
 const out=await stk.initiate({req,module:'money',txType:'payment_request',reference:R.id,description:stk.text.paymentTo(reqName),
  stkReference:'REQ'+String(R.id).replace(/-/g,'').slice(0,8).toUpperCase(),stkDesc:'Payment',
  payer:{userId,phone:req.body?.phone||R.recipientPhone},amount:Number(R.amount),beneficiaries:[{type:'user',id:R.requesterId,name:reqName}],payload:{requestId:R.id,purpose:R.purpose}});
 await R.update({paymentRef:out.checkoutRequestId,metadata:{...(R.metadata||{}),checkoutRequestId:out.checkoutRequestId,stkTransactionId:out.transaction.id}});
 return ok(res,{status:'pending',requestId:R.id,checkoutRequestId:out.checkoutRequestId,payment:out.transaction,description:out.transaction.description,customerMessage:out.customerMessage},202);
}));


/* Shared-STK settler: runs ONLY after Safaricom confirmed payment; idempotent (safe to retry). */
stk.registerModule('money',{
 async onPaid(tx,h){
  const d=db();
  if(tx.txType==='circle_contribution'||tx.txType==='fundraiser_contribution'){
   const C=await d.MoneyContribution.findByPk(tx.reference);if(!C)throw new Error('Contribution record not found');
   if(C.status==='paid')return;
   await d.sequelize.transaction(async t=>{
    const [moved]=await d.MoneyContribution.update({status:'paid',paymentRef:tx.mpesaReceipt||tx.checkoutRequestId,
     metadata:{...(C.metadata||{}),checkoutRequestId:tx.checkoutRequestId,receipt:tx.mpesaReceipt,stkTransactionId:tx.id,settledTo:tx.beneficiaryAccount}},
     {where:{id:C.id,status:{[d.Op.ne]:'paid'}},transaction:t});
    if(moved)await d.MoneyCircle.increment('collectedAmount',{by:Number(tx.amount),where:{id:C.circleId},transaction:t});
    if(moved)t.afterCommit(()=>{eco.announcePaid(d,C.circleId,C.contributorId,Number(tx.amount));});
   });
   return;
  }
  if(tx.txType==='payment_request'){
   const R=await d.MoneyRequest.findByPk(tx.reference);if(!R)throw new Error('Payment request not found');
   // the requester is the beneficiary: credit their NECPRA wallet once (reference STK-<tx>-0 makes a replay a no-op)
   await h.creditUserWallet(tx,R.requesterId,tx.amount,0);
   if(R.status!=='paid')await R.update({status:'paid',paymentRef:tx.mpesaReceipt||tx.checkoutRequestId,metadata:{...(R.metadata||{}),checkoutRequestId:tx.checkoutRequestId,receipt:tx.mpesaReceipt,stkTransactionId:tx.id}});
  }
 },
 async onFailed(tx){
  const d=db();
  if(tx.txType==='payment_request'){const R=await d.MoneyRequest.findByPk(tx.reference);if(R&&R.status==='requested')await R.update({metadata:{...(R.metadata||{}),failureCode:tx.resultCode,failureDescription:tx.resultDesc}});}
  else{const C=await d.MoneyContribution.findByPk(tx.reference);if(C&&C.status==='pending')await C.update({status:'failed',metadata:{...(C.metadata||{}),failureCode:tx.resultCode,failureDescription:tx.resultDesc}});}
 }
});

module.exports=router;

router.post(['/mpesa/callback','/pay-callback'],(req,res)=>{handleMoneyCallback(req.body?.Body?.stkCallback||req.body).then(()=>res.status(200).json({ResultCode:0,ResultDesc:'Accepted'})).catch(e=>{console.error('[money] callback',e.message);res.status(200).json({ResultCode:0,ResultDesc:'Accepted'});});});
router.mpesaCallback=(req,res)=>handleMoneyCallback(req.body?.Body?.stkCallback||req.body).then(()=>res.status(200).json({ResultCode:0,ResultDesc:'Accepted'})).catch(e=>{console.error('[money] callback',e.message);res.status(200).json({ResultCode:0,ResultDesc:'Accepted'});});
router.requireMoneyStepUp=requireMoneyStepUp;
