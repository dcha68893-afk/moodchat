'use strict';
const express = require('express');
const request = require('supertest');

const mockState = {};
jest.mock('../../src/middleware/requireAdult', () => ({ requireAdult: (req, res, next) => next() }));
jest.mock('../../src/models', () => ({
  MoneyCircle: { findByPk: async () => ({ id: 'c1', ownerId: 1, status: 'active', name: 'Test' }) },
  MoneyCircleMember: {
    findOne: async ({ where }) => ([1, 2, 3].includes(Number(where.userId)) ? {} : null),
    count: async () => mockState.members,
  },
  Sequelize: { QueryTypes: { SELECT: 'SELECT' } },
  sequelize: {
    transaction: async (fn) => fn('TX'),
    query: async (sql, opts = {}) => {
      mockState.calls.push({ sql, tx: opts.transaction });
      if (/FROM chama_member_roles WHERE/.test(sql)) {
        const role = mockState.roles[opts.replacements.user];
        return role ? [{ role }] : [];
      }
      if (/FROM chama_extended_records WHERE id=:rid/.test(sql)) return [mockState.record];
      if (/FROM chama_loans WHERE circle_id/.test(sql)) return mockState.loans;
      if (/FROM chama_loans WHERE id=:loanId/.test(sql)) return [{ id: 9, borrower_id: 3, principal: 100, term_months: 3 }];
      if (/FROM chama_governance_requests WHERE/.test(sql)) return [{ id: 5, requested_by: 1, status: 'voting' }];
      if (/FROM chama_governance_votes/.test(sql)) return [{ vote: 'approve', count: 1 }];
      if (/INSERT INTO chama_extended_records/.test(sql)) return [{ id: 7 }];
      return [];
    },
  },
}));

const app = express();
app.use(express.json());
app.use((req, res, next) => { req.user = { id: Number(req.get('x-user')) }; next(); });
app.use(require('../../src/routes/chama-management'));
const as = (u, method, url) => request(app)[method](url).set('x-user', String(u));

beforeAll(() => { process.env.JWT_ACCESS_SECRET = 'test-only'; });
beforeEach(() => {
  Object.assign(mockState, {
    calls: [], members: 3, roles: {},
    loans: [
      { id: 1, borrowerId: 2, status: 'active' },
      { id: 2, borrowerId: 3, status: 'active' },
      { id: 3, borrowerId: 3, status: 'voting' },
    ],
  });
});
const stepUp = (userId) => require('jsonwebtoken').sign({ userId, type: 'money_step_up' }, 'test-only');

test('ordinary member sees own loans and open votes only', async () => {
  const res = await as(2, 'get', '/circles/c1/loans');
  expect(res.body.loans.map((l) => l.id)).toEqual([1, 3]);
});
test('owner sees every loan', async () => {
  const res = await as(1, 'get', '/circles/c1/loans');
  expect(res.body.loans).toHaveLength(3);
});
test("member cannot open another member's repayment schedule", async () => {
  expect((await as(2, 'get', '/circles/c1/loans/9/schedule')).status).toBe(404);
  expect((await as(3, 'get', '/circles/c1/loans/9/schedule')).status).toBe(200);
});
test('receipt reconciliation and welfare can no longer be submitted', async () => {
  for (const kind of ['payment-reconciliation', 'welfare']) {
    const res = await as(2, 'post', '/circles/c1/extended/' + kind).send({ amount: 10, reference: 'R1', reason: 'x', memberId: 2 });
    expect(res.status).toBe(400);
  }
  expect(mockState.calls.some((c) => /INSERT INTO chama_extended_records/.test(c.sql))).toBe(false);
});
test('treasurer cannot verify their own receipt', async () => {
  mockState.roles = { 2: 'treasurer' };
  mockState.record = { id: 4, kind: 'payment-reconciliation', status: 'pending_verification', reference: 'R2', created_by: 2, details: { memberId: 2 } };
  const res = await as(2, 'post', '/circles/c1/extended/4/action').set('X-Money-Step-Up', stepUp(2)).send({ action: 'verify-receipt' });
  expect(res.status).toBe(403);
  expect(mockState.calls.some((c) => /INSERT INTO chama_ledger_entries/.test(c.sql))).toBe(false);
});
test('receipt verification locks and writes inside one transaction', async () => {
  mockState.record = { id: 4, kind: 'payment-reconciliation', status: 'pending_verification', reference: 'R3', amount: 10, created_by: 2, details: { memberId: 2 } };
  const res = await as(1, 'post', '/circles/c1/extended/4/action').set('X-Money-Step-Up', stepUp(1)).send({ action: 'verify-receipt' });
  expect(res.status).toBe(200);
  const touched = mockState.calls.filter((c) => /FOR UPDATE|UPDATE chama_extended_records|INSERT INTO chama_ledger_entries|INSERT INTO chama_audit/.test(c.sql));
  expect(touched).toHaveLength(4);
  expect(touched.every((c) => c.tx === 'TX')).toBe(true);
});
test('a two-member chama can approve a request', async () => {
  mockState.members = 2;
  const res = await as(2, 'post', '/circles/c1/requests/5/vote').send({ vote: 'approve' });
  expect(res.body.status).toBe('approved');
});
