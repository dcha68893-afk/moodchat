'use strict';
/* Isolated Chama governance API. Existing /money, wallet, STK and group-buy routes are not overridden. */
const express=require('express'),jwt=require('jsonwebtoken');
const {requireAdult}=require('../middleware/requireAdult');
const router=express.Router(),db=()=>require('../models');
const uid=r=>Number(r.user?.id||r.user?.userId||r.user?.sub||r.userId);
const err=(status,message,code)=>Object.assign(new Error(message),{status,code});
const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(e=>{console.error('[chama-management]',e.message);if(!res.headersSent)res.status(e.status||500).json({success:false,message:e.message||'Chama error',errorCode:e.code||'CHAMA_ERROR'});});
const clean=(v,n=240)=>String(v||'').trim().replace(/\s+/g,' ').slice(0,n);
const amount=v=>{const n=Number(v);if(!Number.isFinite(n)||n<=0||n>100000000)throw err(400,'Enter a valid positive amount.');return Math.round(n*100)/100;};
const q=async(sql,replacements={},transaction)=>{const d=db();return d.sequelize.query(sql,{replacements,type:d.Sequelize.QueryTypes.SELECT,transaction});};
const w=async(sql,replacements={},transaction)=>db().sequelize.query(sql,{replacements,transaction});
const step=(req,id)=>{const secret=process.env.JWT_ACCESS_SECRET||process.env.JWT_SECRET||'';try{const p=jwt.verify(String(req.get('X-Money-Step-Up')||''),secret);return !!secret&&p.type==='money_step_up'&&Number(p.userId)===Number(id);}catch(_){return false;}};
const verify=(req,id)=>{if(!step(req,id))throw err(401,'Fresh account verification is required for this financial action.','MONEY_STEP_UP_REQUIRED');};
async function circle(id,user,t){const d=db(),c=await d.MoneyCircle.findByPk(id,{transaction:t});if(!c||c.status==='cancelled')throw err(404,'Chama not found.');const m=await d.MoneyCircleMember.findOne({where:{circleId:id,userId:user,status:'active'},transaction:t});if(!m)throw err(403,'You are not an active member of this Chama.');const r=await q("SELECT role FROM chama_member_roles WHERE circle_id=:id AND user_id=:user LIMIT 1",{id,user},t);return {c,role:Number(c.ownerId)===Number(user)?'owner':(r[0]?.role||'member')};}
const allow=(c,roles)=>{if(!roles.includes(c.role))throw err(403,'Your Chama role cannot perform this action.','CHAMA_PERMISSION_DENIED');};
const audit=(id,actor,action,type,entity,details={},t)=>w("INSERT INTO chama_audit_events(circle_id,actor_id,action,entity_type,entity_id,details,created_at) VALUES(:id,:actor,:action,:type,:entity,CAST(:details AS JSONB),NOW())",{id,actor,action,type,entity:String(entity||''),details:JSON.stringify(details)},t);
// The person who made a request/loan cannot vote on it, so the majority can never exceed the other members.
const threshold=n=>Math.max(1,Math.min(Math.floor(Number(n)/2)+1,Number(n)-1));
const OFFICERS=['owner','chairperson','treasurer','secretary'];
// Other members' loans are officer-only, except while the loan is open for the members' vote.
const canSeeLoan=(role,me,l)=>OFFICERS.includes(role)||Number(l.borrowerId)===Number(me)||l.status==='voting';
async function tally(type,id,t){const r=await q("SELECT vote,COUNT(*)::int AS count FROM chama_governance_votes WHERE request_type=:type AND request_id=:id GROUP BY vote",{type,id},t);return {approve:Number(r.find(x=>x.vote==='approve')?.count||0),reject:Number(r.find(x=>x.vote==='reject')?.count||0)};}
// Google Play build (its WebView user agent carries "NecpraPlay"): no loan features at all. Elsewhere loans are
// records only; NECPRA never lends or transfers loan money.
const isPlay=req=>/NecpraPlay/.test(req.get('user-agent')||'');
router.use((req,res,next)=>isPlay(req)&&/^\/circles\/[^/]+\/loans(\/|$)/i.test(req.path)?res.status(403).json({success:false,message:'Chama loans are not available in this version of the app.',errorCode:'LOANS_UNAVAILABLE'}):next());
router.use((req,res,next)=>['GET','HEAD','OPTIONS'].includes(req.method)?next():requireAdult(req,res,next));

const ready=()=>{if(!extendedSchemaPromise)extendedSchemaPromise=ensureExtendedSchema().catch(e=>{extendedSchemaPromise=null;throw e;});return extendedSchemaPromise;};
// Loan interest is agreed by the members before the loan itself can be voted on.
let loanSchemaPromise=null;
router.use(wrap(async(req,res,next)=>{if(!loanSchemaPromise)loanSchemaPromise=(async()=>{await w("ALTER TABLE chama_loans ADD COLUMN IF NOT EXISTS rate_agreed BOOLEAN NOT NULL DEFAULT FALSE");await w("CREATE TABLE IF NOT EXISTS chama_loan_rate_picks(loan_id TEXT NOT NULL,user_id INTEGER NOT NULL,rate NUMERIC(5,2) NOT NULL,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),PRIMARY KEY(loan_id,user_id))");})().catch(e=>{loanSchemaPromise=null;throw e;});await loanSchemaPromise;next()}));
// Amount that should have been repaid by today (equal monthly instalments from the payout date) but has not been.
function overdueOf(l){if(l.status!=='active'||!l.disbursedAt)return 0;const total=Number(l.totalDue||l.principal),term=Math.max(1,Number(l.termMonths||1)),each=Math.round(total/term*100)/100,base=new Date(l.disbursedAt),now=Date.now();let n=0;for(let i=1;i<=term;i++){const d=new Date(base);d.setMonth(d.getMonth()+i);if(d.getTime()<now)n++;}const expected=n>=term?total:each*n;return Math.max(0,Math.round((expected-(total-Number(l.balanceDue||0)))*100)/100);}

// What each member has paid: in-app paid contributions plus receipts an officer verified by hand.
const paidSql="SELECT contributor_id::text AS uid,amount,\"createdAt\" AS created_at FROM money_contributions WHERE circle_id=:id AND status='paid' UNION ALL SELECT metadata->>'memberId',amount,created_at FROM chama_ledger_entries WHERE circle_id=:id AND status='posted' AND entry_type='contribution' AND metadata->>'manualVerification'='true'";
// Arrears against the newest active policy or schedule: due dates passed (after grace) x amount, less payments since it was set.
async function standing(id){
 await ready();
 const [plan]=await q("SELECT amount,due_at,details,created_at FROM chama_extended_records WHERE circle_id=:id AND kind IN ('contribution-policy','contribution-schedule') AND status='active' ORDER BY created_at DESC LIMIT 1",{id});
 const pays=await q(paidSql,{id}),dues=[];const joined=new Map((await q('SELECT user_id,"createdAt" AS at FROM money_circle_members WHERE circle_id=:id AND status=\'active\'',{id})).map(x=>[Number(x.user_id),new Date(x.at).setHours(0,0,0,0)]));
 if(plan&&plan.due_at){const grace=Number(plan.details?.graceDays||0)*864e5,f=plan.details?.frequency,first=new Date(plan.due_at);for(let i=0;i<600;i++){const d=new Date(first);if(f==='weekly'||f==='fortnightly')d.setDate(d.getDate()+i*(f==='weekly'?7:14));else d.setMonth(d.getMonth()+i*(f==='quarterly'?3:1));if(d.getTime()+grace>=Date.now())break;dues.push(d.getTime());}}
 return user=>{const periods=dues.filter(t=>t>=(joined.get(Number(user))||0)).length,required=plan?Math.round(Number(plan.amount||0)*periods*100)/100:0,mine=pays.filter(p=>Number(p.uid)===Number(user)),sum=a=>Math.round(a.reduce((n,p)=>n+Number(p.amount),0)*100)/100,since=plan?sum(mine.filter(p=>new Date(p.created_at)>=new Date(plan.created_at))):0;return {contributed:sum(mine),required,periods,arrears:Math.max(0,Math.round((required-since)*100)/100)};};
}

// Tell members (in the app, by push and by email) about governance steps that need or affect them. Never blocks the request.
const notifyMembers=(circleRow,userIds,title,body,kind)=>{(async()=>{const W=require('../services/moneyReminderWorker');let ids=userIds;if(!ids){ids=(await q("SELECT user_id FROM money_circle_members WHERE circle_id=:id AND status='active'",{id:circleRow.id})).map(x=>x.user_id);}for(const u of [...new Set(ids.map(Number).filter(Boolean))])await W.notify(u,circleRow,title+': '+circleRow.name,body,kind);})().catch(e=>console.warn('[chama-management] notify failed',e.message));};
const others=async(circleId,except)=>(await q("SELECT user_id FROM money_circle_members WHERE circle_id=:id AND status='active' AND user_id<>:except",{id:circleId,except})).map(x=>x.user_id);
const kes=v=>'KSh '+Number(v||0).toLocaleString('en-KE');
const userModel=()=>{const m=db();return m.User||m.Users||(m.sequelize&&m.sequelize.models&&(m.sequelize.models.Users||m.sequelize.models.User))||null;};
async function names(ids){const out={name:k=>'Member #'+k,avatar:()=>null};try{const U=userModel(),list=[...new Set(ids.map(Number).filter(Boolean))];if(!U||!list.length)return out;const us=await U.findAll({where:{id:list},attributes:['id','username','firstName','lastName','avatar']});const nm=new Map(us.map(u=>[Number(u.id),[u.firstName,u.lastName].filter(Boolean).join(' ')||u.username||('Member #'+u.id)])),av=new Map(us.map(u=>[Number(u.id),u.avatar||null]));return{name:k=>nm.get(Number(k))||('Member #'+k),avatar:k=>av.get(Number(k))||null};}catch(e){console.error('[chama-management] names:',e.message);return out;}}
router.get('/circles/:id/dashboard',wrap(async(req,res)=>{
 const id=req.params.id,c=await circle(id,uid(req));
 const [members,totals,funds,goals,loans,requests,meetings]=await Promise.all([
 q("SELECT m.user_id AS \"userId\",COALESCE(r.role::text,m.role::text) AS role,m.status FROM money_circle_members m LEFT JOIN chama_member_roles r ON r.circle_id=m.circle_id AND r.user_id=m.user_id WHERE m.circle_id=:id AND m.status='active' ORDER BY m.\"createdAt\"",{id}),
 q("SELECT (COALESCE((SELECT SUM(amount) FROM money_contributions WHERE circle_id=:id AND status='paid'),0)+COALESCE(SUM(CASE WHEN direction='in' THEN amount ELSE -amount END),0))::numeric(15,2) AS balance,COALESCE(SUM(CASE WHEN direction='out' THEN amount ELSE 0 END),0)::numeric(15,2) AS expenses FROM chama_ledger_entries WHERE circle_id=:id AND status='posted'",{id}),
 q("SELECT f.id,f.name,f.fund_type AS type,f.target_amount AS \"targetAmount\",COALESCE(SUM(CASE WHEN l.direction='in' THEN l.amount ELSE -l.amount END),0)::numeric(15,2) AS balance FROM chama_funds f LEFT JOIN chama_ledger_entries l ON l.fund_id=f.id AND l.status='posted' WHERE f.circle_id=:id AND f.status='active' GROUP BY f.id ORDER BY f.created_at",{id}),
 q("SELECT g.id,g.title,g.target_amount AS \"targetAmount\",g.deadline,g.status,COALESCE(SUM(a.amount),0)::numeric(15,2) AS allocated FROM chama_savings_goals g LEFT JOIN chama_goal_allocations a ON a.goal_id=g.id WHERE g.circle_id=:id GROUP BY g.id ORDER BY g.created_at DESC",{id}),
 q("SELECT id,borrower_id AS \"borrowerId\",principal,interest_rate AS \"interestRate\",term_months AS \"termMonths\",balance_due AS \"balanceDue\",total_due AS \"totalDue\",disbursed_at AS \"disbursedAt\",rate_agreed AS \"rateAgreed\",purpose,status FROM chama_loans WHERE circle_id=:id ORDER BY created_at DESC LIMIT 50",{id}),
 q("SELECT r.id,r.request_type AS type,r.amount,r.description,r.status,r.requested_by AS \"requestedBy\",r.created_at AS \"createdAt\",COALESCE(v.approve,0)::int AS approvals,COALESCE(v.reject,0)::int AS rejections FROM chama_governance_requests r LEFT JOIN (SELECT request_id,SUM(CASE WHEN vote='approve' THEN 1 ELSE 0 END) approve,SUM(CASE WHEN vote='reject' THEN 1 ELSE 0 END) reject FROM chama_governance_votes WHERE request_type='request' GROUP BY request_id) v ON v.request_id=r.id WHERE r.circle_id=:id ORDER BY r.created_at DESC LIMIT 50",{id}),
 q("SELECT id,title,notes,starts_at AS \"startsAt\",status FROM chama_meetings WHERE circle_id=:id ORDER BY starts_at DESC LIMIT 20",{id})
 ]);
 const me=uid(req),nm=await names([...members.map(x=>x.userId),...requests.map(x=>x.requestedBy),...loans.map(x=>x.borrowerId)]);
 const picks=await q("SELECT p.loan_id AS \"loanId\",p.user_id AS \"userId\",p.rate FROM chama_loan_rate_picks p JOIN chama_loans l ON l.id::text=p.loan_id JOIN money_circle_members m ON m.circle_id=l.circle_id AND m.user_id=p.user_id AND m.status='active' WHERE l.circle_id=:id AND l.status='voting'",{id});
 const rates=l=>{const out=new Map();for(const p of picks.filter(p=>String(p.loanId)===String(l.id))){const r=Number(p.rate),x=out.get(r)||{rate:r,supporters:0,mine:false};x.supporters++;if(Number(p.userId)===me)x.mine=true;out.set(r,x);}return [...out.values()].sort((a,b)=>b.supporters-a.supporters||a.rate-b.rate);};
 const stand=await standing(id),officer=OFFICERS.includes(c.role),shownLoans=isPlay(req)?[]:loans;
 const due=shownLoans.map(l=>({l,o:overdueOf(l)}));
 const my={...stand(me),loanOutstanding:due.filter(x=>Number(x.l.borrowerId)===me&&x.l.status==='active').reduce((n,x)=>n+Number(x.l.balanceDue||0),0),loanOverdue:due.filter(x=>Number(x.l.borrowerId)===me).reduce((n,x)=>n+x.o,0)};
 const [fine]=await q("SELECT COALESCE(SUM(amount),0)::numeric(15,2) AS total FROM chama_extended_records WHERE circle_id=:id AND kind='fine' AND status='unpaid' AND details->>'memberId'=:me",{id,me:String(me)});my.unpaidFines=Number(fine.total);
 let leadership=null;
 if(officer){const [k]=await q("SELECT COUNT(*) FILTER(WHERE kind='payment-reconciliation' AND status='pending_verification')::int AS receipts,COUNT(*) FILTER(WHERE kind='dispute' AND status='open')::int AS disputes,COUNT(*) FILTER(WHERE kind='member-exit' AND status='submitted')::int AS exits FROM chama_extended_records WHERE circle_id=:id",{id});leadership={...k,membersInArrears:members.filter(m=>stand(m.userId).arrears>0).length,overdueLoans:due.filter(x=>x.o>0).length,overdueAmount:due.reduce((n,x)=>n+x.o,0)};}
 res.json({success:true,my,leadership,me,circle:{id:c.c.id,name:c.c.name,targetAmount:Number(c.c.targetAmount||0)},role:c.role,summary:{members:members.length,balance:Number(totals[0]?.balance||0),expenses:Number(totals[0]?.expenses||0)},
  members:members.map(x=>({...x,name:nm.name(x.userId),avatar:nm.avatar(x.userId),isYou:Number(x.userId)===me})),funds,goals,
  loans:(isPlay(req)?[]:loans.filter(x=>canSeeLoan(c.role,me,x))).map(x=>({...x,overdue:overdueOf(x),rates:rates(x),ratesNeeded:threshold(members.length),borrowerName:nm.name(x.borrowerId),isYou:Number(x.borrowerId)===me})),
  requests:requests.map(x=>({...x,requestedByName:nm.name(x.requestedBy),isYou:Number(x.requestedBy)===me})),meetings});
}));

router.put('/circles/:id/members/:userId/role',wrap(async(req,res)=>{
 const d=db(),actor=uid(req),id=req.params.id,target=Number(req.params.userId),c=await circle(id,actor),role=clean(req.body?.role,24);
 if(c.role!=='owner')throw err(403,'Only the owner can assign leadership roles.');
 if(!['chairperson','treasurer','secretary','member'].includes(role)||target===Number(c.c.ownerId))throw err(400,'Choose chairperson, treasurer, secretary or member.');
 if(!await d.MoneyCircleMember.findOne({where:{circleId:id,userId:target,status:'active'}}))throw err(404,'Active member not found.');
 await w("INSERT INTO chama_member_roles(circle_id,user_id,role,assigned_by,updated_at) VALUES(:id,:target,:role,:actor,NOW()) ON CONFLICT(circle_id,user_id) DO UPDATE SET role=EXCLUDED.role,assigned_by=EXCLUDED.assigned_by,updated_at=NOW()",{id,target,role,actor});
 await audit(id,actor,'member.role.updated','member',target,{role});res.json({success:true,userId:target,role});
}));

router.post('/circles/:id/funds',wrap(async(req,res)=>{
 const actor=uid(req),id=req.params.id,c=await circle(id,actor);allow(c,['owner','chairperson','treasurer']);
 const name=clean(req.body?.name,80),type=clean(req.body?.type||'general',24),target=Number(req.body?.targetAmount||0);
 if(!name||!['general','welfare','emergency','investment','project','other'].includes(type)||!Number.isFinite(target)||target<0)throw err(400,'Enter a fund name, category and valid target.');
 const r=await q("INSERT INTO chama_funds(circle_id,name,fund_type,target_amount,created_by,status,created_at,updated_at) VALUES(:id,:name,:type,:target,:actor,'active',NOW(),NOW()) RETURNING id,name,fund_type AS type,target_amount AS \"targetAmount\"",{id,name,type,target,actor});
 await audit(id,actor,'fund.created','fund',r[0].id,{name,type});res.status(201).json({success:true,fund:r[0]});
}));

router.post('/circles/:id/requests',wrap(async(req,res)=>{
 const actor=uid(req),id=req.params.id,cm=await circle(id,actor);
 const type=clean(req.body?.type,20),sum=type==='decision'?0:amount(req.body?.amount),description=clean(req.body?.description);
 if(!['expense','decision'].includes(type)||!description)throw err(400,'Select a decision or expense and describe its purpose.');
 const r=await q("INSERT INTO chama_governance_requests(circle_id,request_type,amount,description,requested_by,status,created_at,updated_at) VALUES(:id,:type,:sum,:description,:actor,'voting',NOW(),NOW()) RETURNING id,request_type AS type,amount,description,status,created_at AS \"createdAt\"",{id,type,sum,description,actor});
 await audit(id,actor,'request.created','request',r[0].id,{type,amount:sum});notifyMembers(cm.c,await others(id,actor),type==='expense'?'Expense to vote on':'Decision to vote on',description+(sum?' ('+kes(sum)+')':'')+'. Open the Chama to vote.','vote');res.status(201).json({success:true,request:r[0]});
}));

router.post('/circles/:id/requests/:rid/vote',wrap(async(req,res)=>{
 const d=db(),actor=uid(req),id=req.params.id,cm=await circle(id,actor);const vote=clean(req.body?.vote,10);
 if(!['approve','reject'].includes(vote))throw err(400,'Vote approve or reject.');
 const out=await d.sequelize.transaction(async t=>{
  const rows=await q("SELECT * FROM chama_governance_requests WHERE id=:rid AND circle_id=:id FOR UPDATE",{rid:req.params.rid,id},t),r=rows[0];
  if(!r)throw err(404,'Request not found.');if(Number(r.requested_by)===actor)throw err(403,'You cannot vote on your own request.');if(r.status!=='voting')throw err(409,'Voting has closed.');
  await w("INSERT INTO chama_governance_votes(circle_id,request_type,request_id,user_id,vote,created_at) VALUES(:id,'request',:rid,:actor,:vote,NOW()) ON CONFLICT(circle_id,request_type,request_id,user_id) DO UPDATE SET vote=EXCLUDED.vote,created_at=NOW()",{id,rid:r.id,actor,vote},t);
  const v=await tally('request',r.id,t),n=await d.MoneyCircleMember.count({where:{circleId:id,status:'active'},transaction:t}),limit=threshold(n),status=v.approve>=limit?'approved':v.reject>=limit?'rejected':'voting';
  if(status!=='voting')await w("UPDATE chama_governance_requests SET status=:status,decided_at=NOW(),updated_at=NOW() WHERE id=:rid",{status,rid:r.id},t);
  await audit(id,actor,'request.vote','request',r.id,{vote,tally:v,status},t);if(status!=='voting')t.afterCommit?.(()=>notifyMembers(cm.c,[r.requested_by],'Request '+status,'Your request for '+kes(r.amount)+' ('+r.description+') was '+status+' by the members.','vote'));return {status,tally:v,threshold:limit};
 });res.json({success:true,...out});
}));

router.post('/circles/:id/requests/:rid/settle',wrap(async(req,res)=>{
 const d=db(),actor=uid(req),id=req.params.id,c=await circle(id,actor);allow(c,['owner','treasurer']);verify(req,actor);
 const reference=clean(req.body?.reference,100);if(!reference)throw err(400,'Enter the external payment/receipt reference.');
 await d.sequelize.transaction(async t=>{
  const rows=await q("SELECT * FROM chama_governance_requests WHERE id=:rid AND circle_id=:id FOR UPDATE",{rid:req.params.rid,id},t),r=rows[0];if(!r||r.status!=='approved'||r.request_type!=='expense')throw err(409,'Only an approved expense can be settled.');
  if(req.body?.fundId){const f=await q("SELECT id FROM chama_funds WHERE id=:fund AND circle_id=:id",{fund:req.body.fundId,id},t);if(!f.length)throw err(404,'Fund not found in this Chama.');}
  await w("INSERT INTO chama_ledger_entries(circle_id,entry_type,direction,amount,description,reference,fund_id,created_by,status,metadata,created_at) VALUES(:id,:type,'out',:sum,:description,:reference,:fund,:actor,'posted',CAST(:meta AS JSONB),NOW())",{id,type:r.request_type,sum:r.amount,description:r.description,reference,fund:req.body?.fundId||null,actor,meta:JSON.stringify({requestId:r.id,manualSettlement:true,notProviderVerified:true})},t);
  await w("UPDATE chama_governance_requests SET status='settled',settled_by=:actor,settlement_reference=:reference,settled_at=NOW(),updated_at=NOW() WHERE id=:rid",{actor,reference,rid:r.id},t);
  await audit(id,actor,'request.settlement.recorded','request',r.id,{reference,manual:true},t);
 });res.json({success:true,message:'Settlement recorded. This does not initiate or verify a bank/M-PESA transfer.'});
}));

router.post('/circles/:id/loans',wrap(async(req,res)=>{
 const actor=uid(req),id=req.params.id,cm=await circle(id,actor);
 const principal=amount(req.body?.principal),rate=0,months=Number(req.body?.termMonths),purpose=clean(req.body?.purpose);
 if(!purpose||!Number.isInteger(months)||months<3||months>60)throw err(400,'Provide a purpose and a term of 3–60 months.');
 const r=await q("INSERT INTO chama_loans(circle_id,borrower_id,principal,interest_rate,term_months,purpose,status,applied_at,created_at,updated_at) VALUES(:id,:actor,:principal,:rate,:months,:purpose,'voting',NOW(),NOW(),NOW()) RETURNING id,principal,interest_rate AS \"interestRate\",term_months AS \"termMonths\",purpose,status",{id,actor,principal,rate,months,purpose});
 await audit(id,actor,'loan.applied','loan',r[0].id,{principal,rate,months});notifyMembers(cm.c,await others(id,actor),'Loan request to vote on','A member asked for a loan of '+kes(principal)+' over '+months+' months. Open the Chama to agree a rate and vote.','vote');res.status(201).json({success:true,loan:r[0]});
}));

router.post('/circles/:id/loans/:lid/rate',wrap(async(req,res)=>{
 const d=db(),actor=uid(req),id=req.params.id;await circle(id,actor);
 const raw=req.body?.rate,rate=Math.round(Number(raw)*100)/100;
 if(raw===undefined||raw===null||String(raw).trim()===''||!Number.isFinite(rate)||rate<0||rate>100)throw err(400,'Enter an interest rate from 0 to 100% for the whole term.');
 const out=await d.sequelize.transaction(async t=>{
  const rows=await q("SELECT * FROM chama_loans WHERE id=:lid AND circle_id=:id FOR UPDATE",{lid:req.params.lid,id},t),l=rows[0];
  if(!l)throw err(404,'Loan not found.');if(Number(l.borrower_id)===actor)throw err(403,'The borrower cannot propose or vote on the interest rate.');if(l.status!=='voting'||l.rate_agreed)throw err(409,'The interest rate for this loan is already settled.');
  const lid=String(l.id);
  await w("INSERT INTO chama_loan_rate_picks(loan_id,user_id,rate,updated_at) VALUES(:lid,:actor,:rate,NOW()) ON CONFLICT(loan_id,user_id) DO UPDATE SET rate=EXCLUDED.rate,updated_at=NOW()",{lid,actor,rate},t);
  const c=await q("SELECT COUNT(*)::int AS count FROM chama_loan_rate_picks p JOIN money_circle_members m ON m.circle_id=:id AND m.user_id=p.user_id AND m.status='active' WHERE p.loan_id=:lid AND p.rate=:rate",{id,lid,rate},t);
  const n=await d.MoneyCircleMember.count({where:{circleId:id,status:'active'},transaction:t}),limit=threshold(n),agreed=c[0].count>=limit;
  if(agreed){await w("UPDATE chama_loans SET interest_rate=:rate,rate_agreed=TRUE,updated_at=NOW() WHERE id=:lid",{rate,lid:l.id},t);await w("DELETE FROM chama_governance_votes WHERE circle_id=:id AND request_type='loan' AND request_id=:lid",{id,lid:l.id},t);}
  await audit(id,actor,'loan.rate.vote','loan',l.id,{rate,supporters:c[0].count,agreed},t);return {agreed,rate,supporters:c[0].count,threshold:limit};
 });res.json({success:true,...out});
}));

router.post('/circles/:id/loans/:lid/vote',wrap(async(req,res)=>{
 const d=db(),actor=uid(req),id=req.params.id,cm=await circle(id,actor);const vote=clean(req.body?.vote,10);if(!['approve','reject'].includes(vote))throw err(400,'Vote approve or reject.');
 const out=await d.sequelize.transaction(async t=>{
  const rows=await q("SELECT * FROM chama_loans WHERE id=:lid AND circle_id=:id FOR UPDATE",{lid:req.params.lid,id},t),l=rows[0];
  if(!l)throw err(404,'Loan not found.');if(Number(l.borrower_id)===actor)throw err(403,'You cannot vote on your own loan.');if(l.status!=='voting')throw err(409,'Loan voting has closed.');if(!l.rate_agreed)throw err(409,'Members must agree the interest rate before voting on the loan.');
  await w("INSERT INTO chama_governance_votes(circle_id,request_type,request_id,user_id,vote,created_at) VALUES(:id,'loan',:lid,:actor,:vote,NOW()) ON CONFLICT(circle_id,request_type,request_id,user_id) DO UPDATE SET vote=EXCLUDED.vote,created_at=NOW()",{id,lid:l.id,actor,vote},t);
  const v=await tally('loan',l.id,t),n=await d.MoneyCircleMember.count({where:{circleId:id,status:'active'},transaction:t}),limit=threshold(n),status=v.approve>=limit?'approved':v.reject>=limit?'rejected':'voting';
  if(status!=='voting')await w("UPDATE chama_loans SET status=:status,decided_at=NOW(),updated_at=NOW() WHERE id=:lid",{status,lid:l.id},t);
  await audit(id,actor,'loan.vote','loan',l.id,{vote,tally:v,status},t);if(status!=='voting')t.afterCommit?.(()=>notifyMembers(cm.c,[l.borrower_id],'Loan '+status,'Your loan of '+kes(l.principal)+' was '+status+' by the members.','loan'));return {status,tally:v,threshold:limit};
 });res.json({success:true,...out});
}));

router.post('/circles/:id/loans/:lid/disburse',wrap(async(req,res)=>{
 const d=db(),actor=uid(req),id=req.params.id,c=await circle(id,actor);allow(c,['owner','treasurer']);verify(req,actor);
 const reference=clean(req.body?.reference,100);if(!reference)throw err(400,'Enter an external payout reference.');
 await d.sequelize.transaction(async t=>{
  const rows=await q("SELECT * FROM chama_loans WHERE id=:lid AND circle_id=:id FOR UPDATE",{lid:req.params.lid,id},t),l=rows[0];if(!l||l.status!=='approved')throw err(409,'Only an approved loan can be disbursed.');if(c.role!=='owner'&&Number(l.borrower_id)===actor)throw err(403,'Another officer must record your own loan payout.');
  const total=Number(l.principal)*(1+Number(l.interest_rate)/100);
  await w("UPDATE chama_loans SET status='active',disbursed_by=:actor,disbursement_reference=:reference,disbursed_at=NOW(),total_due=:total,balance_due=:total,updated_at=NOW() WHERE id=:lid",{actor,reference,total,lid:l.id},t);
  await w("INSERT INTO chama_ledger_entries(circle_id,entry_type,direction,amount,description,reference,created_by,status,metadata,created_at) VALUES(:id,'loan_disbursement','out',:sum,:description,:reference,:actor,'posted',CAST(:meta AS JSONB),NOW())",{id,sum:l.principal,description:'Loan to member '+l.borrower_id,reference,actor,meta:JSON.stringify({loanId:l.id,manualSettlement:true})},t);
  await audit(id,actor,'loan.disbursement.recorded','loan',l.id,{reference,totalDue:total,manual:true},t);
  t.afterCommit?.(()=>notifyMembers(c.c,[l.borrower_id],'Loan payout recorded','A payout of '+kes(l.principal)+' (ref '+reference+') was recorded. Total to repay: '+kes(total)+'.','loan'));
 });res.json({success:true,message:'Loan disbursement recorded; NECPRA has not transferred the funds.'});
}));

router.post('/circles/:id/loans/:lid/repayments',wrap(async(req,res)=>{
 const d=db(),actor=uid(req),id=req.params.id,c=await circle(id,actor);allow(c,['owner','treasurer']);verify(req,actor);
 const sum=amount(req.body?.amount),reference=clean(req.body?.reference,100);if(!reference)throw err(400,'Enter a receipt/reference.');
 await d.sequelize.transaction(async t=>{
  const rows=await q("SELECT * FROM chama_loans WHERE id=:lid AND circle_id=:id FOR UPDATE",{lid:req.params.lid,id},t),l=rows[0];if(!l||l.status!=='active')throw err(404,'Active loan not found.');if(c.role!=='owner'&&Number(l.borrower_id)===actor)throw err(403,'Another officer must record your own repayment.');
  if(sum>Number(l.balance_due))throw err(400,'Repayment exceeds the outstanding balance.');
  const balance=Math.round((Number(l.balance_due)-sum)*100)/100;
  await w("INSERT INTO chama_loan_repayments(loan_id,amount,reference,recorded_by,created_at) VALUES(:lid,:sum,:reference,:actor,NOW())",{lid:l.id,sum,reference,actor},t);
  await w("UPDATE chama_loans SET balance_due=:balance,status=:status,updated_at=NOW() WHERE id=:lid",{balance,status:balance<=0?'repaid':'active',lid:l.id},t);
  await w("INSERT INTO chama_ledger_entries(circle_id,entry_type,direction,amount,description,reference,created_by,status,metadata,created_at) VALUES(:id,'loan_repayment','in',:sum,'Loan repayment',:reference,:actor,'posted',CAST(:meta AS JSONB),NOW())",{id,sum,reference,actor,meta:JSON.stringify({loanId:l.id})},t);
  await audit(id,actor,'loan.repayment.recorded','loan',l.id,{sum,reference,balance},t);
  t.afterCommit?.(()=>notifyMembers(c.c,[l.borrower_id],'Loan repayment recorded',kes(sum)+' (ref '+reference+') was recorded. Balance left: '+kes(balance)+'.','loan'));
 });res.json({success:true,message:'Repayment recorded against the Chama ledger.'});
}));
router.get('/circles/:id/loans',wrap(async(req,res)=>{const c=await circle(req.params.id,uid(req));const rows=await q("SELECT id,borrower_id AS \"borrowerId\",principal,interest_rate AS \"interestRate\",term_months AS \"termMonths\",total_due AS \"totalDue\",balance_due AS \"balanceDue\",purpose,status FROM chama_loans WHERE circle_id=:id ORDER BY created_at DESC LIMIT 100",{id:req.params.id});res.json({success:true,loans:rows.filter(l=>canSeeLoan(c.role,uid(req),l))});}));

router.post('/circles/:id/goals',wrap(async(req,res)=>{
 const actor=uid(req),id=req.params.id,c=await circle(id,actor);allow(c,['owner','chairperson','treasurer']);
 const title=clean(req.body?.title,100),target=amount(req.body?.targetAmount),deadline=req.body?.deadline||null;if(!title||(deadline&&!/^\d{4}-\d{2}-\d{2}$/.test(deadline)))throw err(400,'Enter a goal title and valid optional deadline.');
 const r=await q("INSERT INTO chama_savings_goals(circle_id,title,target_amount,deadline,created_by,status,created_at,updated_at) VALUES(:id,:title,:target,:deadline,:actor,'active',NOW(),NOW()) RETURNING id,title,target_amount AS \"targetAmount\",deadline,status",{id,title,target,deadline,actor});
 await audit(id,actor,'goal.created','goal',r[0].id,{title,target});res.status(201).json({success:true,goal:r[0]});
}));
router.post('/circles/:id/goals/:gid/allocations',wrap(async(req,res)=>{
 const actor=uid(req),id=req.params.id,c=await circle(id,actor);allow(c,['owner','treasurer']);verify(req,actor);
 const sum=amount(req.body?.amount),reference=clean(req.body?.reference,100);if(!reference)throw err(400,'Enter an allocation reference.');
 const g=await q("SELECT id FROM chama_savings_goals WHERE id=:gid AND circle_id=:id AND status='active'",{gid:req.params.gid,id});if(!g.length)throw err(404,'Savings goal not found.');
 await w("INSERT INTO chama_goal_allocations(circle_id,goal_id,amount,reference,recorded_by,created_at) VALUES(:id,:gid,:sum,:reference,:actor,NOW())",{id,gid:req.params.gid,sum,reference,actor});
 await audit(id,actor,'goal.allocation.recorded','goal',req.params.gid,{sum,reference});res.json({success:true,message:'Internal allocation recorded; this is not a new payment.'});
}));

router.post('/circles/:id/meetings',wrap(async(req,res)=>{
 const actor=uid(req),id=req.params.id,c=await circle(id,actor);allow(c,['owner','chairperson','secretary']);
 const title=clean(req.body?.title,120),notes=clean(req.body?.notes,5000),starts=req.body?.startsAt?new Date(req.body.startsAt):null;if(!title||!starts||Number.isNaN(starts.getTime()))throw err(400,'Enter a meeting title and valid date/time.');
 const r=await q("INSERT INTO chama_meetings(circle_id,title,notes,starts_at,created_by,status,created_at,updated_at) VALUES(:id,:title,:notes,:starts,:actor,'scheduled',NOW(),NOW()) RETURNING id,title,notes,starts_at AS \"startsAt\",status",{id,title,notes,starts,actor});
 await audit(id,actor,'meeting.created','meeting',r[0].id,{title});notifyMembers(c.c,await others(id,actor),'Meeting scheduled',title+' on '+starts.toLocaleString('en-KE',{timeZone:'Africa/Nairobi',dateStyle:'medium',timeStyle:'short'})+' (EAT).','meeting');res.status(201).json({success:true,meeting:r[0]});
}));
router.post('/circles/:id/meetings/:mid/minutes',wrap(async(req,res)=>{
 const actor=uid(req),id=req.params.id,c=await circle(id,actor);allow(c,['owner','chairperson','secretary']);
 const notes=String(req.body?.notes||'').trim().slice(0,5000),mid=req.params.mid;if(!notes)throw err(400,'Write the minutes.');
 const found=await q("SELECT id FROM chama_meetings WHERE id::text=:mid AND circle_id=:id",{mid,id});if(!found.length)throw err(404,'Meeting not found.');
 await w("UPDATE chama_meetings SET notes=:notes,updated_at=NOW() WHERE id::text=:mid",{notes,mid});
 if(!req.body?.live)await audit(id,actor,'meeting.minutes.updated','meeting',mid,{});res.json({success:true});
}));
// Fines every member in arrears with the policy late fee, at most once per due date.
router.post('/circles/:id/late-fines',wrap(async(req,res)=>{
 const actor=uid(req),id=req.params.id,c=await circle(id,actor);allow(c,OFFICERS);await ready();
 const [plan]=await q("SELECT id,details FROM chama_extended_records WHERE circle_id=:id AND kind IN ('contribution-policy','contribution-schedule') AND status='active' ORDER BY created_at DESC LIMIT 1",{id});
 const fee=Number(plan?.details?.lateFee||0);if(!(fee>0))throw err(409,'Save a contribution policy with a late fee first.');
 const stand=await standing(id),members=await q("SELECT user_id FROM money_circle_members WHERE circle_id=:id AND status='active'",{id});let fined=0;
 for(const m of members){const s=stand(m.user_id);if(!(s.arrears>0))continue;
  const r=await q("INSERT INTO chama_extended_records(circle_id,kind,title,amount,reference,status,details,created_by,created_at,updated_at) VALUES(:id,'fine','Fine: Late contribution',:fee,:ref,'unpaid',CAST(:details AS JSONB),:actor,NOW(),NOW()) ON CONFLICT DO NOTHING RETURNING id",{id,fee,ref:'late:'+plan.id+':'+s.periods+':'+m.user_id,details:JSON.stringify({memberId:Number(m.user_id),reason:'Late contribution'}),actor});if(r.length){fined++;notifyMembers(c.c,[m.user_id],'Late contribution fine','A fine of '+kes(fee)+' was recorded because your contribution is late.','fine');}}
 await audit(id,actor,'fines.late.applied','fine',plan.id,{fined,fee});res.json({success:true,fined});
}));
router.get('/circles/:id/meetings',wrap(async(req,res)=>{await circle(req.params.id,uid(req));const meetings=await q("SELECT id,title,notes,starts_at AS \"startsAt\",status FROM chama_meetings WHERE circle_id=:id ORDER BY starts_at DESC LIMIT 100",{id:req.params.id});res.json({success:true,meetings});}));
router.get('/circles/:id/report',wrap(async(req,res)=>{
 await circle(req.params.id,uid(req));const id=req.params.id;await ready();
 const statement=await q("SELECT 'Contribution' AS item,amount,created_at AS at,'paid' AS status FROM ("+paidSql+") p WHERE p.uid=:me UNION ALL SELECT title,amount,created_at,status FROM chama_extended_records WHERE circle_id=:id AND kind='fine' AND details->>'memberId'=:me ORDER BY at DESC LIMIT 200",{id,me:String(uid(req))});
 const [totals,byType,monthly,members,loans]=await Promise.all([
 q("SELECT (COALESCE((SELECT SUM(amount) FROM money_contributions WHERE circle_id=:id AND status='paid'),0)+COALESCE(SUM(CASE WHEN direction='in' THEN amount ELSE 0 END),0))::numeric(15,2) AS income,COALESCE(SUM(CASE WHEN direction='out' THEN amount ELSE 0 END),0)::numeric(15,2) AS expenditure,(COALESCE((SELECT SUM(amount) FROM money_contributions WHERE circle_id=:id AND status='paid'),0)+COALESCE(SUM(CASE WHEN direction='in' THEN amount ELSE -amount END),0))::numeric(15,2) AS balance FROM chama_ledger_entries WHERE circle_id=:id AND status='posted'",{id}),
 q("SELECT entry_type AS type,direction,COUNT(*)::int AS transactions,SUM(amount)::numeric(15,2) AS total FROM chama_ledger_entries WHERE circle_id=:id AND status='posted' GROUP BY entry_type,direction ORDER BY entry_type",{id}),
 q("SELECT TO_CHAR(DATE_TRUNC('month',created_at),'YYYY-MM') AS month,SUM(CASE WHEN direction='in' THEN amount ELSE 0 END)::numeric(15,2) AS income,SUM(CASE WHEN direction='out' THEN amount ELSE 0 END)::numeric(15,2) AS expenditure FROM chama_ledger_entries WHERE circle_id=:id AND status='posted' AND created_at>=NOW()-INTERVAL '12 months' GROUP BY DATE_TRUNC('month',created_at) ORDER BY DATE_TRUNC('month',created_at)",{id}),
 q("SELECT m.user_id AS \"userId\",COALESCE(SUM(c.amount) FILTER(WHERE c.status='paid'),0)::numeric(15,2) AS contributions FROM money_circle_members m LEFT JOIN money_contributions c ON c.circle_id=m.circle_id AND c.contributor_id=m.user_id WHERE m.circle_id=:id AND m.status='active' GROUP BY m.user_id ORDER BY contributions DESC",{id}),
 q("SELECT status,COUNT(*)::int AS count,SUM(principal)::numeric(15,2) AS principal,SUM(balance_due)::numeric(15,2) AS outstanding FROM chama_loans WHERE circle_id=:id GROUP BY status",{id})
 ]);
 const stand=await standing(id),who=await names(members.map(x=>x.userId));
 for(const m of members)Object.assign(m,stand(m.userId),{name:who.name(m.userId),contributions:stand(m.userId).contributed});
 res.json({success:true,statement,currency:'KES',generatedAt:new Date().toISOString(),totals:totals[0],byType,monthly,members,loans:isPlay(req)?[]:loans});
}));
router.get('/circles/:id/audit',wrap(async(req,res)=>{const c=await circle(req.params.id,uid(req));allow(c,['owner','chairperson','treasurer','secretary']);const events=await q("SELECT id,actor_id AS \"actorId\",action,entity_type AS \"entityType\",entity_id AS \"entityId\",details,created_at AS \"createdAt\" FROM chama_audit_events WHERE circle_id=:id ORDER BY created_at DESC LIMIT 200",{id:req.params.id});res.json({success:true,events});}));

/* ---------- Extended Chama operations ---------- */
const ensureExtendedSchema=async()=>{
 await w("CREATE TABLE IF NOT EXISTS chama_extended_records(id BIGSERIAL PRIMARY KEY,circle_id UUID NOT NULL,kind VARCHAR(32) NOT NULL,title VARCHAR(160) NOT NULL,amount NUMERIC(15,2),reference VARCHAR(120),due_at TIMESTAMPTZ,status VARCHAR(24) NOT NULL DEFAULT 'open',details JSONB NOT NULL DEFAULT '{}'::jsonb,created_by INTEGER NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
 await w("CREATE INDEX IF NOT EXISTS chama_extended_circle_kind_idx ON chama_extended_records(circle_id,kind,created_at DESC)");
 await w("CREATE UNIQUE INDEX IF NOT EXISTS chama_extended_reference_uq ON chama_extended_records(circle_id,kind,reference) WHERE reference IS NOT NULL AND reference<>''");
 await w("CREATE UNIQUE INDEX IF NOT EXISTS chama_election_ballot_uq ON chama_extended_records(circle_id,created_by,(details->>'electionId')) WHERE kind='election-vote'");
};
let extendedSchemaPromise=null;
router.use(wrap(async(req,res,next)=>{if(!extendedSchemaPromise)extendedSchemaPromise=ensureExtendedSchema().catch(e=>{extendedSchemaPromise=null;throw e;});await extendedSchemaPromise;next()}));
const extendedKinds=new Set(['contribution-schedule','attendance','election','election-vote','dispute','member-exit','document','reminder','contribution-policy','constitution','investment','absence','fine']);
router.get('/circles/:id/extended',wrap(async(req,res)=>{const c=await circle(req.params.id,uid(req)),actor=uid(req);const kind=clean(req.query.kind,32);await ready();let rows=await q("SELECT id,kind,title,amount,reference,due_at AS \"dueAt\",status,details,created_by AS \"createdBy\",created_at AS \"createdAt\" FROM chama_extended_records WHERE circle_id=:id AND kind<>'election-vote' AND (:kind = '' OR kind = :kind) ORDER BY created_at DESC LIMIT 250",{id:req.params.id,kind});const ballots=await q("SELECT details->>'electionId' AS election_id,details->>'candidate' AS candidate,COUNT(*)::int AS votes FROM chama_extended_records WHERE circle_id=:id AND kind='election-vote' GROUP BY details->>'electionId',details->>'candidate'",{id:req.params.id});rows=rows.map(x=>x.kind==='election'&&x.status==='closed'?({...x,results:ballots.filter(v=>String(v.election_id)===String(x.id)).map(v=>({candidate:v.candidate,votes:v.votes}))}):x);if(!['owner','chairperson','treasurer','secretary'].includes(c.role))rows=rows.filter(x=>!['dispute','member-exit','absence','welfare'].includes(x.kind)||Number(x.createdBy)===actor).filter(x=>x.kind!=='fine'||Number(x.details.memberId)===actor).filter(x=>x.kind!=='payment-reconciliation'||Number(x.details.memberId)===actor);res.json({success:true,records:rows,role:c.role});}));
router.post('/circles/:id/extended/:kind',wrap(async(req,res)=>{
 const actor=uid(req),id=req.params.id,c=await circle(req.params.id,actor),kind=clean(req.params.kind,32);if(!extendedKinds.has(kind))throw err(400,'Unsupported Chama operation.');
 const b=req.body||{};let title=clean(b.title||b.message||b.description,160),sum=null,reference=clean(b.reference,120)||null,due=b.dueAt||b.dueDate||null,status='open',details={};
 if(kind==='contribution-schedule'||kind==='contribution-policy'){
  allow(c,['owner','chairperson','treasurer']);sum=amount(b.amount);const frequency=clean(b.frequency||'monthly',16);if(!['weekly','fortnightly','monthly','quarterly'].includes(frequency))throw err(400,'Choose weekly, fortnightly, monthly or quarterly.');
  title=kind==='contribution-policy'?'Contribution policy':'Recurring contribution schedule';details={frequency,lateFee:Number(b.lateFee||0),graceDays:Number(b.graceDays||0),remindersEnabled:b.remindersEnabled!==false};if(details.lateFee<0||details.graceDays<0||details.graceDays>60)throw err(400,'Enter valid late-fee and grace-period values.');if(!due||Number.isNaN(new Date(due).getTime()))throw err(400,'Choose the next contribution due date.');status='active';
 }else if(kind==='payment-reconciliation'){
  throw err(410,'M-PESA receipt reconciliation has been removed.');
 }else if(kind==='attendance'){
  allow(c,['owner','chairperson','secretary']);const meetingId=Number(b.meetingId),attendees=Array.isArray(b.attendees)?b.attendees.map(Number).filter(x=>Number.isInteger(x)&&x>0):[],absent=Array.isArray(b.absent)?b.absent.map(Number).filter(x=>Number.isInteger(x)&&x>0):[];if(!meetingId||!attendees.length)throw err(400,'Choose a meeting and provide at least one attendee member ID.');
  const m=await q("SELECT id,title FROM chama_meetings WHERE id=:meetingId AND circle_id=:id",{meetingId,id});if(!m.length)throw err(404,'Meeting not found.');const roster=await q("SELECT user_id FROM money_circle_members WHERE circle_id=:id AND status='active' AND user_id IN (:ids)",{id,ids:[...new Set([...attendees,...absent])]});if(roster.length!==new Set([...attendees,...absent]).size)throw err(400,'Attendance can only include active Chama members.');title='Attendance: '+m[0].title;details={meetingId,attendees:[...new Set(attendees)],absent:[...new Set(absent)],recordedBy:actor};status='recorded';
 }else if(kind==='election'){
  allow(c,['owner','chairperson','secretary']);const candidates=Array.isArray(b.candidates)?b.candidates.map(x=>clean(x,100)).filter(Boolean):[];if(candidates.length<2)throw err(400,'An election needs at least two candidate names.');title=clean(b.title||'Leadership election',160);details={position:clean(b.position,60),candidates,votingEndsAt:b.votingEndsAt||null};status='nominations';
 }else if(kind==='election-vote'){
  const electionId=Number(b.electionId),candidate=clean(b.candidate,100);if(!electionId||!candidate)throw err(400,'Select an election and candidate.');
  const e=await q("SELECT id,details,status FROM chama_extended_records WHERE id=:electionId AND circle_id=:id AND kind='election'",{electionId,id});if(!e.length||e[0].status!=='open'||!(e[0].details.candidates||[]).includes(candidate))throw err(409,'This election or candidate is not available.');
  const existing=await q("SELECT id FROM chama_extended_records WHERE circle_id=:id AND kind='election-vote' AND details->>'electionId'=:eid AND created_by=:actor LIMIT 1",{id,eid:String(electionId),actor});if(existing.length)throw err(409,'You have already voted in this election.');title='Election ballot';details={electionId,candidate};status='cast';
 }else if(kind==='dispute'){
  title=clean(b.title||'Member dispute',160);details={category:clean(b.category||'general',40),description:clean(b.description,3000),againstMemberId:Number(b.againstMemberId)||null,confidential:true};if(!details.description)throw err(400,'Describe the issue you want reviewed.');status='open';
 }else if(kind==='member-exit'){title='Member exit request';details={reason:clean(b.reason,1000),requestedBy:actor};status='submitted';
 }else if(kind==='absence'){
  const meetingId=clean(b.meetingId,40),reason=clean(b.reason,500);if(!reason)throw err(400,'Give the reason you will be away.');
  const m=await q("SELECT title FROM chama_meetings WHERE id::text=:meetingId AND circle_id=:id",{meetingId,id});if(!m.length)throw err(404,'Meeting not found.');
  title='Absence request: '+m[0].title;details={meetingId,reason,memberId:actor};status='submitted';
 }else if(kind==='welfare'){
  sum=amount(b.amount);const reason=clean(b.reason,1000);if(!reason)throw err(400,'Explain what the support is for.');title=clean(b.title||'Welfare support request',160);details={reason,memberId:actor};status='submitted';
 }else if(kind==='fine'){
  allow(c,['owner','chairperson','treasurer','secretary']);sum=amount(b.amount);const memberId=Number(b.memberId),reason=clean(b.reason,300);if(!reason)throw err(400,'Say what the fine is for.');
  if(!await db().MoneyCircleMember.findOne({where:{circleId:id,userId:memberId,status:'active'}}))throw err(404,'Active member not found.');
  title='Fine: '+clean(reason,140);details={memberId,reason};status='unpaid';reference=null;
 }else if(kind==='constitution'){
  allow(c,['owner','chairperson','secretary']);const text=String(b.text||'').trim().slice(0,20000);if(!text)throw err(400,'Write the constitution or policy text.');title=clean(b.title||'Group constitution',160);details={text};status='current';
 }else if(kind==='investment'){
  allow(c,['owner','chairperson','treasurer']);sum=amount(b.amount);title=clean(b.title,160);if(!title)throw err(400,'Name the investment.');details={notes:clean(b.notes,500),currentValue:sum};status='active';
 }else if(kind==='document'){
  allow(c,OFFICERS);
  title=clean(b.title,160);const url=clean(b.url,1000);if(!title||!/^https?:\/\//i.test(url))throw err(400,'Enter a document title and a valid document URL.');details={url,documentType:clean(b.documentType||'other',40),description:clean(b.description,500)};status='available';
 }else if(kind==='reminder'){allow(c,OFFICERS);title=clean(b.title||b.message,160);if(!title||!due||Number.isNaN(new Date(due).getTime()))throw err(400,'Enter a reminder and due date/time.');details={message:clean(b.message||title,500),audience:clean(b.audience||'all-members',40),delivery:'in-app-queue'};status='scheduled';}
 const r=await q("INSERT INTO chama_extended_records(circle_id,kind,title,amount,reference,due_at,status,details,created_by,created_at,updated_at) VALUES(:id,:kind,:title,:sum,:reference,:due,:status,CAST(:details AS JSONB),:actor,NOW(),NOW()) RETURNING id,kind,title,amount,reference,due_at AS \"dueAt\",status,details,created_at AS \"createdAt\"",{id,kind,title:title||kind,sum,reference,due:due?new Date(due):null,status,details:JSON.stringify(details),actor});
 await audit(id,actor,'extended.'+kind+'.created',kind,r[0].id,{status,amount:sum,reference});
 if(kind==='fine')notifyMembers(c.c,[details.memberId],'Fine recorded','A fine of '+kes(sum)+' was recorded: '+details.reason+'.','fine');res.status(201).json({success:true,record:r[0],message:kind==='payment-reconciliation'?'Receipt saved as pending verification. It has not been treated as paid.':kind==='reminder'?'Reminder saved. Delivery requires a configured notification worker.':'Chama record saved.'});
}));
router.post('/circles/:id/extended/:recordId/action',wrap(async(req,res)=>{
 const actor=uid(req),id=req.params.id,c=await circle(req.params.id,actor),rid=Number(req.params.recordId),action=clean(req.body?.action,32);
 // All reads and writes share one transaction: FOR UPDATE then blocks a second click until the status has changed.
 const message=await db().sequelize.transaction(async t=>{
 const rows=await q("SELECT * FROM chama_extended_records WHERE id=:rid AND circle_id=:id FOR UPDATE",{rid,id},t),r=rows[0];if(!r)throw err(404,'Chama record not found.');
 if(action==='verify-receipt'){
  allow(c,['owner','treasurer']);verify(req,actor);if(r.kind!=='payment-reconciliation'||r.status!=='pending_verification')throw err(409,'This receipt is not awaiting verification.');const ref=clean(req.body?.reference||r.reference,120);if(!ref)throw err(400,'A receipt reference is required.');if(c.role!=='owner'&&[Number(r.created_by),Number(r.details.memberId)].includes(actor))throw err(403,'Another officer must verify your own receipt.','CHAMA_SELF_VERIFY');
  await w("UPDATE chama_extended_records SET status='manually-verified',reference=:ref,updated_at=NOW() WHERE id=:rid",{ref,rid},t);await w("INSERT INTO chama_ledger_entries(circle_id,entry_type,direction,amount,description,reference,created_by,status,metadata,created_at) VALUES(:id,'contribution','in',:sum,'Manually verified Chama contribution',:ref,:actor,'posted',CAST(:meta AS JSONB),NOW())",{id,sum:r.amount,ref,actor,meta:JSON.stringify({extendedRecordId:rid,providerVerified:false,manualVerification:true,memberId:r.details.memberId})},t);await audit(id,actor,'contribution.receipt.manually_verified','payment',rid,{reference:ref,providerVerified:false},t);return 'Receipt manually verified and posted. This is not automated Safaricom verification.';
 }
 if(action==='accept-absence'||action==='decline-absence'){allow(c,['owner','chairperson','secretary']);if(r.kind!=='absence'||r.status!=='submitted')throw err(409,'This request is already decided.');await w("UPDATE chama_extended_records SET status=:status,updated_at=NOW() WHERE id=:rid",{rid,status:action==='accept-absence'?'excused':'declined'},t);}
 else if(action==='approve-welfare'||action==='decline-welfare'){allow(c,['owner','chairperson','treasurer']);if(r.kind!=='welfare'||r.status!=='submitted')throw err(409,'This request is already decided.');if(Number(r.created_by)===actor)throw err(403,'Another officer must decide your own request.');await w("UPDATE chama_extended_records SET status=:status,updated_at=NOW() WHERE id=:rid",{rid,status:action==='approve-welfare'?'approved':'declined'},t);}
 else if(action==='fine-paid'){allow(c,['owner','treasurer']);verify(req,actor);if(r.kind!=='fine'||r.status!=='unpaid')throw err(409,'This fine is not awaiting payment.');if(c.role!=='owner'&&Number(r.details.memberId)===actor)throw err(403,'Another officer must record your own fine.');const ref=clean(req.body?.reference,120);if(!ref)throw err(400,'Enter the payment reference.');await w("UPDATE chama_extended_records SET status='paid',updated_at=NOW() WHERE id=:rid",{rid},t);await w("INSERT INTO chama_ledger_entries(circle_id,entry_type,direction,amount,description,reference,created_by,status,metadata,created_at) VALUES(:id,'fine','in',:sum,:title,:ref,:actor,'posted',CAST(:meta AS JSONB),NOW())",{id,sum:r.amount,title:r.title,ref,actor,meta:JSON.stringify({extendedRecordId:rid,memberId:r.details.memberId})},t);}
 else if(action==='edit-fine'){allow(c,['owner','chairperson','treasurer','secretary']);if(r.kind!=='fine'||r.status!=='unpaid')throw err(409,'Only an unpaid fine can be edited.');if(c.role!=='owner'&&Number(r.details.memberId)===actor)throw err(403,'Another officer must edit your own fine.');const sum=amount(req.body?.amount),reason=clean(req.body?.reason,300);if(!reason)throw err(400,'Say what the fine is for.');await w("UPDATE chama_extended_records SET amount=:sum,details=details||CAST(:extra AS JSONB),updated_at=NOW() WHERE id=:rid",{rid,sum,extra:JSON.stringify({reason,editedBy:actor,previousAmount:Number(r.amount)})},t);}
 else if(action==='waive-fine'){allow(c,['owner','chairperson']);if(r.kind!=='fine'||r.status!=='unpaid')throw err(409,'This fine cannot be waived.');if(c.role!=='owner'&&Number(r.details.memberId)===actor)throw err(403,'Another officer must waive your own fine.');await w("UPDATE chama_extended_records SET status='waived',updated_at=NOW() WHERE id=:rid",{rid},t);}
 else if(action==='reject-receipt'){allow(c,['owner','treasurer']);if(r.kind!=='payment-reconciliation'||r.status!=='pending_verification')throw err(409,'This receipt is not awaiting verification.');await w("UPDATE chama_extended_records SET status='rejected',reference=NULL,details=details||CAST(:extra AS JSONB),updated_at=NOW() WHERE id=:rid",{rid,extra:JSON.stringify({rejectedBy:actor,rejectedReference:r.reference})},t);}
 else if(action==='update-investment'||action==='close-investment'){allow(c,['owner','chairperson','treasurer']);if(r.kind!=='investment'||r.status!=='active')throw err(409,'This investment is not active.');const raw=req.body?.currentValue,value=action==='close-investment'?Number(r.details.currentValue):Number(raw);if(action==='update-investment'&&(String(raw??'').trim()===''||!Number.isFinite(value)||value<0))throw err(400,'Enter the current value.');await w("UPDATE chama_extended_records SET status=:status,details=details||CAST(:extra AS JSONB),updated_at=NOW() WHERE id=:rid",{rid,status:action==='close-investment'?'closed':'active',extra:JSON.stringify({currentValue:value,updatedBy:actor})},t);}
 else if(action==='resolve-dispute'){allow(c,['owner','chairperson','secretary']);if(r.kind!=='dispute'||r.status!=='open')throw err(409,'Dispute is not open.');await w("UPDATE chama_extended_records SET status='resolved',details=details||CAST(:extra AS JSONB),updated_at=NOW() WHERE id=:rid",{rid,extra:JSON.stringify({resolution:clean(req.body?.resolution,2000),resolvedBy:actor,resolvedAt:new Date().toISOString()})},t);}
 else if(action==='decide-exit'){allow(c,['owner','chairperson','treasurer']);if(r.kind!=='member-exit'||r.status!=='submitted')throw err(409,'Exit request is not awaiting a decision.');const decision=req.body?.decision==='approve'?'approved':'rejected';await w("UPDATE chama_extended_records SET status=:status,details=details||CAST(:extra AS JSONB),updated_at=NOW() WHERE id=:rid",{rid,status:decision,extra:JSON.stringify({decisionBy:actor,decisionNote:clean(req.body?.note,1000)})},t);}
 else if(action==='open-election'||action==='close-election'){allow(c,['owner','chairperson','secretary']);if(r.kind!=='election')throw err(409,'Record is not an election.');const status=action==='open-election'?'open':'closed';await w("UPDATE chama_extended_records SET status=:status,updated_at=NOW() WHERE id=:rid",{rid,status},t);}
 else if(action==='pause-schedule'){allow(c,['owner','chairperson','treasurer']);if(!['contribution-schedule','contribution-policy','reminder'].includes(r.kind))throw err(409,'This record cannot be paused.');await w("UPDATE chama_extended_records SET status='paused',updated_at=NOW() WHERE id=:rid",{rid},t);}
 else throw err(400,'Unsupported action.');
 await audit(id,actor,'extended.'+r.kind+'.'+action,r.kind,rid,{action},t);return 'Chama record updated.';
 });res.json({success:true,message});
}));
router.get('/circles/:id/insights',wrap(async(req,res)=>{
 const id=req.params.id,c=await circle(id,uid(req)),actor=uid(req);
 const [memberRows,repayments,loans,totals,schedules]=await Promise.all([
 q("SELECT m.user_id AS user_id,COUNT(c.id)::int AS paid_count,COALESCE(SUM(c.amount),0)::numeric(15,2) AS paid_total FROM money_circle_members m LEFT JOIN money_contributions c ON c.circle_id=m.circle_id AND c.contributor_id=m.user_id AND c.status='paid' WHERE m.circle_id=:id AND m.status='active' GROUP BY m.user_id",{id}),
 q("SELECT l.borrower_id,COUNT(r.id)::int AS repayments,COALESCE(SUM(r.amount),0)::numeric(15,2) AS repaid FROM chama_loans l LEFT JOIN chama_loan_repayments r ON r.loan_id=l.id WHERE l.circle_id=:id GROUP BY l.borrower_id",{id}),
 q("SELECT COUNT(*)::int AS count,COALESCE(SUM(balance_due),0)::numeric(15,2) AS outstanding FROM chama_loans WHERE circle_id=:id AND status='active'",{id}),
 q("SELECT (COALESCE((SELECT SUM(amount) FROM money_contributions WHERE circle_id=:id AND status='paid'),0)+COALESCE(SUM(CASE WHEN direction='in' THEN amount ELSE -amount END),0))::numeric(15,2) AS balance FROM chama_ledger_entries WHERE circle_id=:id AND status='posted'",{id}),
 q("SELECT amount,details->>'frequency' AS frequency FROM chama_extended_records WHERE circle_id=:id AND kind='contribution-schedule' AND status='active'",{id})
 ]);
 const rep=new Map(repayments.map(x=>[Number(x.borrower_id),x]));let credit=memberRows.map(x=>{const rr=rep.get(Number(x.user_id))||{repayments:0,repaid:0};const score=Math.max(300,Math.min(850,300+Math.min(350,Number(x.paid_count)*25)+Math.min(200,Number(rr.repayments)*30)));return{memberId:Number(x.user_id),contributions:Number(x.paid_total),contributionCount:Number(x.paid_count),repayments:Number(rr.repayments),repaid:Number(rr.repaid),indicativeScore:score,band:score>=700?'strong':score>=550?'developing':'limited-history'};});
 if(!['owner','chairperson','treasurer'].includes(c.role))credit=credit.filter(x=>x.memberId===actor);const monthly=schedules.reduce((n,x)=>n+Number(x.amount||0)*(x.frequency==='weekly'?4.33:x.frequency==='fortnightly'?2:x.frequency==='quarterly'?1/3:1),0)*memberRows.length;
 res.json({success:true,currency:'KES',balance:Number(totals[0]?.balance||0),activeLoans:isPlay(req)?0:Number(loans[0]?.count||0),loanExposure:isPlay(req)?0:Number(loans[0]?.outstanding||0),estimatedMonthlyContributions:Math.round(monthly*100)/100,threeMonthContributionProjection:Math.round(monthly*3*100)/100,credit,disclaimer:'Indicative internal participation indicators only; not a regulated credit score or lending decision.'});
}));
router.get('/circles/:id/loans/:loanId/schedule',wrap(async(req,res)=>{
 const c=await circle(req.params.id,uid(req));const rows=await q("SELECT id,borrower_id,principal,total_due,balance_due,term_months,status,disbursed_at FROM chama_loans WHERE id=:loanId AND circle_id=:id",{loanId:req.params.loanId,id:req.params.id});const l=rows[0];if(!l||!(OFFICERS.includes(c.role)||Number(l.borrower_id)===uid(req)))throw err(404,'Loan not found.');
 const pays=await q("SELECT amount,created_at FROM chama_loan_repayments WHERE loan_id=:loanId ORDER BY created_at",{loanId:l.id});const total=Number(l.total_due||l.principal),term=Math.max(1,Number(l.term_months||1)),installment=Math.round(total/term*100)/100;let paid=0;
 const schedule=Array.from({length:term},(_,i)=>{const due=Math.round((i===term-1?total-installment*(term-1):installment)*100)/100;const received=Number(pays.reduce((n,p)=>n+Number(p.amount),0));const got=Math.min(due,Math.max(0,received-paid));paid+=got;const base=l.disbursed_at?new Date(l.disbursed_at):new Date();const date=new Date(base);date.setMonth(date.getMonth()+i+1);return{installment:i+1,dueDate:date.toISOString(),due,paid:got,balance:Math.max(0,due-got)}});
 res.json({success:true,loanId:l.id,totalDue:total,outstanding:Number(l.balance_due||0),schedule,repayments:pays});
}));

module.exports=router;
