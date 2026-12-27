'use strict';
/**
 * One-off: finishes the cleanup for accounts deleted before the deletion fix.
 *   node scripts/cleanup-deleted-accounts.js          list the accounts, change nothing
 *   node scripts/cleanup-deleted-accounts.js --run    remove their leftover records
 */
require('dotenv').config();
const sequelizeModule = require('../src/models');
const { removePersonalRecords } = require('../src/services/accountCleanup');

(async () => {
  const { sequelize } = sequelizeModule;
  const rows = await sequelize.query('SELECT id FROM "Users" WHERE "deletionRequestedAt" IS NOT NULL ORDER BY id', { type: 'SELECT' });
  console.log(`${rows.length} deleted account(s): ${rows.map(r => r.id).join(', ') || 'none'}`);
  if (!process.argv.includes('--run')) { console.log('Dry run. Back up the database, then add --run.'); process.exit(0); }
  let bad = 0;
  for (const { id } of rows) {
    const failed = await removePersonalRecords(sequelize, id);
    if (failed.length) bad++;
  }
  console.log(`Done. ${rows.length - bad} cleaned, ${bad} with errors (see warnings above).`);
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
