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
module.exports = { hiddenIds };
