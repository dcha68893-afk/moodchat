'use strict';
const express=require('express'),crypto=require('crypto');const {Op}=require('sequelize');const {authenticateToken}=require('../middleware/auth');const db=require('../models');const stk=require('../services/mpesaStkService');const router=express.Router();const T=db.AirtimeTransaction;
const workerEnabled=()=>String(process.env.BINGWA_WORKER_ENABLED||'false').toLowerCase()==='true',markup=()=>Math.max(0,Number(process.env.BINGWA_MARKUP_PERCENT||5));
const phone=v=>{let p=String(v||'').replace(/[\s-]/g,'');if(/^0[17]\d{8}$/.test(p))p='+254'+p.slice(1);else if(/^254\d{9}$/.test(p))p='+'+p;return p};const valid=p=>/^\+254(?:7|1)\d{8}$/.test(p);const r2=n=>Math.round(Number(n)*100)/100;
const pub=t=>{const r=t.toJSON();return {id:r.id,serviceType:r.serviceType,network:r.network,recipientPhone:r.recipientPhone,bundleName:r.bundleName,bundleQuantity:r.bundleQuantity,bundleUnit:r.bundleUnit,bundleValidity:r.bundleValidity,faceValue:r.faceValue,sellPrice:r.sellPrice,profit:r.profit,currency:r.currency,status:r.status,paymentRef:r.paymentRef,providerRequestId:r.providerRequestId,providerStatus:r.providerStatus,paidAt:r.paidAt,fulfilledAt:r.fulfilledAt,createdAt:r.createdAt};};
async function fulfill(t){
 if(['success','fulfilling','refund_required','refunded'].includes(t.status))return;
 if(!workerEnabled()){await t.update({status:'refund_required',failureReason:'Bingwa fulfilment worker is not enabled. Payment must be reviewed before any retry.'});return;}
 await t.update({status:'paid',provider:'bingwa_sokoni',providerStatus:'awaiting_agent_worker',failureReason:null});
}
router.post('/callback',async(req,res)=>{try{const b=req.body||{},id=b.requestId||b.transactionId,t=id?await T?.findOne({where:{providerRequestId:id}}):null;if(t){const s=String(b.status||'').toLowerCase(),ok=['success','delivered','complete','completed'].includes(s),bad=['failed','rejected','cancelled','canceled'].includes(s);await t.update({status:ok?'success':bad?'refund_required':t.status,providerStatus:b.status||null,fulfilledAt:ok?new Date():t.fulfilledAt,failureReason:bad?(b.description||b.errorMessage||'Provider delivery failed'):t.failureReason,profit:ok?r2(Number(t.sellPrice)-Number(t.costPrice||t.faceValue)):t.profit,metadata:{...(t.metadata||{}),provider_callback:b}});}}catch(e){console.error('[airtime] AT callback',e.message);}return res.status(200).json({ok:true});});
router.post(['/mpesa/callback','/pay-callback'],async(req,res)=>{try{const b=req.body?.Body?.stkCallback||req.body||{},code=b.ResultCode??b.result_code,id=b.CheckoutRequestID,t=id?await T?.findOne({where:{mpesaCheckoutId:id}}):null;if(t){if(code===0||code==='0'){const amt=b.CallbackMetadata?.Item?.find(x=>x.Name==='Amount')?.Value,ref=b.CallbackMetadata?.Item?.find(x=>x.Name==='MpesaReceiptNumber')?.Value;if(['success','refunded'].includes(t.status))return res.status(200).json({ResultCode:0,ResultDesc:'Accepted'});if(amt!=null&&Math.abs(Number(amt)-Number(t.sellPrice))>.5)await t.update({status:'refund_required',failureReason:'M-Pesa amount mismatch'});else{await t.update({status:'paid',paymentRef:ref||id,paidAt:new Date()});await fulfill(t);}}else if(code!=null)await t.update({status:'failed',failureReason:b.ResultDesc||'M-Pesa payment was not completed'});}}catch(e){console.error('[airtime] M-Pesa callback',e.message);}return res.status(200).json({ResultCode:0,ResultDesc:'Accepted'});});
router.post('/provider/callback',async(req,res)=>{try{const b=req.body||{},id=b.requestId||b.transactionId,t=id?await T?.findOne({where:{providerRequestId:id}}):null;if(t){const s=String(b.status||'').toLowerCase(),ok=['success','delivered','complete','completed'].includes(s),bad=['failed','rejected','cancelled','canceled'].includes(s);await t.update({status:ok?'success':bad?'refund_required':t.status,providerStatus:b.status||null,fulfilledAt:ok?new Date():t.fulfilledAt,failureReason:bad?(b.description||b.errorMessage||'Provider delivery failed'):t.failureReason,profit:ok?r2(Number(t.sellPrice)-Number(t.costPrice||t.faceValue)):t.profit,metadata:{...(t.metadata||{}),provider_callback:b}});}}catch(e){console.error('[airtime] provider callback',e.message);}res.status(200).json({ok:true});});

// Device-side Bingwa worker API. The Android worker must use the agent SIM and report the actual USSD confirmation.
function requireBingwaWorker(req,res,next){
 const expected=String(process.env.BINGWA_WORKER_TOKEN||''), supplied=String(req.get('x-bingwa-worker-token')||'');
 if(!expected||!supplied||expected.length!==supplied.length||!crypto.timingSafeEqual(Buffer.from(expected),Buffer.from(supplied)))return res.status(401).json({success:false,message:'Worker authentication failed'});
 if(!workerEnabled())return res.status(503).json({success:false,message:'Bingwa worker is disabled'});
 next();
}
router.post('/worker/claim',requireBingwaWorker,async(req,res,next)=>{try{
 const workerId=String(req.body?.workerId||'').slice(0,80);if(!workerId)return res.status(400).json({success:false,message:'workerId is required'});
 const t=await T.findOne({where:{status:'paid',provider:'bingwa_sokoni'},order:[['createdAt','ASC']]});
 if(!t)return res.status(204).end();
 const [changed]=await T.update({status:'fulfilling',providerStatus:'claimed_by_worker',metadata:{...(t.metadata||{}),bingwaWorkerId:workerId,workerClaimedAt:new Date().toISOString()}},{where:{id:t.id,status:'paid',provider:'bingwa_sokoni'}});
 if(!changed)return res.status(204).end();
 const claimed=await T.findByPk(t.id);return res.json({success:true,data:{transaction:{id:claimed.id,serviceType:claimed.serviceType,recipientPhone:claimed.recipientPhone,bundleName:claimed.bundleName,bundleQuantity:claimed.bundleQuantity,bundleUnit:claimed.bundleUnit,bundleValidity:claimed.bundleValidity,faceValue:claimed.faceValue},workerId}});
}catch(e){next(e);}});
router.post('/worker/result',requireBingwaWorker,async(req,res,next)=>{try{
 const id=String(req.body?.transactionId||''),outcome=String(req.body?.outcome||''),proof=String(req.body?.ussdConfirmation||'').trim().slice(0,1000);
 if(!id||!['delivered','uncertain','failed'].includes(outcome))return res.status(400).json({success:false,message:'Valid transactionId and outcome are required'});
 const t=await T.findByPk(id);if(!t)return res.status(404).json({success:false,message:'Transaction not found'});
 if(t.status!=='fulfilling')return res.status(409).json({success:false,message:'Transaction is not currently claimed'});
 if(outcome==='delivered'&&!proof)return res.status(400).json({success:false,message:'USSD delivery confirmation is required'});
 const delivered=outcome==='delivered';
 await t.update({status:delivered?'success':'refund_required',providerStatus:delivered?'worker_confirmed_delivery':'worker_'+outcome,fulfilledAt:delivered?new Date():null,failureReason:delivered?null:(outcome==='uncertain'?'USSD result is uncertain; manual review required':'Bingwa purchase failed; refund review required'),profit:delivered?r2(Number(t.sellPrice)-Number(t.costPrice||t.faceValue)):t.profit,metadata:{...(t.metadata||{}),bingwaWorkerResult:{outcome,ussdConfirmation:proof,reportedAt:new Date().toISOString()}}});
 return res.json({success:true,data:{transactionId:t.id,status:delivered?'success':'refund_required'}});
}catch(e){next(e);}});
const guestHash=v=>crypto.createHash('sha256').update(String(v||'')).digest('hex');
const guestRateLimit=new Map();
function guestThrottle(req,res,next){const k=String(req.ip||'unknown'),now=Date.now(),a=guestRateLimit.get(k)||[];const live=a.filter(t=>now-t<60000);if(live.length>=8)return res.status(429).json({success:false,message:'Too many purchase attempts. Please wait a minute.'});live.push(now);guestRateLimit.set(k,live);next();}
router.get('/guest/config',(req,res)=>res.json({success:true,data:{airtime:{enabled:workerEnabled(),min:10,max:10000,markupPercent:markup()},data:{enabled:workerEnabled()},voice:{enabled:false,reason:'Voice bundles are not enabled'}}}));
router.post('/guest/purchase',guestThrottle,async(req,res,next)=>{try{
 const st=String(req.body?.serviceType||'airtime').toLowerCase();
 if(!['airtime','data'].includes(st))throw Object.assign(new Error('Only airtime and mobile data are currently available'),{statusCode:400});
 if(!workerEnabled())throw Object.assign(new Error('Bingwa fulfilment is temporarily unavailable. No payment has been requested.'),{statusCode:503,code:'BINGWA_WORKER_OFFLINE'});
 const p=phone(req.body?.phone);if(!valid(p))throw Object.assign(new Error('Enter a valid Kenyan recipient number'),{statusCode:400});
 const payer=req.body?.payerPhone?phone(req.body.payerPhone):p;if(!valid(payer))throw Object.assign(new Error('Enter a valid M-Pesa number'),{statusCode:400});
 const amount=Number(req.body?.amount);
 if(st==='airtime'&&(!Number.isFinite(amount)||amount<10||amount>10000))throw Object.assign(new Error('Airtime amount must be between KES 10 and KES 10,000'),{statusCode:400});
 if(st==='data'&&(!Number.isFinite(amount)||amount<=0||!Number.isFinite(Number(req.body.quantity))||!['MB','GB'].includes(String(req.body.unit||'').toUpperCase())||!['Day','Week','BiWeek','Month','Quarterly'].includes(String(req.body.validity||''))))throw Object.assign(new Error('Invalid mobile-data bundle details'),{statusCode:400});
 const idem=String(req.body?.idempotencyKey||crypto.randomUUID()).slice(0,120),old=await T.findOne({where:{idempotencyKey:idem,userId:null}});
 if(old)throw Object.assign(new Error('This order was already submitted. Check its status using the original tracking link.'),{statusCode:409});
 const guestToken=crypto.randomBytes(32).toString('hex'),sell=r2(amount*(1+markup()/100));
 const t=await T.create({userId:null,serviceType:st,network:'kenya',recipientPhone:p,bundleName:req.body.bundleName||null,bundleQuantity:st==='data'?Number(req.body.quantity):null,bundleUnit:st==='data'?String(req.body.unit).toUpperCase():null,bundleValidity:st==='data'?String(req.body.validity):null,faceValue:r2(amount),costPrice:r2(amount),sellPrice:sell,profit:r2(sell-amount),idempotencyKey:idem,metadata:{source:'guest-checkout',payerPhone:payer,guestTokenHash:guestHash(guestToken)}});
 let out;try{out=await stk.initiate({req,module:'airtime',txType:st,reference:t.id,description:stk.text.airtime(p,st),stkReference:'AIR'+p.replace(/\D/g,'').slice(-6),stkDesc:st==='data'?'Mobile Data':'Airtime',payer:{userId:null,phone:payer},guestAirtime:true,amount:sell,beneficiaries:[{type:'platform'}],payload:{recipientPhone:p,serviceType:st}});}catch(e){await t.update({status:'failed',failureReason:String(e.message||'M-Pesa STK push failed').slice(0,250)}).catch(()=>{});throw e;}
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
router.get('/config',(req,res)=>res.json({success:true,data:{airtime:{enabled:workerEnabled(),min:10,max:10000,markupPercent:markup()},data:{enabled:workerEnabled()},voice:{enabled:false,reason:'Voice bundles are not enabled'}}}));
router.post('/purchase',async(req,res,next)=>{try{if(!workerEnabled())throw Object.assign(new Error('Bingwa fulfilment is temporarily unavailable. No payment has been requested.'),{statusCode:503,code:'BINGWA_WORKER_OFFLINE'});const st=String(req.body?.serviceType||'airtime').toLowerCase();if(!['airtime','data'].includes(st))throw Object.assign(new Error('Only airtime and mobile data are currently purchasable'),{statusCode:400});const p=phone(req.body?.phone);if(!valid(p))throw Object.assign(new Error('Enter a valid Kenyan mobile number'),{statusCode:400});const payer=req.body?.payerPhone?phone(req.body.payerPhone):p;if(!valid(payer))throw Object.assign(new Error('Enter a valid M-Pesa number to pay from'),{statusCode:400});const idem=String(req.body?.idempotencyKey||crypto.randomUUID()).slice(0,120),old=await T.findOne({where:{idempotencyKey:idem,userId:req.user.id}});if(old){if(['failed','refund_required','refunded','reversed'].includes(old.status))return res.status(old.status==='failed'?502:409).json({success:false,message:old.failureReason||'Payment failed',data:{transaction:pub(old),idempotent:true}});return res.json({success:true,data:{transaction:pub(old),idempotent:true}});}const amount=Number(req.body?.amount);if(st==='airtime'&&(!Number.isFinite(amount)||amount<10||amount>10000))throw Object.assign(new Error('Airtime amount must be between KES 10 and KES 10,000'),{statusCode:400});if(st==='data'&&(!Number.isFinite(amount)||amount<=0||!Number.isFinite(Number(req.body.quantity))||!['MB','GB'].includes(String(req.body.unit||'').toUpperCase())||!['Day','Week','BiWeek','Month','Quarterly'].includes(String(req.body.validity||''))))throw Object.assign(new Error('Invalid mobile-data bundle details'),{statusCode:400});const sell=r2(amount*(1+markup()/100));const t=await T.create({userId:req.user.id,serviceType:st,network:'kenya',recipientPhone:p,bundleName:req.body.bundleName||null,bundleQuantity:st==='data'?Number(req.body.quantity):null,bundleUnit:st==='data'?String(req.body.unit).toUpperCase():null,bundleValidity:st==='data'?String(req.body.validity):null,faceValue:r2(amount),costPrice:r2(amount),sellPrice:sell,profit:r2(sell-amount),idempotencyKey:idem,metadata:{source:'marketplace-digital-services',payerPhone:payer}});let out;try{out=await stk.initiate({req,module:'airtime',txType:st,reference:t.id,description:stk.text.airtime(p,st),stkReference:'AIR'+p.replace(/\D/g,'').slice(-6),stkDesc:st==='data'?'Mobile Data':'Airtime',payer:{userId:req.user.id,phone:payer},amount:sell,beneficiaries:[{type:'platform'}],payload:{recipientPhone:p,serviceType:st}});}catch(e){await t.update({status:'failed',failureReason:String(e.message||'M-Pesa STK push failed').slice(0,250)}).catch(()=>{});throw e;}await t.update({mpesaCheckoutId:out.checkoutRequestId,metadata:{...(t.metadata||{}),stkTransactionId:out.transaction.id,payment_description:out.transaction.description}});res.status(201).json({success:true,data:{transaction:pub(t),checkoutRequestId:out.checkoutRequestId,description:out.transaction.description,summary:out.transaction.summary,customerMessage:out.customerMessage}});}catch(e){next(e);}});
router.get('/history',async(req,res,next)=>{try{const rows=await T.findAll({where:{userId:req.user.id},order:[['createdAt','DESC']],limit:50});res.json({success:true,data:{transactions:rows.map(pub)}});}catch(e){next(e);}});
router.get('/transactions/:id',async(req,res,next)=>{try{const t=await T.findOne({where:{id:req.params.id,userId:req.user.id}});if(!t)return res.status(404).json({success:false,message:'Transaction not found'});res.json({success:true,data:{transaction:pub(t),failureReason:t.failureReason||null}});}catch(e){next(e);}});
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