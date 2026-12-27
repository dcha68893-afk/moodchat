// =============================================================================
// routes/messages.js — Message Module REST API
// -----------------------------------------------------------------------------
// This is a thin transport layer. All domain logic (conversation resolution,
// idempotency, block enforcement, persistence, notification) lives in
// src/services/messageDeliveryService.js and directChatResolver.js — both of
// which already existed and were kept unchanged. Realtime delivery is the one
// shared step in messageBroadcast.js, also called by the socket 'message:send'
// handler in webSocketService.js. Neither pipeline is duplicated here.
//
// Auth: the global auth middleware (src/middleware/auth.js) already rejects
// unauthenticated requests to every non-public path before they reach here,
// and attaches the caller as req.user. No per-route authenticateToken call
// is needed (matches the convention already used in routes/chats.js).
// =============================================================================

'use strict';

const express = require('express');
const router = express.Router();
const asyncHandler = require('express-async-handler');
const { apiRateLimiter } = require('../middleware/rateLimiter');

router.use(apiRateLimiter);

const messageDeliveryService = require('../services/messageDeliveryService');
const { broadcastNewMessage } = require('../services/messageBroadcast');
const { isDbUnavailable } = require('../utils/dbErrors');
const { assertEncryptedContent, isEnvelope } = require('../utils/e2eEnvelope');

function getUserId(req) {
  return req.user && (req.user.userId || req.user.id);
}

function getSequelize() {
  return require('../models').sequelize;
}

function safeInt(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// ── GET /unread-counts — aggregate unread count per chat for this user ──────
router.get('/unread-counts', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const sequelize = getSequelize();
  // Driven from the user's chat memberships; each chat is then counted through the
  // Messages(chatId) index, so cost follows the user's own chats rather than the
  // whole Messages table. Measured on 400k messages / 40 chats in PostgreSQL 16:
  // 1052 ms (old JOIN form) -> 43 ms, with identical result rows.
  // DB errors are NOT swallowed: an outage must not look like "no unread messages"
  // (the global handler maps it to 503).
  const rows = await sequelize.query(
    `SELECT cp."chatId" AS "chatId", x.cnt AS "count"
     FROM chat_participants cp
     CROSS JOIN LATERAL (
       SELECT COUNT(*)::int AS cnt FROM "Messages" m
       WHERE m."chatId" = cp."chatId" AND m."senderId" != :userId AND m."isDeleted" = false
         AND NOT EXISTS (SELECT 1 FROM "ReadReceipts" rr WHERE rr."messageId" = m.id AND rr."userId" = :userId)
     ) x
     WHERE cp."userId" = :userId AND x.cnt > 0`,
    { replacements: { userId }, type: sequelize.QueryTypes.SELECT }
  );

  return res.json({ success: true, data: rows });
}));

// ── GET /resolve/:userId — find-or-create the direct chat with a user ───────
// Used when opening a chat from another module (Friends, Status, Calls, a
// notification, etc.) that only knows the target userId, not a chatId yet.
// Calls the exact same resolveOrCreateDirectChat() that sendMessage() uses
// internally (spec §6/§8 — one canonical conversation, one resolution path,
// not a second copy of this logic for the "open" case vs the "send" case).
router.get('/resolve/:userId', asyncHandler(async (req, res) => {
  const currentUserId = getUserId(req);
  if (!currentUserId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const targetUserId = safeInt(req.params.userId);
  if (!targetUserId) return res.status(400).json({ success: false, message: 'Invalid userId' });
  if (targetUserId === currentUserId) return res.status(400).json({ success: false, message: 'Cannot open a chat with yourself' });

  try {
    const chatId = await messageDeliveryService.resolveOrCreateDirectChat(currentUserId, targetUserId);
    return res.json({ success: true, data: { chatId } });
  } catch (err) {
    const status = err.status || (err.name === 'ForbiddenError' ? 403 : 500);
    return res.status(status).json({ success: false, message: err.message });
  }
}));

// ── GET /starred — list this user's starred messages ────────────────────────
router.get('/starred', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const sequelize = getSequelize();
  const rows = await sequelize.query(
    `SELECT sm."messageId", sm."chatId", sm."starredAt",
            m.content, m.type, m."senderId", m."sentAt", m.metadata,
            u.username AS "senderUsername", u.avatar AS "senderAvatar"
     FROM starred_messages sm
     JOIN "Messages" m ON m.id = sm."messageId"
     LEFT JOIN "Users" u ON u.id = m."senderId"
     WHERE sm."userId" = :userId AND m."isDeleted" = false
     ORDER BY sm."starredAt" DESC
     LIMIT 200`,
    { replacements: { userId }, type: sequelize.QueryTypes.SELECT }
  );
  return res.json({ success: true, data: rows });
}));

// ── POST / — send a message ──────────────────────────────────────────────────
// Body: { chatId?, receiverId?, content, type?, clientMessageId, replyToId? }
// One of chatId/receiverId is required (receiverId for a brand-new/pending
// conversation — messageDeliveryService resolves-or-creates the direct chat).
router.post('/', asyncHandler(async (req, res) => {
  const senderId = getUserId(req);
  if (!senderId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const { chatId, receiverId, content, type, clientMessageId, replyToId, metadata, expiresAt } = req.body || {};

  try {
    // E2E gate: refuse plaintext from any client path that skipped encryption.
    assertEncryptedContent(content);
    const { message, alreadyExisted } = await messageDeliveryService.sendMessage({
      chatId, receiverId, senderId, content, type, clientMessageId, replyToId, metadata, expiresAt,
    });

    if (!alreadyExisted) {
      // Fire-and-forget from the response's point of view — the sender
      // already has their message; delivery to others must not block the
      // sender's own ack.
      broadcastNewMessage(message, senderId).catch(err =>
        console.error('[Messages] broadcastNewMessage failed:', err.message)
      );
    }

    return res.status(alreadyExisted ? 200 : 201).json({ success: true, data: message, alreadyExisted });
  } catch (err) {
    if (isDbUnavailable(err)) {
      return res.status(503).json({ success: false, message: 'Service temporarily unavailable', code: 'DB_UNAVAILABLE' });
    }
    const status = err.status || (err.name === 'ValidationError' ? 400 : err.name === 'ForbiddenError' ? 403 : 500);
    return res.status(status).json({ success: false, message: err.message, code: err.code });
  }
}));

// ── GET /delivery-status/:messageId — durable sender-side lifecycle check
// Read ticks must survive reload: put stored ReadReceipts onto the sender's own messages.
// Readers who turned read receipts off are never revealed.
async function withReadState(sequelize, rows, userId) {
  const list = rows.map(r => (typeof r.toJSON === 'function' ? r.toJSON() : r));
  const mine = list.filter(m => Number(m.senderId) === Number(userId)).map(m => Number(m.id)).filter(Boolean);
  if (!mine.length) return list;
  const receipts = await sequelize.query(
    `SELECT r."messageId" AS id, MIN(r."readAt") AS "readAt" FROM "ReadReceipts" r JOIN "Users" u ON u.id = r."userId"
      WHERE r."messageId" IN (:mine) AND r."userId" != :userId
        AND COALESCE(u."settings"::jsonb -> 'privacy' ->> 'readReceipts', 'true') <> 'false'
      GROUP BY r."messageId"`,
    { replacements: { mine, userId }, type: sequelize.QueryTypes.SELECT }
  ).catch(err => { console.error('[messages] read state lookup failed:', err && err.message); return []; });
  const readAt = new Map(receipts.map(r => [Number(r.id), r.readAt]));
  for (const m of list) if (readAt.has(Number(m.id))) Object.assign(m, { status: 'read', isRead: true, readAt: readAt.get(Number(m.id)) });
  return list;
}

router.get('/delivery-status/:messageId', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });
  const messageId = safeInt(req.params.messageId);
  if (!messageId) return res.status(400).json({ success: false, message: 'Invalid messageId' });
  const sequelize = getSequelize();
  const [row] = await sequelize.query(
    `SELECT id, "chatId", "senderId", "receiverId", status, "sentAt", "deliveredAt"
       FROM "Messages" WHERE id = :messageId LIMIT 1`,
    { replacements: { messageId }, type: sequelize.QueryTypes.SELECT }
  );
  if (!row) return res.status(404).json({ success: false, message: 'Message not found' });
  if (Number(row.senderId) !== Number(userId) && Number(row.receiverId) !== Number(userId)) {
    return res.status(403).json({ success: false, message: 'Not a participant of this message' });
  }
  return res.json({ success: true, data: (await withReadState(sequelize, [row], userId))[0] });
}));

// ── GET /:chatId — load conversation history (cursor-paginated) ─────────────
// Query: ?before=<messageId>&limit=50 — returns messages older than `before`,
// oldest-first, so the client can prepend without re-fetching what it has.
router.get('/:chatId', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const chatId = safeInt(req.params.chatId);
  if (!chatId) return res.status(400).json({ success: false, message: 'Invalid chatId' });

  const sequelize = getSequelize();
  const [participant] = await sequelize.query(
    `SELECT "clearedAt" FROM chat_participants WHERE "chatId" = :chatId AND "userId" = :userId LIMIT 1`,
    { replacements: { chatId, userId }, type: sequelize.QueryTypes.SELECT }
  );
  if (!participant) return res.status(403).json({ success: false, message: 'Not a participant of this chat' });

  const before = safeInt(req.query.before);
  const limit = Math.min(safeInt(req.query.limit) || 50, 100);

  // ROOT-CAUSE FIX (DELETED-FOR-ME-MESSAGE-REAPPEARS-ON-RELOGIN): "delete
  // for me" (DELETE /:messageId with deleteForEveryone=false, below) has
  // always correctly recorded the deletion server-side, in
  // metadata.deletedFor — but this history query never excluded rows on
  // that basis, only on the (unrelated) global "isDeleted" flag used by
  // "delete for everyone". In the same browser/session, the message still
  // disappeared correctly because js/message-local-db.js's client-side
  // cache already had it flagged deleted, and js/message-client.js's
  // getMessages() filters those out before ever re-checking the server.
  // But on a fresh session with no local cache — a different device, a
  // cleared browser, or (as reported) a relogin where the cache doesn't
  // carry over — this query handed the "deleted for me" message straight
  // back, undoing the delete. metadata->>'deletedFor' is a JSON array of
  // userIds; ? checks containment without needing to parse it further.
  const conditions = [`m."chatId" = :chatId`, `m."isDeleted" = false`, `NOT (COALESCE(m.metadata -> 'deletedFor', '[]'::jsonb) ? :userIdStr OR COALESCE(m.metadata -> 'deletedFor', '[]'::jsonb) @> to_jsonb(:userIdInt::int))`];
  const replacements = { chatId, limit, userIdStr: String(userId), userIdInt: Number.isFinite(Number(userId)) ? Number(userId) : -1 };
  if (before) {
    conditions.push(`m.id < :before`);
    replacements.before = before;
  }
  // FIX (CLEAR-CHAT-DID-NOT-EXIST): honor this user's own "clear chat"
  // watermark (chat_participants.clearedAt) — messages from before they
  // cleared their history stay hidden from THEM only; the other
  // participant's history/unread state is untouched.
  if (participant.clearedAt) {
    conditions.push(`m."createdAt" > :clearedAt`);
    replacements.clearedAt = participant.clearedAt;
  }

  const rows = await sequelize.query(
    `SELECT m.*, u.username AS "senderUsername", u.avatar AS "senderAvatar"
     FROM "Messages" m
     LEFT JOIN "Users" u ON u.id = m."senderId"
     WHERE ${conditions.join(' AND ')}
     ORDER BY m.id DESC
     LIMIT :limit`,
    { replacements, type: sequelize.QueryTypes.SELECT }
  );

  return res.json({ success: true, data: await withReadState(sequelize, rows.reverse(), userId), hasMore: rows.length === limit });
}));

// ── GET /:chatId/sync — reconnect catch-up ───────────────────────────────────
// Query: ?sinceId=<id> or ?sinceTimestamp=<iso>. Server-authoritative
// alternative to relying on the live socket alone (spec §16, §34).
router.get('/:chatId/sync', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const chatId = safeInt(req.params.chatId);
  if (!chatId) return res.status(400).json({ success: false, message: 'Invalid chatId' });

  try {
    const messages = await messageDeliveryService.getMissedMessages(userId, chatId, {
      sinceId: safeInt(req.query.sinceId),
      sinceTimestamp: req.query.sinceTimestamp || null,
      limit: safeInt(req.query.limit) || 100,
    });
    return res.json({ success: true, data: await withReadState(getSequelize(), messages, userId) });
  } catch (err) {
    if (isDbUnavailable(err)) {
      res.set('Retry-After', '5');
      return res.status(503).json({ success: false, message: 'Service temporarily unavailable', code: 'DB_UNAVAILABLE' });
    }
    const status = err.status || (err.name === 'ValidationError' ? 400 : 500);
    return res.status(status).json({ success: false, message: err.message });
  }
}));

// ── POST /:messageId/delivered ───────────────────────────────────────────────
router.post('/:messageId/delivered', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const messageId = safeInt(req.params.messageId);
  if (!messageId) return res.status(400).json({ success: false, message: 'Invalid messageId' });

  await messageDeliveryService.markDelivered(messageId, userId);
  return res.json({ success: true });
}));

// ── POST /read — batch mark-as-read ──────────────────────────────────────────
// Body: { messageIds: number[] }
// Writes ReadReceipts — the table getUnreadCountForChat/GET /unread-counts
// actually reads from (Messages.isRead is legacy/unread by anything; see
// messageDeliveryService.js's own UNREAD-COUNT-DUAL-SYSTEM comment). This is
// the same write the socket's existing 'mark_as_read' handler does, so REST
// and socket agree on one canonical read-state table.
router.post('/read', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const { messageIds, chatId, silent } = req.body || {};
  const sequelize = getSequelize();
  let ids = Array.isArray(messageIds) ? messageIds.map(Number).filter(Boolean) : [];
  // WhatsApp-style: opening a chat marks EVERYTHING unread in it as read, not just
  // the messages that happened to be loaded. Without this the chat-list badge kept
  // counting every message received since the last receipt.
  if (ids.length === 0 && chatId) {
    const rows = await sequelize.query(
      `SELECT m.id FROM "Messages" m
         JOIN chat_participants cp ON cp."chatId" = m."chatId" AND cp."userId" = :userId
         LEFT JOIN "ReadReceipts" rr ON rr."messageId" = m.id AND rr."userId" = :userId
        WHERE m."chatId" = :chatId AND m."senderId" != :userId AND m."isDeleted" = false AND rr.id IS NULL`,
      { replacements: { chatId: Number(chatId), userId }, type: sequelize.QueryTypes.SELECT }
    ).catch((err) => { console.error('[messages/read] unread lookup failed:', err && err.message); return null; });
    // A failed lookup is NOT "nothing to mark": answering success here left the unread badge on the server forever while the
    // app believed the chat had been read. Report the failure so the client keeps its read marker and asks again.
    if (rows === null) return res.status(500).json({ success: false, message: 'Could not mark chat as read' });
    ids = rows.map(r => r.id);
    if (ids.length === 0) return res.json({ success: true, marked: 0 });
  }
  if (ids.length === 0) {
    return res.status(400).json({ success: false, message: 'messageIds array or chatId is required' });
  }

  // ON CONFLICT needs the unique (messageId,userId) index; a database created before that index existed rejects the whole
  // statement, and the old `.catch(() => {})` hid it - so nothing was ever recorded as read there. Try the fast form, then fall
  // back to a form that does not depend on the index, and only report success when one of them really wrote.
  let receiptsWritten = false;
  try {
    await sequelize.query(
      `INSERT INTO "ReadReceipts" ("messageId","userId","readAt","createdAt","updatedAt")
       SELECT unnest(ARRAY[:ids]::int[]), :userId, NOW(), NOW(), NOW()
       ON CONFLICT ("messageId","userId") DO NOTHING`,
      { replacements: { ids, userId }, type: sequelize.QueryTypes.INSERT }
    );
    receiptsWritten = true;
  } catch (err) {
    console.error('[messages/read] ON CONFLICT insert failed, retrying without it:', err && err.message);
    try {
      await sequelize.query(
        `INSERT INTO "ReadReceipts" ("messageId","userId","readAt","createdAt","updatedAt")
         SELECT x, :userId, NOW(), NOW(), NOW() FROM unnest(ARRAY[:ids]::int[]) AS x
          WHERE NOT EXISTS (SELECT 1 FROM "ReadReceipts" r WHERE r."messageId" = x AND r."userId" = :userId)`,
        { replacements: { ids, userId }, type: sequelize.QueryTypes.INSERT }
      );
      receiptsWritten = true;
    } catch (err2) {
      console.error('[messages/read] read receipts could not be written:', err2 && err2.message);
    }
  }
  if (!receiptsWritten) return res.status(500).json({ success: false, message: 'Could not save read state' });

  // Tell the sender(s) their message(s) were read, over the live socket if
  // connected — same generic transport every other realtime event here uses.
  // `silent` = reader has read-receipts off: counts as read for THEIR badge, sender not told.
  if (!silent) try {
    const wsService = require('../services/webSocketService');
    const senderRows = await sequelize.query(
      `SELECT DISTINCT "senderId", "chatId" FROM "Messages" WHERE id = ANY(:ids::int[]) AND "senderId" != :userId`,
      { replacements: { ids, userId }, type: sequelize.QueryTypes.SELECT }
    ).catch(() => []);
    await Promise.allSettled(
      senderRows.map(s => wsService.sendToUser(s.senderId, 'message:read', { chatId: s.chatId, messageIds: ids, readBy: userId }))
    );
  } catch (_) { /* non-fatal — read state is already persisted */ }

  return res.json({ success: true });
}));


function stripHtmlTags(str) {
  if (!str || typeof str !== 'string') return str;
  return str
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/javascript:/gi, '')
    .replace(/\bon\w+\s*=/gi, 'data-blocked=');
}

// "Delete for everyone" time window — mirrors the WhatsApp(~2 days)/Signal
// (24h) policies described in the spec; this app's own default is 48h.
// Configurable via env so ops can tighten/loosen it without a code change.
const DELETE_FOR_EVERYONE_WINDOW_MS = (
  parseInt(process.env.DELETE_FOR_EVERYONE_WINDOW_HOURS, 10) || 48
) * 60 * 60 * 1000;

async function _deleteOneMessage(sequelize, wsService, { messageId, userId, deleteForEveryone }) {
  const [msg] = await sequelize.query(
    `SELECT id, "chatId", "senderId", metadata, "createdAt" FROM "Messages" WHERE id = :messageId AND "isDeleted" = false LIMIT 1`,
    { replacements: { messageId }, type: sequelize.QueryTypes.SELECT }
  );
  if (!msg) return { messageId, ok: false, status: 404, message: 'Message not found' };

  const [participant] = await sequelize.query(
    `SELECT 1 FROM chat_participants WHERE "chatId" = :chatId AND "userId" = :userId LIMIT 1`,
    { replacements: { chatId: msg.chatId, userId }, type: sequelize.QueryTypes.SELECT }
  );
  if (!participant) return { messageId, ok: false, status: 403, message: 'Not a participant of this chat' };

  if (deleteForEveryone) {
    if (msg.senderId !== userId) {
      return { messageId, ok: false, status: 403, message: 'Only the sender can delete a message for everyone' };
    }
    // FIX (NO-DELETE-FOR-EVERYONE-TIME-LIMIT): the spec explicitly calls for
    // a WhatsApp/Signal-style window on this — previously there was none, so
    // a sender could retroactively erase any message, of any age, for both
    // sides. Past the window it silently falls back to "delete for me" so
    // the request still succeeds instead of just failing.
    const ageMs = Date.now() - new Date(msg.createdAt).getTime();
    if (ageMs > DELETE_FOR_EVERYONE_WINDOW_MS) {
      return _deleteOneMessage(sequelize, wsService, { messageId, userId, deleteForEveryone: false })
        .then((r) => ({ ...r, windowExpired: true }));
    }
    await sequelize.query(
      `UPDATE "Messages" SET "isDeleted" = true, "deletedAt" = NOW(), "deletedBy" = :userId, "updatedAt" = NOW() WHERE id = :messageId`,
      { replacements: { userId, messageId } }
    );
  } else {
    let metadata = {};
    try { metadata = (typeof msg.metadata === 'string' ? JSON.parse(msg.metadata) : msg.metadata) || {}; } catch (_) {}
    const deletedFor = Array.isArray(metadata.deletedFor) ? metadata.deletedFor : [];
    if (!deletedFor.includes(userId)) deletedFor.push(userId);
    metadata.deletedFor = deletedFor;
    await sequelize.query(
      `UPDATE "Messages" SET metadata = :metadata, "updatedAt" = NOW() WHERE id = :messageId`,
      { replacements: { metadata: JSON.stringify(metadata), messageId } }
    );
  }

  try {
    if (deleteForEveryone) {
      // Both sides need to know — broadcast to the whole chat as before.
      await wsService.broadcastToChatFull(msg.chatId, 'message:deleted', {
        messageId, chatId: msg.chatId, deletedBy: userId, deleteForEveryone: true, deletedFor: null,
      });
    } else {
      // FIX (DELETE-FOR-ME-LEAKED-TO-OTHER-PARTICIPANT): this used to call
      // broadcastToChatFull for "delete for me" too, which told the OTHER
      // participant (over their live socket) that a deletion had happened
      // and even included the deleting user's id in `deletedFor`. "Delete
      // for me" must have zero visible effect on the other side. Sync this
      // user's OWN other devices/sessions only, over their private user
      // room, if that capability exists.
      if (typeof wsService.sendToUser === 'function') {
        await wsService.sendToUser(userId, 'message:deleted', {
          messageId, chatId: msg.chatId, deletedBy: userId, deleteForEveryone: false, deletedFor: [userId],
        });
      }
    }
  } catch (err) { console.warn('[Messages] Failed to broadcast message:deleted:', err.message); }

  return { messageId, ok: true };
}

// ── DELETE /:messageId — delete a message ────────────────────────────────────
// Body/query: deleteForEveryone (bool). "delete for me" stores the caller's
// id in metadata.deletedFor (message still exists for everyone else, and the
// other participant is never notified); "delete for everyone" sets isDeleted
// (sender-only, within DELETE_FOR_EVERYONE_WINDOW_MS of send).
router.delete('/:messageId', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const messageId = safeInt(req.params.messageId);
  if (!messageId) return res.status(400).json({ success: false, message: 'Invalid messageId' });

  const rawForEveryone = req.body?.deleteForEveryone ?? req.query.deleteForEveryone ?? false;
  const deleteForEveryone = rawForEveryone === true || rawForEveryone === 'true';

  const sequelize = getSequelize();
  const wsService = require('../services/webSocketService');
  const result = await _deleteOneMessage(sequelize, wsService, { messageId, userId, deleteForEveryone });
  if (!result.ok) return res.status(result.status).json({ success: false, message: result.message });

  return res.json({
    success: true,
    ...(result.windowExpired ? { windowExpired: true, message: 'Too old to delete for everyone — deleted for you instead' } : {}),
  });
}));

// ── POST /bulk-delete — delete multiple messages at once ────────────────────
// Body: { messageIds: number[], deleteForEveryone: bool }. Selection-mode
// multi-delete from the chat panel (spec §4) without N round trips. Each
// message is still checked/authorized individually — e.g. a mixed selection
// of your own and someone else's messages with deleteForEveryone=true will
// delete-for-everyone yours and reject theirs, reported per-id in `results`.
router.post('/bulk-delete', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const { messageIds, deleteForEveryone } = req.body || {};
  if (!Array.isArray(messageIds) || messageIds.length === 0) {
    return res.status(400).json({ success: false, message: 'messageIds array is required' });
  }
  const ids = [...new Set(messageIds.map((id) => safeInt(id)).filter(Boolean))].slice(0, 200);
  if (ids.length === 0) return res.status(400).json({ success: false, message: 'messageIds must be numeric' });

  const wantsForEveryone = deleteForEveryone === true || deleteForEveryone === 'true';
  const sequelize = getSequelize();
  const wsService = require('../services/webSocketService');

  const results = [];
  for (const messageId of ids) {
    results.push(await _deleteOneMessage(sequelize, wsService, { messageId, userId, deleteForEveryone: wantsForEveryone }));
  }

  const deleted = results.filter((r) => r.ok).map((r) => r.messageId);
  const failed = results.filter((r) => !r.ok);
  return res.json({ success: failed.length === 0, deleted, failed });
}));

// ── PATCH /:messageId — edit a message (sender-only, 15-minute window) ──────
const _editMessageHandler = asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const messageId = safeInt(req.params.messageId);
  if (!messageId) return res.status(400).json({ success: false, message: 'Invalid messageId' });

  const { content } = req.body || {};
  if (!content || !content.trim()) return res.status(400).json({ success: false, message: 'Message content is required' });
  try { assertEncryptedContent(content); }
  catch (err) { return res.status(err.status || 400).json({ success: false, message: err.message, code: err.code }); }
  // Never run HTML-stripping over an encrypted envelope: the \bon\w+= rule can
  // rewrite a base64 value that happens to start with "on" and end in "=",
  // corrupting the ciphertext so the edited message can never be decrypted.
  const safeContent = isEnvelope(content) ? String(content).trim() : stripHtmlTags(content).trim();

  const sequelize = getSequelize();
  const [msg] = await sequelize.query(
    `SELECT id, "chatId", "senderId", "createdAt" FROM "Messages" WHERE id = :messageId AND "senderId" = :userId AND "isDeleted" = false LIMIT 1`,
    { replacements: { messageId, userId }, type: sequelize.QueryTypes.SELECT }
  );
  if (!msg) return res.status(404).json({ success: false, message: 'Message not found or not authorized to edit' });

  const EDIT_WINDOW_MS = 15 * 60 * 1000;
  if (Date.now() - new Date(msg.createdAt).getTime() > EDIT_WINDOW_MS) {
    return res.status(400).json({ success: false, message: 'Message can only be edited within 15 minutes' });
  }

  await sequelize.query(
    `UPDATE "Messages" SET content = :content, "isEdited" = true, "editedAt" = NOW(), "updatedAt" = NOW() WHERE id = :messageId`,
    { replacements: { content: safeContent, messageId } }
  );

  try {
    const wsService = require('../services/webSocketService');
    await wsService.broadcastToChatFull(msg.chatId, 'message:edited', {
      messageId, chatId: msg.chatId, content: safeContent, editedAt: new Date().toISOString(), editedBy: userId,
    });
  } catch (err) { console.warn('[Messages] Failed to broadcast message:edited:', err.message); }

  return res.json({ success: true, data: { messageId, content: safeContent, editedAt: new Date().toISOString() } });
});
// PUT alias — window.api.request (the frontend's REST wrapper) has no
// .patch() method, only .get/.post/.put/.delete. Same convention the
// previous routes/messages.js already used for this exact reason.
router.patch('/:messageId', _editMessageHandler);
router.put('/:messageId', _editMessageHandler);

// ── POST /:messageId/star — star a message ──────────────────────────────────
router.post('/:messageId/star', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const messageId = safeInt(req.params.messageId);
  if (!messageId) return res.status(400).json({ success: false, message: 'Invalid messageId' });

  const sequelize = getSequelize();
  const [msg] = await sequelize.query(
    `SELECT m.id, m."chatId" FROM "Messages" m
     JOIN chat_participants cp ON cp."chatId" = m."chatId" AND cp."userId" = :userId
     WHERE m.id = :messageId AND m."isDeleted" = false LIMIT 1`,
    { replacements: { userId, messageId }, type: sequelize.QueryTypes.SELECT }
  );
  if (!msg) return res.status(404).json({ success: false, message: 'Message not found or access denied' });

  await sequelize.query(
    `INSERT INTO starred_messages ("userId","messageId","chatId","starredAt")
     VALUES (:userId,:messageId,:chatId,NOW())
     ON CONFLICT ("userId","messageId") DO NOTHING`,
    { replacements: { userId, messageId, chatId: msg.chatId } }
  );
  return res.json({ success: true });
}));

// ── DELETE /:messageId/star — unstar a message ───────────────────────────────
router.delete('/:messageId/star', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const messageId = safeInt(req.params.messageId);
  if (!messageId) return res.status(400).json({ success: false, message: 'Invalid messageId' });

  await getSequelize().query(
    `DELETE FROM starred_messages WHERE "userId" = :userId AND "messageId" = :messageId`,
    { replacements: { userId, messageId } }
  );
  return res.json({ success: true });
}));

// ── PUT /:chatId/mute — mute a conversation (with optional duration) ────────
// Body: { muted: bool, duration?: '8h'|'1d'|'1w' }
router.put('/:chatId/mute', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const chatId = safeInt(req.params.chatId);
  if (!chatId) return res.status(400).json({ success: false, message: 'Invalid chatId' });

  const { muted = true, duration } = req.body || {};
  let mutedUntil = null;
  if (muted && duration) {
    const d = { '8h': 8 * 3600, '1d': 86400, '1w': 604800 }[duration];
    if (d) mutedUntil = new Date(Date.now() + d * 1000);
  }

  await getSequelize().query(
    `UPDATE chat_participants SET "isMuted" = :muted, "mutedUntil" = :mutedUntil, "updatedAt" = NOW()
     WHERE "chatId" = :chatId AND "userId" = :userId`,
    { replacements: { chatId, userId, muted: Boolean(muted), mutedUntil } }
  );
  return res.json({ success: true, muted: Boolean(muted), mutedUntil });
}));

// DELETE alias for unmute — matches the app's existing toggleMute() convention
// (sends DELETE to unmute, PUT to mute), same fix the old code already made.
router.delete('/:chatId/mute', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const chatId = safeInt(req.params.chatId);
  if (!chatId) return res.status(400).json({ success: false, message: 'Invalid chatId' });

  await getSequelize().query(
    `UPDATE chat_participants SET "isMuted" = false, "mutedUntil" = NULL, "updatedAt" = NOW()
     WHERE "chatId" = :chatId AND "userId" = :userId`,
    { replacements: { chatId, userId } }
  );
  return res.json({ success: true, muted: false });
}));

// ── POST /:messageId/react — add/replace this user's reaction ───────────────
// Body: { emoji: string }. One reaction per user per message (replaces prior).
router.post('/:messageId/react', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const messageId = safeInt(req.params.messageId);
  if (!messageId) return res.status(400).json({ success: false, message: 'Invalid messageId' });

  const { emoji } = req.body || {};
  if (!emoji || typeof emoji !== 'string' || emoji.length > 8) {
    return res.status(400).json({ success: false, message: 'A valid emoji is required' });
  }

  const sequelize = getSequelize();
  const [msg] = await sequelize.query(
    `SELECT m.id, m."chatId", m.metadata FROM "Messages" m
     JOIN chat_participants cp ON cp."chatId" = m."chatId" AND cp."userId" = :userId
     WHERE m.id = :messageId AND m."isDeleted" = false LIMIT 1`,
    { replacements: { userId, messageId }, type: sequelize.QueryTypes.SELECT }
  );
  if (!msg) return res.status(404).json({ success: false, message: 'Message not found or access denied' });

  let metadata = {};
  try { metadata = (typeof msg.metadata === 'string' ? JSON.parse(msg.metadata) : msg.metadata) || {}; } catch (_) {}
  const reactions = metadata.reactions || {};
  reactions[userId] = emoji;
  metadata.reactions = reactions;

  await sequelize.query(
    `UPDATE "Messages" SET metadata = :metadata, "updatedAt" = NOW() WHERE id = :messageId`,
    { replacements: { metadata: JSON.stringify(metadata), messageId } }
  );

  try {
    const wsService = require('../services/webSocketService');
    await wsService.broadcastToChatFull(msg.chatId, 'message:reaction', { messageId, chatId: msg.chatId, userId, emoji, reactions });
  } catch (err) { console.warn('[Messages] Failed to broadcast message:reaction:', err.message); }

  return res.json({ success: true, data: { reactions } });
}));

// ── DELETE /:messageId/react — remove this user's reaction ──────────────────
router.delete('/:messageId/react', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const messageId = safeInt(req.params.messageId);
  if (!messageId) return res.status(400).json({ success: false, message: 'Invalid messageId' });

  const sequelize = getSequelize();
  const [msg] = await sequelize.query(
    `SELECT id, "chatId", metadata FROM "Messages" WHERE id = :messageId AND "isDeleted" = false LIMIT 1`,
    { replacements: { messageId }, type: sequelize.QueryTypes.SELECT }
  );
  if (!msg) return res.status(404).json({ success: false, message: 'Message not found' });

  let metadata = {};
  try { metadata = (typeof msg.metadata === 'string' ? JSON.parse(msg.metadata) : msg.metadata) || {}; } catch (_) {}
  const reactions = metadata.reactions || {};
  delete reactions[userId];
  metadata.reactions = reactions;

  await sequelize.query(
    `UPDATE "Messages" SET metadata = :metadata, "updatedAt" = NOW() WHERE id = :messageId`,
    { replacements: { metadata: JSON.stringify(metadata), messageId } }
  );

  try {
    const wsService = require('../services/webSocketService');
    await wsService.broadcastToChatFull(msg.chatId, 'message:reaction', { messageId, chatId: msg.chatId, userId, emoji: null, reactions });
  } catch (err) { console.warn('[Messages] Failed to broadcast message:reaction removal:', err.message); }

  return res.json({ success: true, data: { reactions } });
}));

// ── POST /:messageId/report — report a message for abuse/spam ───────────────
// FIX (Play Store compliance audit #6): the MessageReport model existed
// (built for exactly this) but had no route anywhere calling it, and the
// message action menu had no "Report" option at all — so there was no
// user-facing way to report a message despite the backend piece existing.
router.post('/:messageId/report', asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  if (!userId) return res.status(401).json({ success: false, message: 'Authentication required' });

  const messageId = safeInt(req.params.messageId);
  if (!messageId) return res.status(400).json({ success: false, message: 'Invalid messageId' });

  const VALID_REASONS = ['spam', 'harassment', 'hate_speech', 'violence', 'sexual_content', 'misinformation', 'other'];
  const { reason, details } = req.body || {};
  if (!VALID_REASONS.includes(reason)) {
    return res.status(400).json({ success: false, message: `reason must be one of: ${VALID_REASONS.join(', ')}` });
  }

  const sequelize = getSequelize();
  // Same participant check as star/react above — only report a message you
  // can actually see, and derive chatId server-side rather than trust it
  // from the client.
  const [msg] = await sequelize.query(
    `SELECT m.id, m."chatId", m."senderId" FROM "Messages" m
     JOIN chat_participants cp ON cp."chatId" = m."chatId" AND cp."userId" = :userId
     WHERE m.id = :messageId AND m."isDeleted" = false LIMIT 1`,
    { replacements: { userId, messageId }, type: sequelize.QueryTypes.SELECT }
  );
  if (!msg) return res.status(404).json({ success: false, message: 'Message not found or access denied' });
  if (Number(msg.senderId) === Number(userId)) {
    return res.status(400).json({ success: false, message: 'You cannot report your own message' });
  }

  const db = require('../models');
  try {
    const [report] = await db.MessageReport.findOrCreate({
      where: { reporterId: userId, messageId },
      defaults: {
        reporterId: userId,
        messageId,
        chatId: msg.chatId,
        reason,
        details: details ? String(details).slice(0, 500) : null,
        status: 'pending',
      },
    });
    return res.json({ success: true, message: 'Message reported. Thank you for helping keep Necpa safe.', data: { reportId: report.id } });
  } catch (e) {
    console.error('[messages] Failed to persist MessageReport:', e.message);
    return res.status(500).json({ success: false, message: 'Could not submit your report — please try again.' });
  }
}));

module.exports = router;
