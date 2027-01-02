'use strict';
// Who must not appear to `viewerId`: anyone blocked in either direction, and, for searches,
// people who switched "contact discovery" off (their existing friends can still find them).
async function hiddenIds(sequelize, viewerId, { forSearch = false } = {}) {
  const rows = await sequelize.query(
    `SELECT "blockedId" AS id FROM "UserBlocks" WHERE "blockerId" = :viewerId
     UNION SELECT "blockerId" FROM "UserBlocks" WHERE "blockedId" = :viewerId`
    + (forSearch ? `
     UNION SELECT u.id FROM "Users" u WHERE u."settings"::jsonb -> 'privacy' ->> 'contactDiscovery' = 'false'
       AND NOT EXISTS (SELECT 1 FROM friends f WHERE f.status = 'accepted'
         AND ((f.requester_id = u.id AND f.receiver_id = :viewerId) OR (f.receiver_id = u.id AND f.requester_id = :viewerId)))` : ''),
    { replacements: { viewerId: Number(viewerId) }, type: sequelize.QueryTypes.SELECT });
  return rows.map(r => Number(r.id));
}
// The admin account(s), identified the same way routes/admin.js does: ADMIN_USER_IDS, ADMIN_EMAIL, ADMIN_USERNAME or an admin role.
async function adminIds(sequelize) {
  const ids = String(process.env.ADMIN_USER_IDS || '').split(',').map(v => Number(v.trim())).filter(n => Number.isInteger(n) && n > 0);
  const rows = await sequelize.query(
    `SELECT id FROM "Users" WHERE lower("role"::text) IN ('admin','superadmin','administrator')
       OR (:email <> '' AND lower("email") = :email) OR (:username <> '' AND lower("username") = :username)`,
    { replacements: { email: String(process.env.ADMIN_EMAIL || '').toLowerCase().trim(), username: String(process.env.ADMIN_USERNAME || '').toLowerCase().trim() },
      type: sequelize.QueryTypes.SELECT });
  return [...new Set([...ids, ...rows.map(r => Number(r.id))])];
}
module.exports = { hiddenIds, adminIds };
