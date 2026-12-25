/**
 * Wallet money rules against a real PostgreSQL database. M-Pesa is mocked.
 *   WALLET_TEST_DB_URL=postgres://user:pass@localhost:5432/testdb npx jest tests/current/wallet.test.js --runInBand
 * Works inside its own "wallet_test" schema, which it drops and recreates. Skips when no URL is set.
 */
const URL_ = process.env.WALLET_TEST_DB_URL || process.env.DUKA_TEST_DB_URL;
const d = URL_ ? describe : describe.skip;

jest.mock('../../src/models', () => {
  const url = process.env.WALLET_TEST_DB_URL || process.env.DUKA_TEST_DB_URL;
  if (!url) return {};
  const { Sequelize, DataTypes } = require('sequelize');
  const sequelize = new Sequelize(url, { logging: false, pool: { max: 15 }, dialectOptions: { options: '-c search_path=wallet_test' } });
  const Users = sequelize.define('Users', { username: DataTypes.STRING, email: DataTypes.STRING, phone: DataTypes.STRING, displayName: DataTypes.STRING }, { schema: 'wallet_test' });
  return { sequelize, Users, User: Users };
});
jest.mock('../../src/services/darajaB2C', () => ({
  normalizePhone: p => (/^0[17]\d{8}$/.test(String(p)) ? '254' + String(p).slice(1) : null),
  isConfigured: () => true, missingConfig: () => [], sendB2C: jest.fn(),
}));

d('wallet money rules', () => {
  let db, wallet, b2c, alice, bob;
  const balance = async u => Number((await db.sequelize.query('SELECT balance FROM wallets WHERE user_id = :u', { replacements: { u: String(u.id) } }))[0][0]?.balance || 0);
  const fund = (u, amount, reference) => wallet.creditByReference({ userId: u.id, amount, kind: 'test', reference });
  const succeeded = results => results.filter(r => r.status === 'fulfilled').length;

  beforeAll(async () => {
    db = require('../../src/models'); wallet = require('../../src/services/walletService'); b2c = require('../../src/services/darajaB2C');
    const run = sql => db.sequelize.query(sql);
    await run('DROP SCHEMA IF EXISTS wallet_test CASCADE'); await run('CREATE SCHEMA wallet_test');
    await db.Users.sync();
    await run(`CREATE TABLE wallets (id serial PRIMARY KEY, user_id varchar UNIQUE, balance numeric(14,2) DEFAULT 0, currency varchar, is_frozen boolean DEFAULT false, metadata jsonb, "createdAt" timestamptz, "updatedAt" timestamptz)`);
    await run(`CREATE TABLE wallet_transactions (id uuid PRIMARY KEY, wallet_id int, user_id varchar, type varchar, amount numeric(14,2), currency varchar, balance_after numeric(14,2), order_id varchar, reference varchar, description varchar, metadata jsonb, "createdAt" timestamptz, "updatedAt" timestamptz)`);
    await run(`CREATE TABLE wallet_withdrawals (id uuid PRIMARY KEY, user_id varchar, wallet_id int, amount numeric(14,2), fee numeric(14,2), currency varchar, phone varchar, status varchar, originator_conversation_id varchar, conversation_id varchar, idempotency_key varchar, mpesa_receipt varchar, result_code varchar, failure_reason varchar, reversed boolean DEFAULT false, metadata jsonb, completed_at timestamptz, created_at timestamptz, updated_at timestamptz)`);
  });
  beforeEach(async () => {
    await db.sequelize.query('TRUNCATE wallets, wallet_transactions, wallet_withdrawals, "Users" RESTART IDENTITY');
    alice = await db.Users.create({ username: 'alice' }); bob = await db.Users.create({ username: 'bob' });
    b2c.sendB2C.mockReset().mockResolvedValue({ accepted: true, conversationId: 'C1' });
  });
  afterAll(async () => { if (db) await db.sequelize.close(); });

  const send = (extra = {}) => wallet.transfer({ fromUserId: alice.id, recipient: 'bob', amount: 100, ...extra });

  test('simultaneous transfers cannot overspend', async () => {
    await fund(alice, 100, 'F1');
    const r = await Promise.allSettled(Array.from({ length: 8 }, () => send()));
    expect(succeeded(r)).toBe(1);
    expect([await balance(alice), await balance(bob)]).toEqual([0, 100]);
  });
  test('a repeated idempotency key sends once', async () => {
    await fund(alice, 500, 'F1');
    await Promise.all(Array.from({ length: 5 }, () => send({ idempotencyKey: 'same' })));
    expect([await balance(alice), await balance(bob)]).toEqual([400, 100]);
  });
  test('rejects negative amounts and sending to yourself', async () => {
    await fund(alice, 500, 'F1');
    await expect(send({ amount: -100 })).rejects.toMatchObject({ code: 'AMOUNT_TOO_LOW' });
    await expect(send({ recipient: 'alice' })).rejects.toMatchObject({ code: 'SELF_TRANSFER' });
    expect(await balance(alice)).toBe(500);
  });
  test('one M-Pesa payment reference is credited once', async () => {
    await Promise.all(Array.from({ length: 5 }, () => fund(alice, 250, 'STK-1-0')));
    expect(await balance(alice)).toBe(250);
  });
  test('a failed withdrawal is refunded exactly once', async () => {
    await fund(alice, 300, 'F1');
    const w = await wallet.requestWithdrawal({ userId: alice.id, amount: 200, phone: '0712345678' });
    expect(await balance(alice)).toBe(100);
    await Promise.all(Array.from({ length: 4 }, () => wallet.failWithdrawal({ withdrawalId: w.id, reason: 'x', source: 'test' })));
    expect(await balance(alice)).toBe(300);
  });
  test('a completed withdrawal is never refunded', async () => {
    await fund(alice, 300, 'F1');
    const w = await wallet.requestWithdrawal({ userId: alice.id, amount: 200, phone: '0712345678' });
    await wallet.completeWithdrawal({ conversationId: 'C1', receipt: 'R1', amount: 200 });
    await wallet.failWithdrawal({ withdrawalId: w.id, reason: 'late', source: 'test' });
    expect(await balance(alice)).toBe(100);
  });
  test('a network error keeps the money reserved; an outright rejection returns it', async () => {
    await fund(alice, 300, 'F1');
    b2c.sendB2C.mockRejectedValueOnce(new Error('timeout'));
    await wallet.requestWithdrawal({ userId: alice.id, amount: 100, phone: '0712345678' });
    expect(await balance(alice)).toBe(200);
    b2c.sendB2C.mockResolvedValueOnce({ accepted: false, message: 'no' });
    await expect(wallet.requestWithdrawal({ userId: alice.id, amount: 100, phone: '0712345678' })).rejects.toMatchObject({ code: 'B2C_REJECTED' });
    expect(await balance(alice)).toBe(200);
  });
});
