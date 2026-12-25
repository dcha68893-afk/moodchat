/** Payment requests respect blocks. */
const mockCreate = jest.fn();
let mockBlocked = true;
jest.mock('../../src/models', () => ({
  Op: require('sequelize').Op,
  Users: { findOne: async () => ({ id: 2 }), findByPk: async () => ({ id: 1 }) },
  UserBlock: { findOne: async () => (mockBlocked ? { id: 1 } : null) },
  MoneyRequest: { count: async () => 0, findOne: async () => null, create: mockCreate },
}));
const express = require('express');
const jwt = require('jsonwebtoken');
process.env.JWT_ACCESS_SECRET = 'test-secret';
jest.mock('../../src/middleware/requireAdult', () => ({ requireAdult: (_q, _s, next) => next(), isAdultConfirmed: async () => true, confirmAdult: async () => new Date() }));
const request = require('supertest');
const router = require('../../src/routes/money');
const app = express().use(express.json(), (req, _res, next) => { req.user = { id: 1 }; next(); }, router);
const send = () => request(app).post('/requests')
  .set('X-Money-Step-Up', jwt.sign({ userId: 1, type: 'money_step_up' }, 'test-secret'))
  .send({ amount: 100, recipientPhone: '0712345678', purpose: 'lunch' });

test('a blocked person cannot send a payment request', async () => {
  const res = await send();
  expect(res.status).toBe(403);
  expect(res.body.message).toMatch(/cannot send a payment request/);
  expect(mockCreate).not.toHaveBeenCalled();
});
