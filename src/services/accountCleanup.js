'use strict';
/**
 * Removes a deleted account's personal records. Shared by the delete request, the 30-day purge and
 * scripts/cleanup-deleted-accounts.js, so all three behave the same. Safe to run more than once.
 */
async function handOverGroups(sequelize, userId) {
  const q = (sql, replacements) => sequelize.query(sql, { replacements, type: 'SELECT' });
  const owned = await q(`SELECT id FROM chats WHERE type = 'group' AND "createdBy" = :userId`, { userId });
  for (const { id: chatId } of owned) {
    // Longest-standing admin first, otherwise the longest-standing member.
    const [next] = await q(
      `SELECT cp."userId" FROM chat_participants cp JOIN "Users" u ON u.id = cp."userId"
        WHERE cp."chatId" = :chatId AND cp."userId" <> :userId AND u."deletionRequestedAt" IS NULL
        ORDER BY (CASE WHEN cp.role::text = 'admin' THEN 0 ELSE 1 END), cp."joinedAt" LIMIT 1`,
      { chatId, userId });
    if (next) {
      await sequelize.query(`UPDATE chat_participants SET role = 'admin' WHERE "chatId" = :chatId AND "userId" = :next`,
        { replacements: { chatId, next: next.userId } });
      await sequelize.query(`UPDATE chats SET "createdBy" = :next, "updatedAt" = NOW() WHERE id = :chatId`,
        { replacements: { chatId, next: next.userId } });
    } else {
      await sequelize.query(`UPDATE chats SET "isActive" = false, "updatedAt" = NOW() WHERE id = :chatId`,
        { replacements: { chatId } });
    }
  }
}

// Abuse reports are deliberately not listed: open moderation cases are kept.
const STEPS = [
  ['saved location', 'UPDATE "Users" SET "latitude" = NULL, "longitude" = NULL, "locationUpdatedAt" = NULL WHERE id = :userId'],
  ['group memberships', `DELETE FROM chat_participants WHERE "userId" = :userId AND "chatId" IN (SELECT id FROM chats WHERE type = 'group')`],
  ['legacy group memberships', 'DELETE FROM "GroupMembers" WHERE "userId" = :userId'],
  ['messages', 'UPDATE "Messages" SET "isDeleted" = true WHERE "senderId" = :userId'],
  ['friends', 'DELETE FROM friends WHERE requester_id = :userId OR receiver_id = :userId'],
  ['blocks', 'DELETE FROM "UserBlocks" WHERE "blockerId" = :userId OR "blockedId" = :userId'],
  ['follows', 'DELETE FROM "Follows" WHERE "followerId" = :userId OR "followingId" = :userId'],
  ['notifications', 'DELETE FROM notifications WHERE user_id = :userId'],
  ['profile', 'DELETE FROM profiles WHERE user_id = :userId'],
  ['legacy profile', 'DELETE FROM "Profiles" WHERE "userId" = :userId'],
  ['settings', 'DELETE FROM settings WHERE user_id = :userId'],
  ['device push tokens', 'DELETE FROM device_push_tokens WHERE "userId" = :userId'],
  ['web push subscriptions', 'DELETE FROM push_subscriptions WHERE "userId" = :userId'],
  ['public encryption keys', 'DELETE FROM user_encryption_keys WHERE "userId" = :userId'],
];

async function removePersonalRecords(sequelize, userId) {
  const failed = [];
  const attempt = async (label, fn) => {
    try { await fn(); } catch (e) {
      // A table this deployment never created holds nothing to delete.
      if (/relation .* does not exist/i.test(e.message)) return;
      failed.push(label);
      console.warn(`[AccountCleanup] ${label} failed for user ${userId}: ${e.message}`);
    }
  };
  // Ownership moves first, while the membership rows still exist.
  await attempt('group ownership', () => handOverGroups(sequelize, userId));
  for (const [label, sql] of STEPS) {
    await attempt(label, () => sequelize.query(sql, { replacements: { userId } }));
  }
  return failed;
}

// Profile photo and cover are uploaded to Cloudinary; the URLs are lost once the row is anonymised.
async function removeProfileImages(user) {
  const { deleteFromCloudinary, isConfigured } = require('./cloudinaryService');
  if (typeof isConfigured === 'function' && !isConfigured()) return;
  const ids = new Set();
  for (const url of [user.avatar, user.coverPhoto]) {
    const m = /\/upload\/(?:[^/]+\/)*?(necpa\/user-(?:avatars|covers)\/[^.?#]+)/.exec(String(url || ''));
    if (m) ids.add(m[1]);
  }
  for (const id of ids) {
    await deleteFromCloudinary(id).catch(e => console.warn('[AccountCleanup] image delete failed:', e.message));
  }
}

// Chat attachments this person sent. Only files from the chat upload folders, and never one that another
// person's message also refers to (for example a forwarded photo). Attachments whose address exists only
// inside end-to-end encrypted text are invisible to the server and cannot be found here.
const CHAT_ASSET = /\/(image|video|raw)\/upload\/(?:[^/"\\\s]+\/)*?(necpa\/files\/[^"\\\s?#]+)/g;

async function removeChatMedia(sequelize, userId) {
  const { deleteFromCloudinary, isConfigured } = require('./cloudinaryService');
  if (typeof isConfigured === 'function' && !isConfigured()) return 0;
  const select = (sql, replacements) => sequelize.query(sql, { replacements, type: 'SELECT' });
  const rows = await select('SELECT row_to_json(m)::text AS body FROM "Messages" m WHERE m."senderId" = :userId', { userId });
  const assets = new Map();
  for (const { body } of rows) {
    for (const [, type, path] of String(body).matchAll(CHAT_ASSET)) {
      // Raw files keep their extension in the public id; images and videos do not.
      const id = type === 'raw' ? path : path.replace(/\.[^./]+$/, '');
      assets.set(id, type);
    }
  }
  let removed = 0;
  for (const [id, type] of assets) {
    const shared = await select(
      'SELECT 1 FROM "Messages" m WHERE m."senderId" <> :userId AND position(:id in row_to_json(m)::text) > 0 LIMIT 1',
      { userId, id });
    if (!shared.length && await deleteFromCloudinary(id, type)) removed++;
  }
  return removed;
}

module.exports = { removePersonalRecords, removeProfileImages, removeChatMedia };
