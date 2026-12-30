'use strict';
module.exports = {
  async up({ sequelize }) {
    await sequelize.query(`
      ALTER TABLE duka_products ADD COLUMN IF NOT EXISTS discount_percent NUMERIC(5,2) NOT NULL DEFAULT 0;
      CREATE TABLE IF NOT EXISTS group_categories (chat_id INTEGER PRIMARY KEY, category VARCHAR(10) NOT NULL);
    `);
  },
  async down() {}
};
