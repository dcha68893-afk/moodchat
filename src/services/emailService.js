'use strict';
/**
 * emailService.js — NECPRA transactional email.
 *
 * Transport (first one configured wins):
 *   1. Brevo HTTPS API  (BREVO_API_KEY)                 — works on Render's free plan
 *   2. SMTP             (SMTP_HOST/SMTP_USER/SMTP_PASS) — Render FREE web services block ports 25/465/587
 *   3. neither          — the email is only logged; nothing else in the app is affected
 *
 * Delivery: every email is first written to the "email_outbox" table, sent at once, and retried with
 * back-off if the provider is unreachable. Brevo's webhook (see webhookHandler) then records
 * delivered / bounced. The message body is erased as soon as it has been handed to the provider.
 *
 * Env: BREVO_API_KEY, EMAIL_FROM, EMAIL_REPLY_TO, BREVO_WEBHOOK_SECRET, FRONTEND_URL,
 *      EMAIL_DAILY_LIMIT (default 300, the Brevo free allowance).
 */
const crypto = require('crypto');

const BREVO_URL = () => process.env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email';
const RETRY_SECONDS = [60, 300, 1800, 7200, 21600];       // then give up
const HIGH_PRIORITY = ['reset', 'verify', 'security'];     // never held back by the daily allowance
const RESERVED_FOR_SECURITY = 100;                        // daily sends kept free for HIGH_PRIORITY
const KEEP_DAYS = 90;

/* ───────────── configuration ───────────── */
function frontendUrl() {
    const raw = String(process.env.FRONTEND_URL || '').split(',')[0].trim().replace(/\/+$/, '');
    return /^https?:\/\//i.test(raw) ? raw : 'https://necpra.co.ke';
}
function parseAddress(value) {
    const s = String(value || '').trim();
    const m = s.match(/^\s*"?([^"<]*)"?\s*<([^<>]+)>\s*$/);
    if (m) return { name: m[1].trim() || 'NECPRA', email: m[2].trim() };
    return { name: 'NECPRA', email: s };
}
const sender = () => parseAddress(process.env.EMAIL_FROM || 'NECPRA <noreply@necpra.co.ke>');
const smtpConfigured = () => !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
const provider = () => (process.env.BREVO_API_KEY ? 'brevo' : smtpConfigured() ? 'smtp' : null);
const isConfigured = () => provider() !== null;

/* ───────────── transports ───────────── */
class SendError extends Error {
    constructor(message, { permanent = false, quota = false } = {}) { super(message); this.permanent = permanent; this.quota = quota; }
}

async function viaBrevo(msg) {
    const body = {
        sender: sender(),
        to: [{ email: msg.to }],
        subject: msg.subject,
        htmlContent: msg.html,
        textContent: msg.text,
    };
    if (process.env.EMAIL_REPLY_TO) body.replyTo = parseAddress(process.env.EMAIL_REPLY_TO);
    let res;
    try {
        res = await fetch(BREVO_URL(), {
            method: 'POST',
            headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000),
        });
    } catch (e) { throw new SendError('network: ' + e.message); }
    const data = await res.json().catch(() => ({}));
    if (res.ok) return { messageId: data.messageId || null };
    const why = `brevo ${res.status} ${data.code || ''} ${data.message || ''}`.trim();
    if (res.status === 429 || res.status === 402 || data.code === 'not_enough_credits') throw new SendError(why, { quota: true });
    // 400 = this message can never be accepted. Anything else (bad key, unverified sender, 5xx) can be fixed, so retry.
    throw new SendError(why, { permanent: res.status === 400 });
}

let _smtp = null;
async function viaSmtp(msg) {
    if (!_smtp) {
        const port = parseInt(process.env.SMTP_PORT || '587', 10);
        _smtp = require('nodemailer').createTransport({
            host: process.env.SMTP_HOST, port, secure: port === 465,
            auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
            // Verify the mail server's certificate. Set SMTP_ALLOW_SELF_SIGNED=true only for a private test server.
            tls: { rejectUnauthorized: process.env.SMTP_ALLOW_SELF_SIGNED !== 'true' },
            connectionTimeout: 15000, socketTimeout: 20000,
        });
    }
    const from = sender();
    try {
        const info = await _smtp.sendMail({
            from: `${from.name} <${from.email}>`, to: msg.to, subject: msg.subject, html: msg.html, text: msg.text,
            ...(process.env.EMAIL_REPLY_TO ? { replyTo: process.env.EMAIL_REPLY_TO } : {}),
        });
        return { messageId: info.messageId || null };
    } catch (e) { throw new SendError('smtp: ' + e.message, { permanent: e.responseCode >= 550 && e.responseCode < 560 }); }
}

const transmit = (msg) => (provider() === 'brevo' ? viaBrevo(msg) : viaSmtp(msg));
const normaliseId = (id) => (id ? String(id).replace(/^<|>$/g, '').slice(0, 255) : null);

/* ───────────── outbox ───────────── */
function sequelize() {
    const db = require('../models');
    return db.sequelize || db;
}
async function query(sql, replacements = {}) {
    const [rows] = await sequelize().query(sql, { replacements });
    return rows;
}

let _schema = null;
function ensureSchema() {
    if (!_schema) {
        _schema = (async () => {
            await query(`CREATE TABLE IF NOT EXISTS email_outbox(
                id BIGSERIAL PRIMARY KEY, user_id INTEGER, to_email VARCHAR(254) NOT NULL, category VARCHAR(24) NOT NULL,
                subject VARCHAR(255) NOT NULL, html TEXT, text_body TEXT, dedupe_key VARCHAR(200),
                status VARCHAR(16) NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
                next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), expires_at TIMESTAMPTZ,
                provider VARCHAR(16), provider_message_id VARCHAR(255), last_error VARCHAR(500),
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), sent_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
            await query('CREATE UNIQUE INDEX IF NOT EXISTS email_outbox_dedupe_uq ON email_outbox(dedupe_key) WHERE dedupe_key IS NOT NULL');
            await query('CREATE INDEX IF NOT EXISTS email_outbox_due_idx ON email_outbox(status, next_attempt_at)');
            await query('CREATE INDEX IF NOT EXISTS email_outbox_msgid_idx ON email_outbox(provider_message_id)');
        })().catch((e) => { _schema = null; throw e; });
    }
    return _schema;
}

const stripHtml = (html) => String(html)
    .replace(/<(style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2: $1')
    .replace(/<\/(p|div|tr|h\d)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<\/td>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

/**
 * Queue one email and try to send it now. Never throws.
 * opts: { category, userId, dedupeKey, expiresInSeconds }
 */
async function send(to, subject, html, opts = {}) {
    const address = String(to || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) return { queued: false, reason: 'NO_ADDRESS' };
    const subj = String(subject).replace(/[\r\n]+/g, ' ').slice(0, 250);
    if (!isConfigured()) {
        console.log(`[Email] (unconfigured) SUBJ:${subj}`);
        return { queued: false, reason: 'EMAIL_NOT_CONFIGURED' };
    }
    const msg = { to: address, subject: subj, html, text: stripHtml(html) };
    let row;
    try {
        await ensureSchema();
        const rows = await query(
            `INSERT INTO email_outbox(user_id,to_email,category,subject,html,text_body,dedupe_key,expires_at)
             VALUES(:user,:to,:category,:subject,:html,:text,:dedupe,
                    CASE WHEN CAST(:ttl AS INTEGER) IS NULL THEN NULL ELSE NOW() + CAST(:ttl AS INTEGER) * INTERVAL '1 second' END)
             ON CONFLICT DO NOTHING RETURNING id`,
            {
                user: Number(opts.userId) || null, to: address, category: opts.category || 'general', subject: subj,
                html: msg.html, text: msg.text, dedupe: opts.dedupeKey ? String(opts.dedupeKey).slice(0, 200) : null,
                ttl: opts.expiresInSeconds || null,
            });
        if (!rows.length) return { queued: false, reason: 'DUPLICATE' };
        row = rows[0];
    } catch (e) {
        // No database: send once without tracking rather than lose a security email.
        console.error('[Email] outbox unavailable:', e.message);
        try { const r = await transmit(msg); return { queued: true, messageId: r.messageId }; }
        catch (err) { console.error('[Email] send failed:', err.message); return { queued: false, error: err.message }; }
    }
    processQueue().catch((e) => console.error('[Email] queue:', e.message));
    return { queued: true, id: Number(row.id) };
}

async function sentToday() {
    const [r] = await query("SELECT COUNT(*)::int AS n FROM email_outbox WHERE sent_at > NOW() - INTERVAL '24 hours'");
    return Number(r.n);
}

async function deliver(row, usedToday) {
    const done = (sql, extra = {}) => query(`UPDATE email_outbox SET ${sql}, updated_at=NOW() WHERE id=:id`, { id: row.id, ...extra });
    if (row.expires_at && new Date(row.expires_at) <= new Date()) {
        return done("status='expired', html=NULL, text_body=NULL");
    }
    const limit = Number(process.env.EMAIL_DAILY_LIMIT) || 300;
    if (!HIGH_PRIORITY.includes(row.category) && usedToday >= Math.max(1, limit - RESERVED_FOR_SECURITY)) {
        return done("status='queued', attempts=attempts-1, next_attempt_at=NOW() + INTERVAL '3 hours', last_error='held back: daily allowance'");
    }
    try {
        const r = await transmit({ to: row.to_email, subject: row.subject, html: row.html, text: row.text_body });
        await done("status='sent', sent_at=NOW(), html=NULL, text_body=NULL, last_error=NULL, provider=:provider, provider_message_id=:mid",
            { provider: provider(), mid: normaliseId(r.messageId) });
    } catch (e) {
        const error = String(e.message || e).slice(0, 500);
        console.error(`[Email] attempt ${row.attempts} failed for outbox ${row.id}: ${error}`);
        if (e.quota) return done("status='queued', attempts=attempts-1, next_attempt_at=NOW() + INTERVAL '1 hour', last_error=:error", { error });
        const wait = RETRY_SECONDS[row.attempts - 1];
        if (e.permanent || !wait) return done("status='failed', html=NULL, text_body=NULL, last_error=:error", { error });
        await done("status='queued', next_attempt_at=NOW() + CAST(:wait AS INTEGER) * INTERVAL '1 second', last_error=:error", { wait, error });
    }
}

let _running = null, _again = false;
/** Send everything that is due. Safe to call from several instances at once (rows are claimed with SKIP LOCKED). */
function processQueue() {
    if (_running) { _again = true; return _running; }
    _running = (async () => {
        if (!isConfigured()) return;
        await ensureSchema();
        do {
            _again = false;
            for (;;) {
                const rows = await query(
                    `UPDATE email_outbox SET status='sending', attempts=attempts+1, updated_at=NOW()
                     WHERE id IN (SELECT id FROM email_outbox
                                  WHERE (status='queued' AND next_attempt_at <= NOW())
                                     OR (status='sending' AND updated_at < NOW() - INTERVAL '5 minutes')
                                  ORDER BY CASE WHEN category IN ('reset','verify','security') THEN 0 ELSE 1 END, id
                                  LIMIT 10 FOR UPDATE SKIP LOCKED)
                     RETURNING *`);
                if (!rows.length) break;
                let used = await sentToday();
                for (const row of rows) { await deliver(row, used); used += 1; }
            }
        } while (_again);
    })().finally(() => { _running = null; });
    return _running;
}

let _timers = null;
function startWorker() {
    if (_timers) return;
    if (!isConfigured()) console.warn('[Email] Not configured: set BREVO_API_KEY and EMAIL_FROM to send email.');
    const tick = () => processQueue().catch((e) => console.warn('[Email] queue:', e.message));
    const purge = () => isConfigured() && ensureSchema()
        .then(() => query(`DELETE FROM email_outbox WHERE created_at < NOW() - INTERVAL '${KEEP_DAYS} days'`))
        .catch((e) => console.warn('[Email] purge:', e.message));
    _timers = [setInterval(tick, 30000), setInterval(purge, 24 * 3600 * 1000)];
    _timers.forEach((t) => t.unref && t.unref());
    tick(); purge();
}

/* ───────────── delivery reports (Brevo webhook) ───────────── */
const WEBHOOK_STATUS = {
    delivered: 'delivered', hard_bounce: 'bounced', soft_bounce: 'soft_bounce', blocked: 'blocked',
    invalid_email: 'bounced', error: 'failed', spam: 'spam', deferred: 'deferred',
};
function secretMatches(given) {
    const a = Buffer.from(String(given || ''));
    const b = Buffer.from(String(process.env.BREVO_WEBHOOK_SECRET || ''));
    return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}
/** POST /api/email/webhook — authenticated by "Authorization: Bearer <BREVO_WEBHOOK_SECRET>". */
async function webhookHandler(req, res) {
    const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!secretMatches(bearer)) return res.status(401).json({ success: false, message: 'Unauthorized' });
    try {
        await ensureSchema();
        const events = Array.isArray(req.body) ? req.body : [req.body || {}];
        for (const ev of events.slice(0, 100)) {
            const status = WEBHOOK_STATUS[ev.event];
            const mid = normaliseId(ev['message-id']);
            if (!status || !mid) continue;
            // A late "deferred"/"soft_bounce" must not overwrite a final "delivered".
            await query(`UPDATE email_outbox SET status=:status, last_error=:reason, updated_at=NOW()
                         WHERE provider_message_id=:mid AND NOT (status='delivered' AND :status IN ('deferred','soft_bounce'))`,
            { status, mid, reason: ev.reason ? String(ev.reason).slice(0, 500) : null });
        }
        return res.json({ success: true });
    } catch (e) {
        console.error('[Email] webhook:', e.message);
        return res.status(500).json({ success: false });
    }
}

/* ───────────── NECPRA template ───────────── */
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (amount, currency = 'KES') => `${esc(currency)} ${Number(amount || 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (d) => new Date(d || Date.now()).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'short' }) + ' (EAT)';
const P = (t) => `<p style="margin:0 0 14px">${t}</p>`;
const button = (url, label) => `<p style="margin:20px 0"><a href="${esc(url)}" style="display:inline-block;background:#1a73e8;color:#ffffff;padding:13px 28px;border-radius:8px;text-decoration:none;font-weight:700">${esc(label)}</a></p>`;
const table = (rows) => `<table role="presentation" width="100%" style="border-collapse:collapse;margin:0 0 16px">${rows.filter(Boolean).map(([k, v]) =>
    `<tr><td style="padding:7px 0;border-bottom:1px solid #eef2f7;color:#6b7280">${esc(k)}</td><td style="padding:7px 0;border-bottom:1px solid #eef2f7;text-align:right;font-weight:700;color:#111827">${esc(v)}</td></tr>`).join('')}</table>`;

// Inline styles only: several mail apps drop <style> blocks.
function _wrap(title, body) {
    const home = frontendUrl();
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#f3f6fb;font-family:Arial,Helvetica,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:20px 12px">
<div style="background:#1a73e8;border-radius:12px 12px 0 0;padding:18px 24px">
<img src="${esc(home)}/icons/necpra-192.png" width="36" height="36" alt="" style="vertical-align:middle;border-radius:8px;margin-right:10px">
<span style="vertical-align:middle;color:#ffffff;font-size:20px;font-weight:700;letter-spacing:1px">NECPRA</span></div>
<div style="background:#ffffff;padding:26px 24px;color:#374151;font-size:15px;line-height:1.6">
<h2 style="margin:0 0 16px;color:#111827;font-size:20px">${esc(title)}</h2>${body}</div>
<div style="background:#ffffff;border-top:1px solid #eef2f7;border-radius:0 0 12px 12px;padding:14px 24px;color:#9ca3af;font-size:12px">
NECPRA &middot; <a href="${esc(home)}" style="color:#9ca3af">${esc(home.replace(/^https?:\/\//, ''))}</a><br>
You received this because this address is used on a NECPRA account.</div>
</div></body></html>`;
}

/* ───────────── account and security ───────────── */
const securityFooter = () => P('If this was not you, reset your password now with "Forgot password" on the sign-in page.') + button(frontendUrl() + '/index.html', 'Open NECPRA');
const security = (to, subject, title, inner, opts = {}) => send(to, subject, _wrap(title, inner), { category: 'security', ...opts });

async function passwordResetEmail(to, { resetToken, resetUrl, userId }) {
    const link = resetUrl || `${frontendUrl()}/index.html?force=1#reset=${encodeURIComponent(resetToken)}`;
    return send(to, 'Reset your NECPRA password', _wrap('Reset your password',
        P('We received a request to reset your NECPRA password.') + button(link, 'Choose a new password') +
        P('The link works once and expires in 1 hour. If you did not ask for this, ignore this email: your password stays the same.')),
    { category: 'reset', userId, expiresInSeconds: 3600 });
}

async function verificationEmail(to, { verificationToken, verifyUrl, userId }) {
    const link = verifyUrl || `${frontendUrl()}/index.html?force=1#verify=${encodeURIComponent(verificationToken)}`;
    return send(to, 'Verify your NECPRA email', _wrap('Verify your email',
        P('Confirm that this address is yours to receive receipts, Chama updates and to recover your account.') +
        button(link, 'Verify email') + P('The link expires in 24 hours. If you did not create a NECPRA account, ignore this email.')),
    { category: 'verify', userId, expiresInSeconds: 24 * 3600 });
}

async function welcomeEmail(to, { name, userId } = {}) {
    return send(to, 'Welcome to NECPRA', _wrap('Welcome to NECPRA' + (name ? ', ' + name : ''),
        P('Your email is confirmed and your account is ready.') +
        P('Chat privately, run your Chama, share status updates and more, all in one place.') +
        button(frontendUrl() + '/index.html', 'Open NECPRA') +
        P('Tip: turn on two-step verification in Settings to protect your account.')),
    { category: 'welcome', userId, dedupeKey: userId ? 'welcome:' + userId : null });
}

async function passwordChangedAlert(to, { userId } = {}) {
    return security(to, 'Your NECPRA password was changed', 'Password changed',
        P('Your NECPRA password was changed on ' + esc(when()) + '.') + securityFooter(), { userId });
}

async function twoFactorChangedAlert(to, { enabled, userId } = {}) {
    const state = enabled ? 'turned on' : 'turned off';
    return security(to, `Two-step verification ${state}`, `Two-step verification ${state}`,
        P(`Two-step verification was ${state} on your account on ${esc(when())}.`) + securityFooter(), { userId });
}

async function emailChangedAlert(to, { newEmail, userId } = {}) {
    return security(to, 'Your NECPRA email address was changed', 'Email address changed',
        P(`The email on your NECPRA account was changed to <strong>${esc(newEmail)}</strong> on ${esc(when())}.`) +
        P('If this was not you, contact NECPRA support immediately.'), { userId });
}

async function newDeviceLoginAlert(to, { device, location, ip, time, userId }) {
    return security(to, 'New sign-in to your NECPRA account', 'New sign-in',
        P('Your account was just signed in from a device we have not seen before.') +
        table([['Device', String(device || 'Unknown').slice(0, 120)], location && ['Location', location], ['IP address', ip || 'Unknown'], ['Time', when(time)]]) +
        securityFooter(),
        // one alert per device per day, however often the app signs in
        { userId, dedupeKey: userId ? `device:${userId}:${crypto.createHash('sha1').update(String(device)).digest('hex')}:${new Date().toISOString().slice(0, 10)}` : null });
}

async function loginAttemptsAlert(to, { identifier, ip, attempts, userId }) {
    return security(to, 'Several failed sign-in attempts', 'Security alert',
        P(`There were <strong>${esc(attempts)}</strong> failed attempts to sign in to your account, so sign-in is locked for 15 minutes.`) +
        table([['Account', identifier], ['IP address', ip]]) + securityFooter(),
        { userId, dedupeKey: userId ? `lockout:${userId}:${Math.floor(Date.now() / 900000)}` : null });
}

/* ───────────── receipts and Chama (looked up by user id) ───────────── */
function userModel() {
    const db = require('../models');
    return db.Users || db.User;
}
/**
 * Money and Chama details only go to a VERIFIED address of an active account that has not
 * turned them off (Settings → Security → Email).
 */
async function sendToUser(userId, subject, title, inner, opts = {}) {
    try {
        if (!isConfigured() || !Number(userId)) return { queued: false, reason: 'SKIPPED' };
        const user = await userModel().findByPk(Number(userId), { attributes: ['id', 'email', 'isVerified', 'isActive', 'settings'] });
        if (!user || !user.email || user.isActive === false || !user.isVerified) return { queued: false, reason: 'NOT_ELIGIBLE' };
        const prefs = (user.settings && user.settings.notifications) || {};
        if (prefs.emailUpdates === false) return { queued: false, reason: 'OPTED_OUT' };
        return await send(user.email, subject, _wrap(title, inner), { ...opts, userId: user.id });
    } catch (e) {
        console.warn('[Email] could not email user', userId, e.message);
        return { queued: false, error: e.message };
    }
}

const WALLET_LABELS = {
    transfer_out: 'Money sent', transfer_in: 'Money received', withdrawal: 'Withdrawal requested',
    withdrawal_completed: 'Withdrawal completed', withdrawal_reversal: 'Withdrawal returned to your wallet',
    stk_received: 'Payment received', refund: 'Refund', order_payment: 'Order payment', admin_credit: 'Credit from NECPRA',
    goal_deposit: 'Moved to savings goal', goal_withdraw: 'Moved from savings goal', topup: 'Wallet top-up',
};
/** entry: { kind, amount, currency, direction: 'credit'|'debit', reference, description, balanceAfter, dedupeKey } */
function walletReceipt(userId, entry) {
    const label = WALLET_LABELS[entry.kind] || (entry.direction === 'debit' ? 'Wallet payment' : 'Wallet credit');
    return sendToUser(userId, `Receipt: ${label}, ${entry.currency || 'KES'} ${Number(entry.amount).toLocaleString('en-KE')}`, label,
        table([
            ['Amount', `${entry.currency || 'KES'} ${Number(entry.amount).toFixed(2)}`],
            entry.description && ['Details', entry.description],
            entry.reference && ['Reference', entry.reference],
            entry.balanceAfter != null && ['Wallet balance', `${entry.currency || 'KES'} ${Number(entry.balanceAfter).toFixed(2)}`],
            ['Date', when()],
        ]) + button(frontendUrl() + '/chat.html', 'Open NECPRA'),
        { category: 'receipt', dedupeKey: entry.dedupeKey || (entry.reference ? `wallet:${userId}:${entry.kind}:${entry.reference}` : null) });
}

/** An M-PESA payment the user made. */
function paymentReceipt(userId, { amount, currency = 'KES', description, mpesaReceipt, beneficiary, paidAt, dedupeKey }) {
    return sendToUser(userId, `Payment receipt: ${currency} ${Number(amount).toLocaleString('en-KE')}`, 'Payment received',
        table([
            ['Amount', `${currency} ${Number(amount).toFixed(2)}`],
            description && ['For', description],
            beneficiary && ['Paid to', beneficiary],
            mpesaReceipt && ['M-PESA receipt', mpesaReceipt],
            ['Date', when(paidAt)],
        ]) + button(frontendUrl() + '/chat.html', 'Open NECPRA'),
        { category: 'receipt', dedupeKey });
}

function chamaNotice(userId, { title, body, dedupeKey }) {
    return sendToUser(userId, String(title), String(title),
        P(esc(body)) + button(frontendUrl() + '/money.html', 'Open your Chama') +
        P('<span style="font-size:12px;color:#9ca3af">You can turn these emails off in Settings, under Security.</span>'),
        { category: 'chama', dedupeKey });
}

/* ───────────── marketplace ───────────── */
const shortId = (id) => String(id).slice(-9).toUpperCase();
const market = (to, subject, title, inner) => send(to, subject, _wrap(title, inner), { category: 'market' });

const orderConfirmed = (to, { orderId, items = [], total, currency = 'KES', deliveryAddress }) => {
    const addr = deliveryAddress ? [deliveryAddress.street, deliveryAddress.city].filter(Boolean).join(', ') : '';
    return market(to, `Order confirmed #${shortId(orderId)}`, 'Order confirmed',
        P(`Order <strong>#${esc(shortId(orderId))}</strong> was placed.`) +
        table([...items.map((i) => [`${i.title || 'Item'} × ${i.quantity || 1}`, money((i.price || 0) * (i.quantity || 1), currency)]), ['Total', money(total, currency)], addr && ['Deliver to', addr]]));
};
const orderShipped = (to, { orderId, trackingNumber, estimatedDelivery }) => market(to, `Your order has shipped #${shortId(orderId)}`, 'Order shipped',
    table([['Order', '#' + shortId(orderId)], trackingNumber && ['Tracking number', trackingNumber], estimatedDelivery && ['Estimated delivery', estimatedDelivery]]));
const orderDelivered = (to, { orderId, productTitle }) => market(to, `Delivered #${shortId(orderId)}`, 'Order delivered',
    table([['Order', '#' + shortId(orderId)], productTitle && ['Item', productTitle]]));
const refundApproved = (to, { orderId, amount, currency = 'KES' }) => market(to, `Refund approved #${shortId(orderId)}`, 'Refund approved',
    table([['Order', '#' + shortId(orderId)], ['Refund amount', money(amount, currency)]]));
const productApproved = (to, { productTitle }) => market(to, 'Product approved', 'Product approved',
    P(`<strong>${esc(productTitle || 'Your listing')}</strong> is now live.`));
const productRejected = (to, { productTitle, reason }) => market(to, 'Product not approved', 'Product not approved',
    table([['Product', productTitle || 'Your listing'], reason && ['Reason', reason]]));
const payoutDisburse = (to, { amount, currency = 'KES', method }) => market(to, 'Payout processed', 'Payout sent',
    table([['Amount', money(amount, currency)], ['Method', String(method || 'M-Pesa').toUpperCase()]]));
const kycApproved = (to) => market(to, 'Seller account verified', 'Seller verified', P('Your seller account is verified.'));
const kycRejected = (to, { reason }) => market(to, 'Seller verification: action required', 'Verification incomplete',
    P('Your seller verification could not be completed.') + (reason ? P('Reason: ' + esc(reason)) : ''));

module.exports = {
    send, sendToUser, processQueue, startWorker, webhookHandler, isConfigured, frontendUrl,
    welcomeEmail, verificationEmail, passwordResetEmail, passwordChangedAlert, twoFactorChangedAlert,
    emailChangedAlert, newDeviceLoginAlert, loginAttemptsAlert,
    walletReceipt, paymentReceipt, chamaNotice,
    orderConfirmed, orderShipped, orderDelivered, refundApproved, productApproved, productRejected,
    payoutDisburse, kycApproved, kycRejected,
};
