'use strict';
// May `adderId` put this user into a group? Honours Settings > Groups "Who can add me to groups"
// (groups.whoCanAddToGroups) and the older privacy.whoCanAddMe = 'nobody'.
async function canAddToGroup(sequelize, userId, adderId) {
  if (Number(userId) === Number(adderId)) return true;
  const [row] = await sequelize.query('SELECT "settings" FROM "Users" WHERE id = :userId',
    { replacements: { userId }, type: sequelize.QueryTypes.SELECT });
  let s = row && row.settings ? row.settings : {};
  if (typeof s === 'string') { try { s = JSON.parse(s); } catch (_) { s = {}; } }
  const rule = (s.groups && s.groups.whoCanAddToGroups) || 'everyone';
  if (rule === 'nobody' || (s.privacy && s.privacy.whoCanAddMe === 'nobody')) return false;
  if (rule === 'friendsOnly') {
    const found = await sequelize.query(
      `SELECT 1 FROM friends WHERE status = 'accepted' AND ((requester_id = :userId AND receiver_id = :adderId)
        OR (requester_id = :adderId AND receiver_id = :userId)) LIMIT 1`,
      { replacements: { userId, adderId }, type: sequelize.QueryTypes.SELECT });
    return found.length > 0;
  }
  return true;
}
module.exports = { canAddToGroup };
