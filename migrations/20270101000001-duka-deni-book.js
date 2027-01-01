'use strict';
module.exports = {
  async up({ sequelize }) {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS duka_deni_entries (
        id UUID PRIMARY KEY,
        shop_id UUID NOT NULL REFERENCES duka_shops(id) ON DELETE CASCADE,
        customer_id UUID NOT NULL REFERENCES duka_customers(id) ON DELETE CASCADE,
        kind VARCHAR(8) NOT NULL CHECK (kind IN ('debt','paid')),
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        note VARCHAR(240),
        created_by INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS duka_deni_customer_idx ON duka_deni_entries (shop_id, customer_id, created_at);
    `);
  },
  async down() {}
};
