'use strict';
const express = require('express');
const request = require('supertest');

const mockRevoke = jest.fn();
jest.mock('../../src/services/tokenService', () => ({ revokeAllUserTokens: (...a) => mockRevoke(...a) }));
jest.mock('../../src/models/index', () => ({ sequelize: { query: async () => [[], 0] } }));

const app = express();
app.use((req, res, next) => { req.user = { id: 42 }; next(); });
app.use(require('../../src/routes/devices'));
app.use((err, req, res, next) => res.status(500).json({ message: err.message }));

beforeEach(() => mockRevoke.mockReset());

test('revoke-all revokes the real session tokens', async () => {
  const res = await request(app).delete('/revoke-all');
  expect(res.status).toBe(200);
  expect(mockRevoke).toHaveBeenCalledWith(42);
});
test('revoke-all never reports success when revocation fails', async () => {
  mockRevoke.mockRejectedValue(new Error('db down'));
  expect((await request(app).delete('/revoke-all')).status).toBe(500);
});
