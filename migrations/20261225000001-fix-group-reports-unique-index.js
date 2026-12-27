'use strict';
// A reporter could only ever report ONE member per group: the unique index on
// (reporterId, groupId) rejected every later report with a 500.
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query('DROP INDEX IF EXISTS "group_reports_reporter_group_unique"');
  },
  // Not recreated: rows filed after this fix would violate it.
  async down() {},
};
