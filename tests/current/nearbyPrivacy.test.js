/** Nearby hides blocked people and never reveals a precise distance or position. */
const { Op } = require('sequelize');
const mockFindAll = jest.fn(async () => [{ id: 2, username: 'b', get: k => ({ latitude: -1.2921, longitude: 36.8219 })[k] }]);
const mockQuery = jest.fn(async () => [{ blockerId: 1, blockedId: 9 }, { blockerId: 8, blockedId: 1 }]);
jest.mock('../../src/models', () => ({
  models: { Users: { findAll: mockFindAll }, Friend: { findAll: async () => [] } },
  sequelize: { query: mockQuery },
}));
const express = require('express');
const request = require('supertest');
const router = require('../../src/routes/friend-discovery');
const app = express().use(express.json(), (req, _res, next) => { req.user = { id: 1 }; next(); }, router);

test('excludes blocked and stale users and rounds the distance', async () => {
  const res = await request(app).get('/nearby?lat=-1.2950&lng=36.8230').expect(200);
  const { where } = mockFindAll.mock.calls[0][0];
  expect(where.id[Op.notIn]).toEqual([1, 9, 8]);
  expect(where.locationUpdatedAt[Op.gte]).toBeInstanceOf(Date);
  expect(res.body.data.users[0].distanceKm).toBe(1);
  expect(res.body.data.users[0].latitude).toBeUndefined();
});
test('stores only a coarse position', async () => {
  const res = await request(app).put('/location').send({ latitude: -1.292134, longitude: 36.821946 }).expect(200);
  expect(res.body.data).toMatchObject({ latitude: -1.29, longitude: 36.82 });
});
