'use strict';
const express=require('express'),crypto=require('crypto');const {Op}=require('sequelize');const {authenticateToken}=require('../middleware/auth');const db=require('../models');const stk=require('../services/mpesaStkService');const router=express.Router();const T=db.AirtimeTransaction;
const workerToken=()=>String(process.env.BINGWA_WORKER_TOKEN||'');
const workerEnabled=()=>String(process.env.BINGWA_WORKER_ENABLED||'false').toLowerCase()==='true'&&workerToken().length>=32;
/* The agent has no airtime menu steps yet, so airtime must not be sold: it would take money and deliver nothing. */
const airtimeOn=()=>false;
/* Only the automatic agent marks itself online (ready:true). ready:false (Stop, or the phone cannot work) closes checkout at once.
   A phone that merely loses its connection keeps checkout open for BINGWA_ACCEPT_OFFLINE_MINUTES (default 30): paid orders are
   recorded here and delivered oldest first when it returns. */
const acceptMinutes=()=>Math.max(2,Number(process.env.BINGWA_ACCEPT_OFFLINE_MINUTES)||30);
/* Wakes a waiting agent the moment an order is paid. */
const queueEvents=new (require('events'))();queueEvents.setMaxListeners(100);
let heartbeatReady=null;
/* One row per agent phone, so one phone pausing never closes checkout while another is still working. */
const heartbeatTable=()=>heartbeatReady||(heartbeatReady=db.sequelize.query('CREATE TABLE IF NOT EXISTS bingwa_agent_heartbeats (worker_id VARCHAR(80) PRIMARY KEY, seen_at TIMESTAMPTZ NOT NULL)').catch(e=>{heartbeatReady=null;throw e;}));
async function agentSeen(id){await heartbeatTable();await db.sequelize.query('INSERT INTO bingwa_agent_heartbeats (worker_id,seen_at) VALUES (:id,NOW()) ON CONFLICT (worker_id) DO UPDATE SET seen_at=NOW()',{replacements:{id}});}
async function agentGone(id){await heartbeatTable();await db.sequelize.query('DELETE FROM bingwa_agent_heartbeats WHERE worker_id=:id',{replacements:{id}});}
async function agentOnline(){if(!workerEnabled())return false;try{await heartbeatTable();const [rows]=await db.sequelize.query("SELECT 1 FROM bingwa_agent_heartbeats WHERE seen_at > NOW() - (:m * INTERVAL '1 minute') LIMIT 1",{replacements:{m:acceptMinutes()}});return rows.length>0;}catch(e){console.error('[airtime] heartbeat',e.message);return false;}}
/* Tells the apps (and you) why checkout is closed. */
const dataStatus=on=>on?{enabled:true}:{enabled:false,reason:workerEnabled()?'agent_offline':'not_enabled'};
const offline=()=>Object.assign(new Error('Bingwa fulfilment is temporarily unavailable. No payment has been requested.'),{statusCode:503,code:'BINGWA_WORKER_OFFLINE'});
const noAirtime=()=>Object.assign(new Error('Airtime is not available yet. Please choose a data bundle.'),{statusCode:503,code:'AIRTIME_DISABLED'});
const profitKes=()=>Math.max(0,Number(process.env.BINGWA_PROFIT_KES??2));
function requireBingwaWorker(req,res,next){
 const expected=workerToken();
 const supplied=String(req.get('x-bingwa-worker-token')||req.get('authorization')||'').replace(/^Bearer\s+/i,'').trim();
 if(!workerEnabled()||expected.length<32||supplied.length!==expected.length||!crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(expected))){
  return res.status(401).json({success:false,message:'Bingwa worker is not authorized or is disabled.'});
 }
 return next();
}
const BINGWA_CATALOG = Object.freeze([
 {sku:'saf-1gb-1h',name:'1 GB · 1 hour',quantity:1,unit:'GB',validity:'1 hour',costPrice:20},
 {sku:'saf-250mb-24h',name:'250 MB · 24 hours',quantity:250,unit:'MB',validity:'24 hours',costPrice:20},
 {sku:'saf-750mb-50sms-24h',name:'750 MB + 50 SMS · 24 hours',quantity:750,unit:'MB',validity:'24 hours',costPrice:50},
 {sku:'saf-400mb-7d',name:'400 MB · 7 days',quantity:400,unit:'MB',validity:'7 days',costPrice:50},
 {sku:'saf-1-5gb-24h',name:'1.5 GB · 24 hours',quantity:1.5,unit:'GB',validity:'24 hours',costPrice:99},
 {sku:'saf-1gb-midnight',name:'1 GB · till midnight',quantity:1,unit:'GB',validity:'till midnight',costPrice:55},
 {sku:'saf-1-5gb-3h',name:'1.5 GB · 3 hours',quantity:1.5,unit:'GB',validity:'3 hours',costPrice:50},
 {sku:'saf-20min-midnight',name:'20 Minutes · till midnight',quantity:20,unit:'MIN',validity:'till midnight',costPrice:20,category:'Minutes'},
 {sku:'saf-50min-midnight',name:'50 Minutes · till midnight',quantity:50,unit:'MIN',validity:'till midnight',costPrice:50,category:'Minutes'},
 {sku:'saf-100min-midnight',name:'100 Minutes · till midnight',quantity:100,unit:'MIN',validity:'till midnight',costPrice:100,category:'Minutes'},
 {sku:'saf-150min-5h',name:'150 Minutes · 5 hours',quantity:150,unit:'MIN',validity:'5 hours',costPrice:50,category:'Minutes'},
 {sku:'saf-air40-24h',name:'KES 40 airtime · 24 hours',quantity:40,unit:'KES',validity:'24 hours',costPrice:20,category:'Airtime offers'},
 {sku:'saf-air100-24h',name:'KES 100 airtime · 24 hours',quantity:100,unit:'KES',validity:'24 hours',costPrice:50,category:'Airtime offers'},
 {sku:'saf-air200-24h',name:'KES 200 airtime · 24 hours',quantity:200,unit:'KES',validity:'24 hours',costPrice:100,category:'Airtime offers'}
]);
const catalogPublic = () => BINGWA_CATALOG.map(p=>({sku:p.sku,category:p.category||'Data',name:p.name,quantity:p.quantity,unit:p.unit,validity:p.validity,costPrice:p.costPrice,sellPrice:r2(p.costPrice+profitKes()),profit:r2(profitKes()),currency:'KES',network:'safaricom'}));

const phone=v=>{let p=String(v||'').replace(/[\s-]/g,'');if(/^0[17]\d{8}$/.test(p))p='+254'+p.slice(1);else if(/^254\d{9}$/.test(p))p='+'+p;return p};const valid=p=>/^\+254(?:7|1)\d{8}$/.test(p);const r2=n=>Math.round(Number(n)*100)/100;
const pub=t=>{const r=t.toJSON();return {id:r.id,serviceType:r.serviceType,network:r.network,recipientPhone:r.recipientPhone,bundleName:r.bundleName,bundleQuantity:r.bundleQuantity,bundleUnit:r.bundleUnit,bundleValidity:r.bundleValidity,faceValue:r.faceValue,sellPrice:r.sellPrice,profit:r.profit,currency:r.currency,status:r.status,paymentRef:r.paymentRef,providerRequestId:r.providerRequestId,providerStatus:r.providerStatus,paidAt:r.paidAt,fulfilledAt:r.fulfilledAt,createdAt:r.createdAt};};
async function fulfill(t){
 if(['success','fulfilling','refund_required','refunded'].includes(t.status))return;
 if(!workerEnabled()){await t.update({status:'refund_required',failureReason:'Bingwa fulfilment worker is not enabled. Payment must be reviewed before any retry.'});return;}
 await t.update({status:'paid',provider:'bingwa_sokoni',providerStatus:'awaiting_agent_worker',failureReason:null});
 queueEvents.emit('paid');
}
router.post(['/mpesa/callback','/pay-callback'],async(req,res)=>{try{const b=req.body?.Body?.stkCallback||req.body||{},code=b.ResultCode??b.result_code,id=b.CheckoutRequestID,t=id?await T?.findOne({where:{mpesaCheckoutId:id}}):null;/* A repeated or replayed callback must never re-queue an order that already moved on. */if(t&&['payment_pending','failed'].includes(t.status)){if(code===0||code==='0'){const amt=b.CallbackMetadata?.Item?.find(x=>x.Name==='Amount')?.Value,ref=b.CallbackMetadata?.Item?.find(x=>x.Name==='MpesaReceiptNumber')?.Value;if(['success','refunded'].includes(t.status))return res.status(200).json({ResultCode:0,ResultDesc:'Accepted'});if(amt!=null&&Math.abs(Number(amt)-Number(t.sellPrice))>.5)await t.update({status:'refund_required',failureReason:'M-Pesa amount mismatch'});else{await t.update({status:'paid',paymentRef:ref||id,paidAt:new Date()});await fulfill(t);}}else if(code!=null)await t.update({status:'failed',failureReason:b.ResultDesc||'M-Pesa payment was not completed'});}}catch(e){console.error('[airtime] M-Pesa callback',e.message);}return res.status(200).json({ResultCode:0,ResultDesc:'Accepted'});});
/* A payment Safaricom cannot confirm yet is asked about again after 10s, not on every wake-up. */
const unconfirmed=new Map();
/* Marks the oldest paid order as this phone's. Returns null when nothing is ready. */
async function claimNext(workerId,resume){
 // A worker that claimed an order but never reported back must not leave it pending forever.
 // Never auto-requeue an expired USSD attempt: the bundle may have been delivered despite a lost response.
 const staleBefore=new Date(Date.now()-20*60*1000);
 await T.update({status:'refund_required',providerStatus:'worker_claim_expired',failureReason:'Agent worker did not report a verified USSD result. Manual review required; do not retry automatically.'},{where:{status:'fulfilling',provider:'bingwa_sokoni',updatedAt:{[Op.lt]:staleBefore}}});
 // The agent is idle but still owns an order: the earlier answer was lost on the network. Send the same one again.
 // The phone remembers every order it has dialled, so this can never deliver twice.
 if(resume){const mine=(await T.findAll({where:{status:'fulfilling',provider:'bingwa_sokoni'},order:[['paidAt','ASC']]})).find(t=>t.metadata?.bingwaWorkerId===workerId);if(mine)return mine;}
 // Never spend airtime on a callback alone: Safaricom itself must confirm the money was paid.
 for(const t of await T.findAll({where:{status:'paid',provider:'bingwa_sokoni'},order:[['paidAt','ASC'],['createdAt','ASC']],limit:20})){
  if(Date.now()-(unconfirmed.get(t.id)||0)<10000)continue;
  const {state}=await stk.verifyCheckout(t.mpesaCheckoutId);
  if(state==='unknown'){if(unconfirmed.size>500)unconfirmed.clear();unconfirmed.set(t.id,Date.now());continue;}
  unconfirmed.delete(t.id);
  if(state==='failed'){await T.update({status:'failed',providerStatus:'payment_not_confirmed',failureReason:'Safaricom did not confirm this payment'},{where:{id:t.id,status:'paid'}});continue;}
  // Conditional update: only one phone can ever move an order from paid to fulfilling.
  const [n]=await T.update({status:'fulfilling',providerStatus:'claimed_by_worker',metadata:{...(t.metadata||{}),bingwaWorkerId:workerId,workerClaimedAt:new Date().toISOString()}},{where:{id:t.id,status:'paid'}});
  if(n)return T.findByPk(t.id);
 }
 return null;
}
const HOLD_MS=20000; // shorter than the agent's 30s read timeout
const nextPaid=ms=>new Promise(done=>{const end=()=>{clearTimeout(timer);queueEvents.removeListener('paid',end);done();};const timer=setTimeout(end,ms);queueEvents.once('paid',end);});
router.post('/worker/claim',requireBingwaWorker,async(req,res,next)=>{try{
 const workerId=String(req.body?.workerId||'').slice(0,80);if(!workerId)return res.status(400).json({success:false,message:'workerId is required'});
 // ready/busy come from the automatic agent. The manual admin console sends neither, so it never opens checkout.
 if(req.body?.ready===false){await agentGone(workerId);return res.status(204).end();}
 const auto=req.body?.ready===true;
 if(auto){await agentSeen(workerId);if(req.body?.busy===true)return res.status(204).end();}
 let gone=false;res.on('close',()=>{gone=true;});
 // wait:true holds the request open so a newly paid order reaches the phone at once.
 const until=Date.now()+(auto&&req.body?.wait===true?HOLD_MS:0);
 let claimed=await claimNext(workerId,auto);
 while(!claimed&&!gone&&Date.now()<until){await nextPaid(Math.min(3000,Math.max(1,until-Date.now())));if(!gone)claimed=await claimNext(workerId,false);}
 if(!claimed)return res.status(204).end();
 return res.json({success:true,data:{transaction:{id:claimed.id,serviceType:claimed.serviceType,recipientPhone:claimed.recipientPhone,bundleName:claimed.bundleName,bundleQuantity:claimed.bundleQuantity,bundleUnit:claimed.bundleUnit,bundleValidity:claimed.bundleValidity,faceValue:claimed.faceValue,sku:claimed.metadata?.bingwaSku||null},workerId}});
}catch(e){next(e);}});
router.post('/worker/result',requireBingwaWorker,async(req,res,next)=>{try{
 const id=String(req.body?.transactionId||''),workerId=String(req.body?.workerId||'').slice(0,80),outcome=String(req.body?.outcome||''),proof=String(req.body?.ussdConfirmation||'').trim().slice(0,1000);
 if(!id||!workerId||!['delivered','uncertain','failed','released'].includes(outcome))return res.status(400).json({success:false,message:'Valid transactionId, workerId and outcome are required'});
 const t=await T.findByPk(id);if(!t)return res.status(404).json({success:false,message:'Transaction not found'});
 const mine=String(t.metadata?.bingwaWorkerId||'')===workerId;
 // The same report sent again because our answer was lost.
 if(mine&&t.status!=='fulfilling'&&t.metadata?.bingwaWorkerResult?.outcome===outcome)return res.json({success:true,data:{transactionId:t.id,status:t.status}});
 // A proof that arrives after the 20 minute limit (phone was offline) still counts.
 const late=t.status==='refund_required'&&t.providerStatus==='worker_claim_expired'&&outcome!=='released';
 if(t.status!=='fulfilling'&&!late)return res.status(409).json({success:false,message:'Transaction is not currently claimed'});
 if(!mine)return res.status(403).json({success:false,message:'This transaction is assigned to another worker'});
 if(outcome==='released'){
  // The phone never dialled it, so it goes back to its place in the queue.
  const {bingwaWorkerId,workerClaimedAt,...meta}=t.metadata||{};
  await t.update({status:'paid',providerStatus:'awaiting_agent_worker',metadata:meta});queueEvents.emit('paid');
  return res.json({success:true,data:{transactionId:t.id,status:'paid'}});
 }
 if(outcome==='delivered'&&!proof)return res.status(400).json({success:false,message:'USSD delivery confirmation is required'});
 // The automatic agent may only confirm delivery from the delivery SMS; a USSD "submitted" screen is not enough.
 const delivered=outcome==='delivered'&&(!workerId.startsWith('necpra-auto')||req.body?.confirmationSource==='delivery_sms');
 await t.update({status:delivered?'success':'refund_required',providerStatus:delivered?'worker_confirmed_delivery':'worker_'+(outcome==='delivered'?'uncertain':outcome),fulfilledAt:delivered?new Date():null,failureReason:delivered?null:(outcome!=='failed'?'USSD result is uncertain; manual review required':'Bingwa purchase failed; refund review required'),profit:delivered?r2(Number(t.sellPrice)-Number(t.costPrice||t.faceValue)):t.profit,metadata:{...(t.metadata||{}),bingwaWorkerResult:{outcome,ussdConfirmation:proof,reportedAt:new Date().toISOString()}}});
 return res.json({success:true,data:{transactionId:t.id,status:delivered?'success':'refund_required'}});
}catch(e){next(e);}});
/* The agent owner checked with the customer ("Customer received it" / "Not received" in the app). */
router.post('/worker/confirm',requireBingwaWorker,async(req,res,next)=>{try{
 const t=await T.findByPk(String(req.body?.transactionId||''));
 if(!t)return res.status(404).json({success:false,message:'Transaction not found'});
 if(typeof req.body?.received!=='boolean'||!['refund_required','success'].includes(t.status)||!t.metadata?.bingwaWorkerId)return res.status(409).json({success:false,message:'This order cannot be confirmed now'});
 const ok=req.body.received;
 await t.update({status:ok?'success':'refund_required',providerStatus:ok?'agent_confirmed':'agent_not_received',fulfilledAt:ok?(t.fulfilledAt||new Date()):null,failureReason:ok?null:'Agent confirmed the customer did not receive it; refund review required',profit:ok?r2(Number(t.sellPrice)-Number(t.costPrice||t.faceValue)):t.profit});
 return res.json({success:true,data:{transactionId:t.id,status:t.status}});
}catch(e){next(e);}});
/* Live queue: pending = paid and waiting, processing = on the agent phone, completed = delivered today (Kenya time). */
async function queueView(){
 const midnight=new Date(Math.floor((Date.now()+3*3600000)/86400000)*86400000-3*3600000),base={provider:'bingwa_sokoni'};
 const groups={awaitingPayment:{where:{status:'payment_pending',createdAt:{[Op.gte]:new Date(Date.now()-15*60000)}},order:[['createdAt','ASC']]},
  pending:{where:{...base,status:'paid'},order:[['paidAt','ASC'],['createdAt','ASC']]},
  processing:{where:{...base,status:'fulfilling'},order:[['paidAt','ASC']]},
  completed:{where:{...base,status:'success',fulfilledAt:{[Op.gte]:midnight}},order:[['fulfilledAt','DESC']]},
  needsReview:{where:{...base,status:'refund_required'},order:[['createdAt','DESC']]}};
 const counts={},orders={};
 for(const [k,q] of Object.entries(groups)){counts[k]=await T.count({where:q.where});orders[k]=(await T.findAll({...q,limit:50})).map(pub);}
 await heartbeatTable();const [agents]=await db.sequelize.query('SELECT worker_id AS id, EXTRACT(EPOCH FROM (NOW()-seen_at))::int AS "secondsAgo" FROM bingwa_agent_heartbeats ORDER BY seen_at DESC LIMIT 10');
 return {counts,orders,agents,checkoutOpen:await agentOnline()};
}
router.get('/worker/queue',requireBingwaWorker,async(req,res,next)=>{try{const q=await queueView();res.json({success:true,data:{counts:q.counts}});}catch(e){next(e);}});
const guestHash=v=>crypto.createHash('sha256').update(String(v||'')).digest('hex');
const guestRateLimit=new Map();
/* Many buyers share one mobile-network IP, so the tight limit is per paying number and the IP limit is loose. */
function guestThrottle(req,res,next){const now=Date.now(),keys=[['ip:'+(req.ip||'unknown'),120],['payer:'+phone(req.body?.payerPhone||req.body?.phone),5]];for(const [k,max] of keys){const live=(guestRateLimit.get(k)||[]).filter(t=>now-t<60000);if(live.length>=max)return res.status(429).json({success:false,message:'Too many purchase attempts. Please wait a minute.'});live.push(now);guestRateLimit.set(k,live);}if(guestRateLimit.size>5000)for(const [k,v] of guestRateLimit)if(now-v[v.length-1]>=60000)guestRateLimit.delete(k);next();}
router.get(['/catalog','/guest/catalog'],(req,res)=>res.json({success:true,data:{products:catalogPublic(),currency:'KES',fulfilment:'bingwa_sokoni'}}));
router.get('/guest/config',async(req,res)=>{const on=await agentOnline();res.json({success:true,data:{airtime:{enabled:on&&airtimeOn(),min:10,max:10000,profitKes:profitKes()},data:dataStatus(on),voice:{enabled:false,reason:'Voice bundles are not enabled'}}});});
router.post('/guest/purchase',guestThrottle,async(req,res,next)=>{try{
 const st=String(req.body?.serviceType||'airtime').toLowerCase();
 if(!['airtime','data'].includes(st))throw Object.assign(new Error('Only airtime and mobile data are currently available'),{statusCode:400});
 if(!await agentOnline())throw offline();
 if(st==='airtime'&&!airtimeOn())throw noAirtime();
 const p=phone(req.body?.recipientPhone||req.body?.phone);if(!valid(p))throw Object.assign(new Error('Enter a valid Kenyan recipient number'),{statusCode:400});
 const payer=req.body?.payerPhone?phone(req.body.payerPhone):p;if(!valid(payer))throw Object.assign(new Error('Enter a valid M-Pesa number'),{statusCode:400});
 let amount=Number(req.body?.amount),product=null;
 if(st==='data'){product=BINGWA_CATALOG.find(x=>x.sku===String(req.body?.sku||''));if(!product)throw Object.assign(new Error('Choose a valid bundle from the NECPRA catalogue.'),{statusCode:400,code:'INVALID_BUNDLE'});amount=product.costPrice;}
 if(st==='airtime'&&(!Number.isFinite(amount)||amount<10||amount>10000))throw Object.assign(new Error('Airtime amount must be between KES 10 and KES 10,000'),{statusCode:400});
 const idem=String(req.body?.idempotencyKey||crypto.randomUUID()).slice(0,120),old=await T.findOne({where:{idempotencyKey:idem,userId:null}});
 if(old)throw Object.assign(new Error('This order was already submitted. Check its status using the original tracking link.'),{statusCode:409});
 const guestToken=crypto.randomBytes(32).toString('hex'),sell=r2(amount+profitKes());
 const t=await T.create({userId:null,serviceType:st,network:'kenya',recipientPhone:p,bundleName:product?product.name:null,bundleQuantity:product?product.quantity:null,bundleUnit:product?product.unit:null,bundleValidity:product?product.validity:null,faceValue:r2(amount),costPrice:r2(amount),sellPrice:sell,profit:r2(sell-amount),idempotencyKey:idem,metadata:{source:'guest-checkout',payerPhone:payer,guestTokenHash:guestHash(guestToken),bingwaSku:product?.sku||null}});
 let out;try{out=await stk.initiate({req,module:'airtime',txType:st,reference:t.id,description:stk.text.airtime(p,st),stkReference:'AIR'+p.replace(/\D/g,'').slice(-6),stkDesc:st==='data'?'Mobile Data':'Airtime',payer:{userId:null,phone:payer},guestAirtime:true,profile:'airtime',amount:sell,beneficiaries:[{type:'platform'}],payload:{recipientPhone:p,serviceType:st}});}catch(e){await t.update({status:'failed',failureReason:String(e.message||'M-Pesa STK push failed').slice(0,250)}).catch(()=>{});throw e;}
 await t.update({mpesaCheckoutId:out.checkoutRequestId,metadata:{...(t.metadata||{}),stkTransactionId:out.transaction.id,payment_description:out.transaction.description}});
 res.status(201).json({success:true,data:{transaction:pub(t),guestToken,checkoutRequestId:out.checkoutRequestId,customerMessage:out.customerMessage}});
}catch(e){next(e);}});
router.get('/guest/transactions/:id',async(req,res,next)=>{try{
 const token=String(req.get('x-necpra-guest-token')||'');if(!/^[a-f0-9]{64}$/.test(token))return res.status(401).json({success:false,message:'Guest order access token is required.'});
 const t=await T.findOne({where:{id:req.params.id,userId:null}});if(!t)return res.status(404).json({success:false,message:'Order not found'});
 const stored=String(t.metadata?.guestTokenHash||''),supplied=guestHash(token);
 if(stored.length!==supplied.length||!crypto.timingSafeEqual(Buffer.from(stored),Buffer.from(supplied)))return res.status(403).json({success:false,message:'Invalid guest order access token.'});
 res.json({success:true,data:{transaction:pub(t),failureReason:t.failureReason||null}});
}catch(e){next(e);}});

router.use(authenticateToken);
router.get('/config',async(req,res)=>{const on=await agentOnline();res.json({success:true,data:{airtime:{enabled:on&&airtimeOn(),min:10,max:10000,profitKes:profitKes()},data:dataStatus(on),voice:{enabled:false,reason:'Voice bundles are not enabled'}}});});
router.post('/purchase',async(req,res,next)=>{try{if(!await agentOnline())throw offline();const st=String(req.body?.serviceType||'airtime').toLowerCase();if(st==='airtime'&&!airtimeOn())throw noAirtime();if(!['airtime','data'].includes(st))throw Object.assign(new Error('Only airtime and mobile data are currently purchasable'),{statusCode:400});const p=phone(req.body?.recipientPhone||req.body?.phone);if(!valid(p))throw Object.assign(new Error('Enter a valid Kenyan mobile number'),{statusCode:400});const payer=req.body?.payerPhone?phone(req.body.payerPhone):p;if(!valid(payer))throw Object.assign(new Error('Enter a valid M-Pesa number to pay from'),{statusCode:400});const idem=String(req.body?.idempotencyKey||crypto.randomUUID()).slice(0,120),old=await T.findOne({where:{idempotencyKey:idem,userId:req.user.id}});if(old){if(['failed','refund_required','refunded','reversed'].includes(old.status))return res.status(old.status==='failed'?502:409).json({success:false,message:old.failureReason||'Payment failed',data:{transaction:pub(old),idempotent:true}});return res.json({success:true,data:{transaction:pub(old),idempotent:true}});}let amount=Number(req.body?.amount),product=null;if(st==='data'){product=BINGWA_CATALOG.find(x=>x.sku===String(req.body?.sku||''));if(!product)throw Object.assign(new Error('Choose a valid bundle from the NECPRA catalogue.'),{statusCode:400,code:'INVALID_BUNDLE'});amount=product.costPrice;}if(st==='airtime'&&(!Number.isFinite(amount)||amount<10||amount>10000))throw Object.assign(new Error('Airtime amount must be between KES 10 and KES 10,000'),{statusCode:400});const sell=r2(amount+profitKes());const t=await T.create({userId:req.user.id,serviceType:st,network:'kenya',recipientPhone:p,bundleName:product?product.name:null,bundleQuantity:product?product.quantity:null,bundleUnit:product?product.unit:null,bundleValidity:product?product.validity:null,faceValue:r2(amount),costPrice:r2(amount),sellPrice:sell,profit:r2(sell-amount),idempotencyKey:idem,metadata:{source:'marketplace-digital-services',payerPhone:payer,bingwaSku:product?.sku||null}});let out;try{out=await stk.initiate({req,module:'airtime',txType:st,reference:t.id,description:stk.text.airtime(p,st),stkReference:'AIR'+p.replace(/\D/g,'').slice(-6),stkDesc:st==='data'?'Mobile Data':'Airtime',payer:{userId:req.user.id,phone:payer},profile:'airtime',amount:sell,beneficiaries:[{type:'platform'}],payload:{recipientPhone:p,serviceType:st}});}catch(e){await t.update({status:'failed',failureReason:String(e.message||'M-Pesa STK push failed').slice(0,250)}).catch(()=>{});throw e;}await t.update({mpesaCheckoutId:out.checkoutRequestId,metadata:{...(t.metadata||{}),stkTransactionId:out.transaction.id,payment_description:out.transaction.description}});res.status(201).json({success:true,data:{transaction:pub(t),checkoutRequestId:out.checkoutRequestId,description:out.transaction.description,summary:out.transaction.summary,customerMessage:out.customerMessage}});}catch(e){next(e);}});
router.get('/history',async(req,res,next)=>{try{const rows=await T.findAll({where:{userId:req.user.id},order:[['createdAt','DESC']],limit:50});res.json({success:true,data:{transactions:rows.map(pub)}});}catch(e){next(e);}});
router.get('/transactions/:id',async(req,res,next)=>{try{const t=await T.findOne({where:{id:req.params.id,userId:req.user.id}});if(!t)return res.status(404).json({success:false,message:'Transaction not found'});res.json({success:true,data:{transaction:pub(t),failureReason:t.failureReason||null}});}catch(e){next(e);}});
router.get('/admin/queue',async(req,res,next)=>{try{if(req.user?.role!=='admin')return res.status(403).json({success:false,message:'Admin access required'});res.json({success:true,data:await queueView()});}catch(e){next(e);}});
router.get('/admin/report',async(req,res,next)=>{try{if(req.user?.role!=='admin')return res.status(403).json({success:false,message:'Admin access required'});const since=req.query.since?new Date(req.query.since):new Date(Date.now()-30*86400000),rows=await T.findAll({where:{createdAt:{[Op.gte]:since}},order:[['createdAt','DESC']],limit:500}),summary=rows.reduce((a,t)=>(a.orders++,a.sales+=Number(t.sellPrice||0),a.profit+=Number(t.profit||0),a[t.status]=(a[t.status]||0)+1,a),{orders:0,sales:0,profit:0});res.json({success:true,data:{summary,transactions:rows.map(pub)}});}catch(e){next(e);}});

/* Shared-STK settler: paid orders are handed to the Bingwa worker; payment alone never means delivery. */
stk.registerModule('airtime',{
  async onPaid(tx){
    const t=await T.findByPk(tx.reference);if(!t)throw new Error('Airtime transaction not found');
    if(['success','fulfilling','refund_required','refunded'].includes(t.status))return;
    if(t.status!=='paid')await t.update({status:'paid',paymentRef:tx.mpesaReceipt||tx.checkoutRequestId,paidAt:new Date()});
    await fulfill(t);
  },
  async onFailed(tx){
    const t=await T.findByPk(tx.reference);
    if(t&&!['paid','success','fulfilling','refund_required','refunded'].includes(t.status))await t.update({status:'failed',failureReason:tx.resultDesc||'M-Pesa payment was not completed'});
  }
});

module.exports=router;