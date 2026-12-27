'use strict';
/**
 * Remembers who uploaded each chat file, so account deletion can remove it even when its address exists
 * only inside end-to-end encrypted text. Covers uploads made after this is deployed.
 */
let ready = null;
function ensureTable(sequelize) {
  if (!ready) {
    ready = sequelize.query(
      'CREATE TABLE IF NOT EXISTS user_uploads ("publicId" VARCHAR(512) PRIMARY KEY, "userId" INTEGER NOT NULL, "resourceType" VARCHAR(10), "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)'
    ).catch(e => { ready = null; throw e; });
  }
  return ready;
}

/** Best effort: a ledger failure must never fail the user's upload. */
async function recordUpload(userId, result) {
  if (!userId || !result?.publicId) return;
  try {
    const { sequelize } = require('../models');
    await ensureTable(sequelize);
    const type = /\/(image|video|raw)\/upload\//.exec(String(result.url || ''))?.[1] || null;
    await sequelize.query(
      'INSERT INTO user_uploads ("publicId", "userId", "resourceType") VALUES (:publicId, :userId, :type) ON CONFLICT ("publicId") DO NOTHING',
      { replacements: { publicId: result.publicId, userId, type } });
  } catch (e) { console.warn('[uploadLedger] record failed:', e.message); }
}

/** Deletes this user's uploaded files. A row is kept when its file could not be deleted, so a later run retries. */
async function removeUploads(sequelize, userId) {
  const { deleteFromCloudinary, isConfigured } = require('./cloudinaryService');
  if (typeof isConfigured === 'function' && !isConfigured()) return 0;
  await ensureTable(sequelize);
  const rows = await sequelize.query('SELECT "publicId", "resourceType" FROM user_uploads WHERE "userId" = :userId',
    { replacements: { userId }, type: 'SELECT' });
  let removed = 0;
  for (const { publicId, resourceType } of rows) {
    if (!(await deleteFromCloudinary(publicId, resourceType || undefined))) continue;
    await sequelize.query('DELETE FROM user_uploads WHERE "publicId" = :publicId', { replacements: { publicId } });
    removed++;
  }
  return removed;
}

module.exports = { recordUpload, removeUploads };
