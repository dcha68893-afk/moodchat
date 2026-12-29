'use strict';

const express = require('express');
const router = express.Router();
const asyncHandler = require('express-async-handler');
const { Op, fn, col, where: sqlWhere } = require('sequelize');
const db = require('../models');
// Models are registered on the db object only after the database initialises, which happens after the routes are
// required. Destructuring them here captured `undefined` for good, so every route that touched Users or
// MessageReport threw "Cannot read properties of undefined" (HTTP 500) - including the whole admin inbox.
// These accessors resolve the model on each call instead.
function lazyModel(name) {
  return new Proxy({}, {
    get(_t, prop) {
      const m = db[name] || (db.models && db.models[name]);
      if (!m) throw new Error(name + ' model is not loaded yet');
      const v = m[prop];
      return typeof v === 'function' ? v.bind(m) : v;
    }
  });
}
const MessageReport = lazyModel('MessageReport');
const Users = lazyModel('Users');
const Notification = lazyModel('Notification');
const messageDeliveryService = require('../services/messageDeliveryService');

function callerId(req) { return Number(req.user?.userId || req.user?.id) || null; }
function configuredAdminIds() {
  return String(process.env.ADMIN_USER_IDS || '').split(',').map(v => Number(v.trim())).filter(Number.isFinite);
}
// FIX (reports never reached the admin / admin inbox 403): this file only knew an admin by users.role or ADMIN_USER_IDS, while the rest of the
// backend (middleware/auth.js adminOnly, routes/contact.js, routes/money.js, authController login promotion) also identifies the admin by
// ADMIN_EMAIL / ADMIN_USERNAME. An admin configured that way, or one whose token predates the role promotion, was not an admin HERE, so
// getAdminUsers() came back empty (nobody was notified) and the inbox answered 403. Use the same rule everywhere.
function envAdminMatch(u) {
  if (!u) return false;
  const ee = String(process.env.ADMIN_EMAIL || '').toLowerCase().trim();
  const eu = String(process.env.ADMIN_USERNAME || '').toLowerCase().trim();
  const em = String(u.email || '').toLowerCase().trim();
  const un = String(u.username || '').toLowerCase().trim();
  return !!((ee && em && em === ee) || (eu && un && un === eu));
}
async function isAdmin(req) {
  const id = callerId(req);
  if (!id) return false;
  if (configuredAdminIds().includes(id)) return true;
  if (['admin', 'superadmin', 'administrator'].includes(String(req.user?.role || '').toLowerCase()) || envAdminMatch(req.user)) return true;
  const user = await Users.findByPk(id, { attributes: ['id', 'role', 'email', 'username'] }).catch(() => null);
  return ['admin', 'superadmin', 'administrator'].includes(String(user?.role || '').toLowerCase()) || envAdminMatch(user);
}
async function getAdminUsers() {
  const ids = configuredAdminIds();
  const ors = [{ role: { [Op.in]: ['admin', 'superadmin', 'administrator'] } }];
  if (ids.length) ors.push({ id: { [Op.in]: ids } });
  const ee = String(process.env.ADMIN_EMAIL || '').toLowerCase().trim();
  const eu = String(process.env.ADMIN_USERNAME || '').toLowerCase().trim();
  if (ee) ors.push(sqlWhere(fn('lower', col('email')), ee));
  if (eu) ors.push(sqlWhere(fn('lower', col('username')), eu));
  return Users.findAll({ where: { [Op.or]: ors }, attributes: ['id', 'username', 'displayName', 'role'], order: [['id', 'ASC']] })
    .catch((e) => { console.warn('[Admin] getAdminUsers failed:', e.message); return []; });
}

router.post('/reports', asyncHandler(async (req, res) => {
  const reporterId = callerId(req);
  if (!reporterId) return res.status(401).json({ success: false, message: 'Authentication required' });
  const messageId = Number(req.body?.messageId);
  const chatId = Number(req.body?.chatId);
  const allowed = ['spam','harassment','hate_speech','violence','sexual_content','misinformation','other'];
  const reason = String(req.body?.reason || 'other');
  if (!Number.isInteger(messageId) || messageId <= 0 || !Number.isInteger(chatId) || chatId <= 0 || !allowed.includes(reason)) return res.status(400).json({ success:false, message:'messageId, chatId and a valid reason are required' });
  const details = String(req.body?.details || '').slice(0, 5000);
  try {
    await ensureMessageReports();
    const [report, created] = await MessageReport.findOrCreate({ where:{ reporterId, messageId }, defaults:{ reporterId, messageId, chatId, reason, details } });
    if (!created) return res.status(200).json({ success:true, duplicate:true, data:report });
    const admins = await getAdminUsers();
    await Promise.allSettled(admins.map(a => Notification.create({ userId:a.id, type:'system', title:'New message report', body:`A message was reported for ${reason.replace('_',' ')}.`, data:{ reportId:report.id, messageId, chatId, reporterId }, priority:'high', actionUrl:`/admin/reports/${report.id}`, actionText:'Review report', icon:'flag' })));
    return res.status(201).json({ success:true, data:report });
  } catch (error) {
    if (error.name === 'SequelizeUniqueConstraintError') return res.status(200).json({ success:true, duplicate:true });
    throw error;
  }
}));

router.get('/reports', asyncHandler(async (req, res) => {
  if (!(await isAdmin(req))) return res.status(403).json({ success:false, message:'Admin access required' });
  const status = ['pending','reviewed','actioned','dismissed'].includes(String(req.query.status)) ? String(req.query.status) : null;
  const where = status ? { status } : {};
  let reports;
  try {
    await ensureMessageReports();
    reports = await MessageReport.findAll({ where, order:[['createdAt','DESC']], limit:Math.min(Number(req.query.limit)||100,200) });
  } catch (e) { return adminFail(res, 'Loading message reports', e); }
  // Add who sent / who reported and the message type. Content stays out: chats are end-to-end encrypted,
  // so the readable copy is the one the reporter attaches via a problem report.
  const { sequelize } = require('../models');
  let facts = {};
  try {
    const ids = reports.map(r => Number(r.messageId)).filter(Boolean);
    if (ids.length) {
      const [rows] = await sequelize.query(`SELECT m.id, m."senderId", m.type, m."isDeleted", u.username AS "senderName" FROM "Messages" m LEFT JOIN "Users" u ON u.id=m."senderId" WHERE m.id IN (:ids)`, { replacements:{ ids } });
      rows.forEach(r => { facts[r.id] = r; });
    }
    const rids = [...new Set(reports.map(r => Number(r.reporterId)).filter(Boolean))];
    if (rids.length) { const us = await Users.findAll({ where:{ id:{ [Op.in]: rids } }, attributes:['id','username'] }); us.forEach(u => { facts['u'+u.id] = u.username; }); }
  } catch (_) {}
  const data = reports.map(r => { const j = r.toJSON ? r.toJSON() : r; const f = facts[j.messageId] || {};
    return { ...j, reporterName: facts['u'+j.reporterId] || null, senderId: f.senderId || null, senderName: f.senderName || null, messageType: f.type || null, messageDeleted: !!f.isDeleted }; });
  return res.json({ success:true, data });
}));

router.patch('/reports/:id', asyncHandler(async (req, res) => {
  const adminId = callerId(req);
  if (!(await isAdmin(req))) return res.status(403).json({ success:false, message:'Admin access required' });
  // Number('abc') is NaN and was sent to Postgres as the identifier "nan" -> HTTP 500. A non-numeric id is just not a report.
  const reportId = Number(req.params.id);
  if (!Number.isInteger(reportId) || reportId < 1) return res.status(404).json({ success:false, message:'Report not found' });
  await ensureMessageReports().catch(() => {});
  const report = await MessageReport.findByPk(reportId);
  if (!report) return res.status(404).json({ success:false, message:'Report not found' });
  const status = ['pending','reviewed','actioned','dismissed'].includes(String(req.body?.status)) ? String(req.body.status) : null;
  if (!status) return res.status(400).json({ success:false, message:'Invalid report status' });
  await report.update({ status, reviewedBy:adminId, reviewedAt:new Date() });
  return res.json({ success:true, data:report });
}));

router.get('/contact', asyncHandler(async (req, res) => {
  const admins = await getAdminUsers();
  if (!admins.length) return res.status(404).json({ success:false, message:'No administrator account is configured' });
  const a = admins[0];
  return res.json({ success:true, data:{ userId:a.id, username:a.username, displayName:a.displayName || a.username } });
}));

router.post('/contact', asyncHandler(async (req, res) => {
  const userId = callerId(req);
  if (!userId) return res.status(401).json({ success:false, message:'Authentication required' });
  const admins = await getAdminUsers();
  const admin = admins.find(a => a.id !== userId) || admins[0];

  // Prefer a real in-app administrator account. If none is configured, fall
  // back to the WhatsApp destination already stored in the environment.
  if (admin) {
    try {
      const chatId = await messageDeliveryService.resolveOrCreateDirectChat(userId, admin.id);
      return res.json({ success:true, data:{ chatId, admin:{ userId:admin.id, username:admin.username, displayName:admin.displayName || admin.username } } });
    } catch (error) {
      console.warn('[Admin] internal contact chat unavailable; checking WhatsApp fallback:', error.message);
    }
  }

  const raw = String(process.env.ADMIN_WHATSAPP_NUMBER || process.env.ADMIN_WHATSAPP || '').trim();
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits) return res.json({ success:true, data:{ whatsapp:`https://wa.me/${digits}`, fallback:'whatsapp' } });
  return res.status(404).json({ success:false, message:'No administrator account or WhatsApp support contact is configured' });
}));

// Uses environment configuration only; no phone number is embedded in source.
// Accepted keys keep existing deployments compatible while allowing a clearer
// ADMIN_WHATSAPP value going forward. Both international (+254...) and
// whatsapp.com/wa.me URLs are normalized to a safe wa.me destination.
router.get('/whatsapp', asyncHandler(async (req, res) => {
  const raw = String(process.env.ADMIN_WHATSAPP || process.env.ADMIN_WHATSAPP_NUMBER || process.env.WHATSAPP_ADMIN_NUMBER || '').trim();
  if (!raw) return res.status(404).json({ success:false, message:'Admin WhatsApp destination is not configured' });
  const digits = raw.replace(/^https?:\/\/(?:www\.)?(?:wa\.me|api\.whatsapp\.com)\//i, '').replace(/[^0-9]/g, '');
  if (!digits) return res.status(500).json({ success:false, message:'Admin WhatsApp destination is invalid' });
  return res.json({ success:true, data:{ url:`https://wa.me/${digits}` } });
}));


/* =====================================================================
   PROBLEM REPORTS (all modules) -> admin inbox
   Users report scam / harassment / bias / bugs from anywhere in the app.
   Admins get a notification, review it, and act: warn, suspend, remove,
   dismiss, or reply (bugs/errors). The reporter is told the outcome.
   ===================================================================== */
const PR_CATEGORIES = ['scam','harassment','bias','hate_speech','spam','inappropriate_content','child_safety_csae','fake_account','payment_issue','bug','error','other'];
let _prPromise = null;
let _prCols = null;
// Columns are read from pg_attribute via to_regclass('problem_reports'): that resolves the table exactly the way the INSERT does (search_path). The old
// information_schema query was pinned to current_schema(), so a table living in another schema looked "missing" and every report returned 500.
// FIX (admin "Internal server error" on every report screen):
//  - The old version ran ~15 ALTER TABLE statements on EVERY concurrent first request (the admin UI fires 4-16 requests at once),
//    and did not cache until all of them finished: parallel DDL deadlocks / races, and any single failure (for example a table owned
//    by another DB role, where even "ADD COLUMN IF NOT EXISTS" needs ownership) made every report request return 500 forever.
//  - Now: one shared in-flight promise, columns are read from information_schema and ONLY missing ones are added, and each DDL
//    step is isolated so one failure is logged instead of killing the endpoint. If the table can't be queried at all it is retried.
async function ensureProblemReports() {
  if (_prPromise) return _prPromise;
  _prPromise = (async () => {
    const { sequelize } = require('../models');
    const step = async (label, sql) => { try { await sequelize.query(sql); } catch (e) { console.warn('[Admin] problem_reports ' + label + ' skipped:', e.message); } };
    await step('create', `CREATE TABLE IF NOT EXISTS problem_reports (
      id SERIAL PRIMARY KEY, "reporterId" INTEGER NOT NULL, category VARCHAR(40) NOT NULL,
      module VARCHAR(60), subject VARCHAR(200), details TEXT, "targetUserId" INTEGER, "targetRef" VARCHAR(120),
      status VARCHAR(20) NOT NULL DEFAULT 'pending', "actionTaken" VARCHAR(30), "adminNote" TEXT,
      "handledBy" INTEGER, "handledAt" TIMESTAMPTZ, "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(), "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const wanted = {
      reporterId: 'INTEGER', category: 'VARCHAR(40)', module: 'VARCHAR(60)', subject: 'VARCHAR(200)', details: 'TEXT',
      targetUserId: 'INTEGER', targetRef: 'VARCHAR(120)', status: "VARCHAR(20) NOT NULL DEFAULT 'pending'",
      actionTaken: 'VARCHAR(30)', adminNote: 'TEXT', handledBy: 'INTEGER', handledAt: 'TIMESTAMPTZ',
      createdAt: 'TIMESTAMPTZ NOT NULL DEFAULT NOW()', updatedAt: 'TIMESTAMPTZ NOT NULL DEFAULT NOW()',
      attachments: "JSONB NOT NULL DEFAULT '[]'::jsonb", messageRef: 'JSONB',
    };
    // Throws (-> retried on the next request) only if we cannot even read the schema.
    const [cols] = await sequelize.query(`SELECT a.attname AS column_name FROM pg_attribute a WHERE a.attrelid = to_regclass('problem_reports') AND a.attnum > 0 AND NOT a.attisdropped`);
    const have = new Set(cols.map(c => c.column_name));
    if (!have.size) throw new Error('problem_reports table is missing and could not be created');
    for (const [name, ddl] of Object.entries(wanted)) {
      if (!have.has(name)) await step('add ' + name, `ALTER TABLE problem_reports ADD COLUMN IF NOT EXISTS "${name}" ${ddl}`);
    }
    await step('index', `CREATE INDEX IF NOT EXISTS problem_reports_status_idx ON problem_reports (status, "createdAt" DESC)`);
    // Remember which columns REALLY exist now (an ALTER can be refused, e.g. table owned by another DB role) so the INSERT never names a missing one.
    try {
      const [cols2] = await sequelize.query(`SELECT a.attname AS column_name FROM pg_attribute a WHERE a.attrelid = to_regclass('problem_reports') AND a.attnum > 0 AND NOT a.attisdropped`);
      _prCols = new Set(cols2.map(c => c.column_name));
    } catch (_) { _prCols = have; }
    return sequelize;
  })().catch(e => { _prPromise = null; throw e; });
  return _prPromise;
}

// FIX (GET /api/admin/reports -> 500, and reporting a message -> 500): the message_reports table is created by the DDL list in
// models/index.js WITHOUT reviewedBy / reviewedAt, but the MessageReport model selects (and INSERT ... RETURNING returns) both, so
// every query failed with 'column "reviewedBy" does not exist'. Add whatever is missing, once, before the first use.
let _mrPromise = null;
async function ensureMessageReports() {
  if (_mrPromise) return _mrPromise;
  _mrPromise = (async () => {
    const { sequelize } = require('../models');
    await sequelize.query(`CREATE TABLE IF NOT EXISTS message_reports (
      id SERIAL PRIMARY KEY, "reporterId" INTEGER NOT NULL, "messageId" INTEGER NOT NULL, "chatId" INTEGER,
      reason VARCHAR(50) NOT NULL DEFAULT 'other', details TEXT, status VARCHAR(20) NOT NULL DEFAULT 'pending',
      "reviewedBy" INTEGER, "reviewedAt" TIMESTAMPTZ,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(), "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE("reporterId","messageId"))`).catch(() => {});
    const [cols] = await sequelize.query(`SELECT column_name FROM information_schema.columns WHERE table_name='message_reports' AND table_schema=current_schema()`);
    const have = new Set(cols.map(c => c.column_name));
    for (const [name, ddl] of Object.entries({ reviewedBy: 'INTEGER', reviewedAt: 'TIMESTAMPTZ', chatId: 'INTEGER', details: 'TEXT' })) {
      if (!have.has(name)) await sequelize.query(`ALTER TABLE message_reports ADD COLUMN IF NOT EXISTS "${name}" ${ddl}`);
    }
    return true;
  })().catch(e => { _mrPromise = null; console.error('[Admin] message_reports schema repair failed:', e.message); throw e; });
  return _mrPromise;
}
// Admin screens show this text instead of a bare "Internal server error" (these routes are admin-only, so it is safe to expose).
function adminFail(res, label, e) {
  console.error('[Admin] ' + label + ' failed:', e && e.stack || e);
  return res.status(500).json({ success: false, message: label + ' failed: ' + (e && e.message || 'unknown error'), code: 'ADMIN_QUERY_FAILED' });
}
async function prNotify(userId, type, title, body, data) {
  try { await Notification.create({ userId, type, title, body, data }); } catch (_) {}
  try { require('../services/webSocketService').sendToUser(userId, 'notification:new', { type, title, body, data }); } catch (_) {}
}


// ---- Report evidence (attachments + reported-message snapshot) -------------
// Attachments must be files this app's own upload endpoint produced, so an
// admin's browser is never pointed at an arbitrary third-party URL.
function allowedEvidenceHost(req, url) {
  let u; try { u = new URL(url); } catch (_) { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  const host = u.hostname.toLowerCase();
  const own = [req.get('host'), req.get('x-forwarded-host')].filter(Boolean).map(h => String(h).split(',')[0].trim().split(':')[0].toLowerCase());
  // Uploads are addressed with RENDER_EXTERNAL_URL / BACKEND_URL when set (see routes/files.js absUrl), which can differ from the Host header.
  const envHosts = [process.env.RENDER_EXTERNAL_URL, process.env.BACKEND_URL].filter(Boolean).map(v => { try { return new URL(v).hostname.toLowerCase(); } catch (_) { return ''; } }).filter(Boolean);
  const extra = envHosts.concat(String(process.env.REPORT_ATTACHMENT_HOSTS || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean));
  return own.includes(host) || host === 'res.cloudinary.com' || host.endsWith('.cloudinary.com') || extra.includes(host);
}
function cleanEvidenceFile(req, f) {
  if (!f || typeof f !== 'object') return null;
  const url = String(f.url || '').slice(0, 1000);
  if (!url || !allowedEvidenceHost(req, url)) return null;
  const mime = String(f.mimeType || f.mime || '').slice(0, 100);
  const type = ['image','video','audio','document','file'].includes(f.type) ? f.type : (mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : 'file');
  return { url, name: String(f.name || f.originalName || 'file').slice(0, 160), mimeType: mime, type, size: Number(f.size) || 0 };
}
async function buildMessageRef(req, db, reporterId, raw) {
  const messageId = Number(raw && raw.messageId);
  if (!Number.isInteger(messageId) || messageId <= 0) return null;
  const ref = { messageId, chatId: Number(raw.chatId) || null, verified: false,
    text: String(raw.text || '').slice(0, 2000),
    media: (Array.isArray(raw.media) ? raw.media : []).slice(0, 5).map(m => cleanEvidenceFile(req, m)).filter(Boolean),
    senderId: Number(raw.senderId) || null, senderName: String(raw.senderName || '').slice(0, 80), type: String(raw.type || '').slice(0, 20), sentAt: raw.sentAt || null };
  try {
    // Server-side facts always win: only a message the reporter can actually see is "verified".
    const [rows] = await db.query(
      `SELECT m.id, m."chatId", m."senderId", m.type, m."sentAt", m."createdAt", u.username AS "senderName"
         FROM "Messages" m JOIN chat_participants cp ON cp."chatId"=m."chatId" AND cp."userId"=:reporterId
         LEFT JOIN "Users" u ON u.id=m."senderId" WHERE m.id=:messageId LIMIT 1`, { replacements: { reporterId, messageId } });
    const m = rows[0];
    if (m) { ref.verified = true; ref.chatId = m.chatId; ref.senderId = m.senderId; ref.senderName = m.senderName || ref.senderName; ref.type = m.type || ref.type; ref.sentAt = m.sentAt || m.createdAt || ref.sentAt; }
  } catch (_) {}
  return ref;
}

// Any signed-in user: submit a report from any module.
router.post('/problem-reports', asyncHandler(async (req, res) => {
  const requestId = req.id || req.requestId || null;
  try {
  const reporterId = callerId(req);
  if (!reporterId) return res.status(401).json({ success:false, message:'Authentication required' });
  const category = String(req.body?.category || 'other');
  if (!PR_CATEGORIES.includes(category)) return res.status(400).json({ success:false, message:'Invalid category' });
  const details = String(req.body?.details || '').trim().slice(0, 5000);
  if (details.length < 5) return res.status(400).json({ success:false, message:'Please describe the problem' });
  const moduleName = String(req.body?.module || 'app').slice(0, 60);
  const subject    = String(req.body?.subject || '').slice(0, 200);
  let targetUserId = Number(req.body?.targetUserId) || null;
  const targetRef    = req.body?.targetRef ? String(req.body.targetRef).slice(0, 120) : null;
  // Child-safety reports must never cause suspected CSAM to be uploaded or redistributed through the report form.
  const isChildSafetyReport = category === 'child_safety_csae';
  const attachments = isChildSafetyReport ? [] : (Array.isArray(req.body?.attachments) ? req.body.attachments : []).slice(0, 5).map(f => cleanEvidenceFile(req, f)).filter(Boolean);
  const dbEv = await ensureProblemReports();
  const messageRef = req.body?.messageRef ? await buildMessageRef(req, dbEv, reporterId, req.body.messageRef) : null;
  if (isChildSafetyReport && messageRef) messageRef.media = []; // retain message/account reference without copying media URLs into the report.
  // Reporting a message tags whoever sent it, unless the reporter picked someone else.
  if (messageRef && messageRef.verified && !targetUserId && messageRef.senderId && messageRef.senderId !== reporterId) targetUserId = messageRef.senderId;
  // Tagged user must be a real account, and nobody can report themselves.
  if (targetUserId) {
    if (targetUserId === reporterId) return res.status(400).json({ success:false, message:'You cannot report your own account' });
    const targetUser = await Users.findByPk(targetUserId, { attributes: ['id'] }).catch(() => null);
    if (!targetUser) return res.status(400).json({ success:false, message:'The tagged user could not be found' });
  }
  const db = await ensureProblemReports();
  const cols = _prCols || new Set(['reporterId','category','module','subject','details','targetUserId','targetRef','attachments','messageRef']);
  // FIX (report answered "Internal server error" and never stored): the INSERT always named attachments + messageRef. If those columns could not be
  // added to the live table, every report failed and nothing was ever saved. Evidence is now folded into the text when a column is missing, and a
  // minimal insert is the last resort, so a report is never thrown away just because of table drift.
  let storedDetails = details;
  if (!cols.has('attachments') && attachments.length) storedDetails += '\n\n[Attachments]\n' + attachments.map(a => `${a.name}: ${a.url}`).join('\n');
  if (!cols.has('messageRef') && messageRef) storedDetails += '\n\n[Reported message]\n' + JSON.stringify(messageRef);
  storedDetails = storedDetails.slice(0, 20000);
  const insertReport = async (onlyCore) => {
    const names = [], vals = [], reps = {};
    const put = (name, value, cast) => {
      if (!cols.has(name)) return;
      names.push(`"${name}"`); vals.push(cast ? `CAST(:v_${name} AS ${cast})` : `:v_${name}`); reps['v_' + name] = value;
    };
    put('reporterId', reporterId); put('category', category); put('details', storedDetails);
    if (!onlyCore) {
      put('module', moduleName); put('subject', subject); put('targetUserId', targetUserId); put('targetRef', targetRef);
      put('attachments', JSON.stringify(attachments), 'jsonb'); put('messageRef', messageRef ? JSON.stringify(messageRef) : null, 'jsonb');
    }
    const [r] = await db.query(`INSERT INTO problem_reports (${names.join(',')}) VALUES (${vals.join(',')}) RETURNING id`, { replacements: reps });
    return r[0].id;
  };
  let reportId;
  try { reportId = await insertReport(false); }
  catch (e1) {
    console.error('[Admin] problem report full insert failed, retrying with core columns only:', { code: e1?.original?.code || e1?.parent?.code, message: e1?.message });
    reportId = await insertReport(true);
  }
  const admins = await getAdminUsers();
  if (!admins.length) console.warn(`[Admin] problem report #${reportId} saved but NO admin account could be resolved - set ADMIN_EMAIL / ADMIN_USERNAME / ADMIN_USER_IDS or give an account role=admin`);
  await Promise.allSettled(admins.map(a => prNotify(a.id, 'system', isChildSafetyReport ? 'URGENT: Child safety report' : 'New problem report',
    isChildSafetyReport ? `A child-safety concern was reported in ${moduleName}. Review it promptly in the admin report inbox.` : `${category.replace(/_/g,' ')} reported in ${moduleName}.`, { reportId, category, module: moduleName, kind: 'problem_report', priority: isChildSafetyReport ? 'urgent' : 'normal' })));
  return res.status(201).json({ success:true, data:{ id: reportId } });
  } catch (error) {
    console.error('[Admin] problem report submission failed', {
      requestId, reporterId: callerId(req), name: error?.name, pgCode: error?.original?.code || error?.parent?.code, message: error?.message, stack: error?.stack
    });
    return res.status(500).json({
      success:false,
      message:'We could not save your report right now. Please try again in a moment.',
      code:'REPORT_STORE_FAILED',
      requestId
    });
  }
}));

// Reporter: see own reports and outcomes.
router.get('/problem-reports/mine', asyncHandler(async (req, res) => {
  const reporterId = callerId(req);
  if (!reporterId) return res.status(401).json({ success:false, message:'Authentication required' });
  const db = await ensureProblemReports();
  const [rows] = await db.query(`SELECT id,category,module,subject,status,"actionTaken","adminNote","createdAt" FROM problem_reports WHERE "reporterId"=:reporterId ORDER BY "createdAt" DESC LIMIT 50`, { replacements:{ reporterId } });
  return res.json({ success:true, data: rows });
}));

// Admin: inbox with filters.
router.get('/problem-reports', asyncHandler(async (req, res) => {
  if (!(await isAdmin(req))) return res.status(403).json({ success:false, message:'Admin access required' });
  try {
    const db = await ensureProblemReports();
    const where = []; const replacements = { limit: Math.min(Number(req.query.limit) || 100, 300) };
    if (['pending','reviewed','actioned','dismissed'].includes(String(req.query.status))) { where.push('r.status=:status'); replacements.status = String(req.query.status); }
    if (PR_CATEGORIES.includes(String(req.query.category))) { where.push('r.category=:category'); replacements.category = String(req.query.category); }
    const [rows] = await db.query(
      `SELECT r.* FROM problem_reports r ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY CASE WHEN r.category='child_safety_csae' AND r.status='pending' THEN 0 WHEN r.category='child_safety_csae' THEN 1 ELSE 2 END, r."createdAt" DESC LIMIT :limit`, { replacements });
    // Names are looked up separately: the old LEFT JOIN on "Users" failed outright if problem_reports."reporterId"/"targetUserId"
    // had a different type than "Users".id, which made every status tab return 500.
    const ids = [...new Set(rows.flatMap(r => [Number(r.reporterId), Number(r.targetUserId)]).filter(n => Number.isInteger(n) && n > 0))];
    const names = {};
    if (ids.length) {
      try { (await Users.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'username'] })).forEach(u => { names[u.id] = u.username; }); }
      catch (e) { console.warn('[Admin] problem-reports name lookup failed:', e.message); }
    }
    return res.json({ success:true, data: rows.map(r => ({ ...r, reporterName: names[r.reporterId] || null, targetName: names[r.targetUserId] || null })) });
  } catch (e) { return adminFail(res, 'Loading problem reports', e); }
}));

// Admin: act on a report. action = warn | suspend | remove | dismiss | respond
router.patch('/problem-reports/:id', asyncHandler(async (req, res) => {
  const adminId = callerId(req);
  if (!(await isAdmin(req))) return res.status(403).json({ success:false, message:'Admin access required' });
  const action = String(req.body?.action || '');
  if (!['warn','suspend','remove','dismiss','respond','remove_message'].includes(action)) return res.status(400).json({ success:false, message:'Invalid action' });
  const note = String(req.body?.message || '').slice(0, 2000);
  const prId = Number(req.params.id);
  if (!Number.isInteger(prId) || prId < 1) return res.status(404).json({ success:false, message:'Report not found' });
  const db = await ensureProblemReports();
  const [reportRows] = await db.query(`SELECT * FROM problem_reports WHERE id=:id`, { replacements:{ id:prId } });
  const report = reportRows[0];
  if (!report) return res.status(404).json({ success:false, message:'Report not found' });

  const targetId = report.targetUserId;
  if (['warn','suspend','remove'].includes(action) && !targetId)
    return res.status(400).json({ success:false, message:'This report has no target user' });
  if (targetId && targetId === adminId) return res.status(400).json({ success:false, message:'You cannot act on your own account' });

  if (action === 'remove_message') {
    const ref = report.messageRef;
    if (!ref || !ref.verified || !ref.messageId) return res.status(400).json({ success:false, message:'This report has no verified message to remove' });
    const [mrows] = await db.query(`SELECT id,"chatId" FROM "Messages" WHERE id=:id LIMIT 1`, { replacements:{ id: ref.messageId } });
    if (!mrows[0]) return res.status(404).json({ success:false, message:'Message no longer exists' });
    await db.query(`UPDATE "Messages" SET "isDeleted"=true,"deletedAt"=NOW(),"deletedBy"=:adminId,"updatedAt"=NOW() WHERE id=:id`, { replacements:{ id: ref.messageId, adminId } });
    try { await require('../services/webSocketService').broadcastToChatFull(mrows[0].chatId, 'message:deleted', { messageId: ref.messageId, chatId: mrows[0].chatId, deletedBy: adminId, deleteForEveryone: true, deletedFor: null }); } catch (_) {}
  }
  if (action === 'warn') {
    await prNotify(targetId, 'warning', 'Warning from the moderation team', note || 'Your recent activity broke our community rules. Further violations may lead to suspension.', { reportId: report.id });
  } else if (action === 'suspend' || action === 'remove') {
    await Users.update({ isActive: false }, { where: { id: targetId } });
    if (action === 'remove') {
      // Also take down everything they have listed in the marketplace.
      try { const { Tool } = require('../models'); await Tool.update({ status:'deleted', available:false }, { where:{ sellerId: targetId } }); } catch (_) {}
    }
    try { require('../services/webSocketService').sendToUser(targetId, 'account:suspended', { reason: note || 'Policy violation' }); } catch (_) {}
  }
  const status = action === 'dismiss' ? 'dismissed' : (action === 'respond' ? 'reviewed' : 'actioned');
  await db.query(`UPDATE problem_reports SET status=:status,"actionTaken"=:action,"adminNote"=:note,"handledBy"=:adminId,"handledAt"=NOW(),"updatedAt"=NOW() WHERE id=:id`,
    { replacements:{ status, action, note, adminId, id: report.id } });
  // Tell the reporter what happened (never reveals details about the other user).
  const outcome = { remove_message:'We removed the reported message.', warn:'We issued a warning.', suspend:'We took action on the account.', remove:'We removed the account.', dismiss:'We reviewed it and found no violation.', respond:'' }[action];
  await prNotify(report.reporterId, 'info', 'Update on your report', `${outcome} ${action==='respond' ? note : ''}`.trim(), { reportId: report.id });
  return res.json({ success:true, data:{ id: report.id, status, action } });
}));

// ── Reported people and reported Status posts ────────────────────────────────
// These were saved (user_reports / StatusReports) but no screen or endpoint ever read them.
const UserReport = lazyModel('UserReport');
const StatusReport = lazyModel('StatusReport');
const Status = lazyModel('Status');

async function notifyAdmins(title, body, data) {
  const admins = await getAdminUsers();
  await Promise.allSettled(admins.map(a => Notification.create({ userId: a.id, type: 'system', title, body, data, priority: 'high', icon: 'flag' })));
}

async function usernames(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return {};
  const rows = await Users.findAll({ where: { id: { [Op.in]: unique } }, attributes: ['id', 'username'] });
  return Object.fromEntries(rows.map(u => [u.id, u.username]));
}

async function requireAdmin(req, res) {
  if (await isAdmin(req)) return true;
  res.status(403).json({ success: false, message: 'Admin access required' });
  return false;
}

router.get('/user-reports', asyncHandler(async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  const status = ['pending', 'reviewed', 'actioned', 'dismissed'].includes(String(req.query.status)) ? String(req.query.status) : 'pending';
  const rows = await UserReport.findAll({ where: { status }, order: [['createdAt', 'DESC']], limit: 100 });
  const names = await usernames(rows.flatMap(r => [r.reporterId, r.reportedUserId]));
  res.json({ success: true, data: rows.map(r => ({
    id: r.id, reason: r.reason, details: r.details, status: r.status, createdAt: r.createdAt,
    reporterId: r.reporterId, reporterName: names[r.reporterId] || null,
    reportedUserId: r.reportedUserId, reportedName: names[r.reportedUserId] || null,
  })) });
}));

async function suspendUser(userId) {
  const user = await Users.findByPk(userId);
  if (!user) return { code: 404, message: 'User not found' };
  if (['admin', 'superadmin', 'administrator'].includes(String(user.role || '').toLowerCase()) || envAdminMatch(user) || configuredAdminIds().includes(Number(user.id))) {
    return { code: 409, message: 'Admin accounts cannot be suspended from a report' };
  }
  await user.update({ isBanned: true });
  await require('../services/tokenService').revokeAllUserTokens(user.id);
  try {
    const ws = require('../services/webSocketService');
    for (const sid of Array.from((ws.onlineUsers && ws.onlineUsers.get(Number(user.id))) || [])) {
      ws.io?.sockets?.sockets?.get(sid)?.disconnect(true);
    }
  } catch (e) { console.warn('[Admin] socket disconnect failed:', e.message); }
  return null;
}

router.patch('/user-reports/:id', asyncHandler(async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  const action = String(req.body?.action || '');
  if (!['suspend', 'unsuspend', 'dismiss'].includes(action)) return res.status(400).json({ success: false, message: 'action must be suspend, unsuspend or dismiss' });
  const id = Number(req.params.id);
  const report = Number.isInteger(id) && id > 0 ? await UserReport.findByPk(id) : null;
  if (!report) return res.status(404).json({ success: false, message: 'Report not found' });
  if (action === 'suspend') {
    const failed = await suspendUser(report.reportedUserId);
    if (failed) return res.status(failed.code).json({ success: false, message: failed.message });
  }
  if (action === 'unsuspend') {
    const user = await Users.findByPk(report.reportedUserId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    await user.update({ isBanned: false });
  }
  await report.update({ status: { suspend: 'actioned', unsuspend: 'reviewed', dismiss: 'dismissed' }[action], reviewedBy: callerId(req), reviewedAt: new Date() });
  res.json({ success: true });
}));

router.get('/status-reports', asyncHandler(async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  const rows = await StatusReport.findAll({ order: [['createdAt', 'DESC']], limit: 100 });
  const ids = [...new Set(rows.map(r => r.statusId))];
  const posts = ids.length ? await Status.findAll({ where: { id: { [Op.in]: ids } } }) : [];
  const byId = Object.fromEntries(posts.map(p => [p.id, p]));
  const names = await usernames([...rows.map(r => r.reporterId), ...posts.map(p => p.userId)]);
  res.json({ success: true, data: rows.map(r => {
    const p = byId[r.statusId];
    return {
      id: r.id, reason: r.reason, details: r.details, createdAt: r.createdAt, statusId: r.statusId,
      reporterName: names[r.reporterId] || null, ownerName: p ? names[p.userId] || null : null,
      content: p?.content || null, mediaUrl: p?.mediaUrl || null, removed: !p || !p.isActive,
    };
  }) });
}));

router.patch('/status-reports/:id', asyncHandler(async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  const action = String(req.body?.action || '');
  if (!['remove', 'dismiss'].includes(action)) return res.status(400).json({ success: false, message: 'action must be remove or dismiss' });
  const id = Number(req.params.id);
  const report = Number.isInteger(id) && id > 0 ? await StatusReport.findByPk(id) : null;
  if (!report) return res.status(404).json({ success: false, message: 'Report not found' });
  if (action === 'remove') {
    const post = await Status.findByPk(report.statusId);
    if (post) await post.update({ isActive: false, expiresAt: new Date() });
    await StatusReport.destroy({ where: { statusId: report.statusId } });
  } else {
    await report.destroy();
  }
  console.log(`[Admin] status report ${id} (status ${report.statusId}): ${action} by ${callerId(req)}`);
  res.json({ success: true });
}));

// ── Members reported inside groups ───────────────────────────────────────────
// Group admins could review these, but the platform admin could not - so a report about a group's own
// owner or admin was never acted on.
router.get('/group-reports', asyncHandler(async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  const status = ['pending', 'reviewed', 'actioned', 'dismissed'].includes(String(req.query.status)) ? String(req.query.status) : 'pending';
  const [rows] = await db.sequelize.query(
    `SELECT "id","groupId","reporterId","reportedUserId","reason","details","status","createdAt"
       FROM "GroupReports" WHERE "status" = :status ORDER BY "createdAt" DESC LIMIT 100`,
    { replacements: { status } }
  );
  const names = await usernames(rows.flatMap(r => [r.reporterId, r.reportedUserId]));
  res.json({ success: true, data: rows.map(r => ({
    ...r, reporterName: names[r.reporterId] || null, reportedName: names[r.reportedUserId] || null,
  })) });
}));

router.patch('/group-reports/:id', asyncHandler(async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  const action = String(req.body?.action || '');
  if (!['suspend', 'unsuspend', 'dismiss'].includes(action)) return res.status(400).json({ success: false, message: 'action must be suspend, unsuspend or dismiss' });
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ success: false, message: 'Report not found' });
  const [rows] = await db.sequelize.query('SELECT "reportedUserId" FROM "GroupReports" WHERE "id" = :id', { replacements: { id } });
  if (!rows.length) return res.status(404).json({ success: false, message: 'Report not found' });
  const target = rows[0].reportedUserId;
  if (action !== 'dismiss' && !target) return res.status(409).json({ success: false, message: 'This old report does not record who was reported' });
  if (action === 'suspend') {
    const failed = await suspendUser(target);
    if (failed) return res.status(failed.code).json({ success: false, message: failed.message });
  }
  if (action === 'unsuspend') {
    const user = await Users.findByPk(target);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    await user.update({ isBanned: false });
  }
  await db.sequelize.query(
    'UPDATE "GroupReports" SET "status" = :status, "reviewedBy" = :by, "reviewedAt" = NOW(), "updatedAt" = NOW() WHERE "id" = :id',
    { replacements: { status: { suspend: 'actioned', unsuspend: 'reviewed', dismiss: 'dismissed' }[action], by: callerId(req), id } }
  );
  res.json({ success: true });
}));

router.notifyAdmins = notifyAdmins;

module.exports = router;
