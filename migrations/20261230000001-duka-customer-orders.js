'use strict';
module.exports = {
  async up({ sequelize }) {
    await sequelize.query(`
      ALTER TABLE duka_shops ADD COLUMN IF NOT EXISTS pochi_phone VARCHAR(20);
      ALTER TABLE duka_shops ADD COLUMN IF NOT EXISTS max_discount NUMERIC(5,2) NOT NULL DEFAULT 0;
      CREATE TABLE IF NOT EXISTS duka_members (
        shop_id UUID NOT NULL REFERENCES duka_shops(id), user_id INTEGER NOT NULL,
        joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (shop_id, user_id));
      CREATE TABLE IF NOT EXISTS duka_orders (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(), shop_id UUID NOT NULL REFERENCES duka_shops(id),
        user_id INTEGER NOT NULL, items JSONB NOT NULL, subtotal NUMERIC(14,2) NOT NULL,
        discount NUMERIC(14,2) NOT NULL DEFAULT 0, total NUMERIC(14,2) NOT NULL,
        paid_to VARCHAR(20) NOT NULL, mpesa_receipt VARCHAR(10), pickup_code VARCHAR(6) NOT NULL,
        collector_name VARCHAR(80), collector_phone VARCHAR(20),
        status VARCHAR(16) NOT NULL DEFAULT 'awaiting_payment'
          CHECK (status IN ('awaiting_payment','payment_sent','confirmed','collected','cancelled')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), collected_at TIMESTAMPTZ);
      CREATE UNIQUE INDEX IF NOT EXISTS duka_orders_receipt_uq ON duka_orders (mpesa_receipt) WHERE status <> 'cancelled';
      CREATE INDEX IF NOT EXISTS duka_orders_shop_idx ON duka_orders (shop_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS duka_orders_user_idx ON duka_orders (user_id, created_at DESC);
    `);
  },
  async down() {}
};
