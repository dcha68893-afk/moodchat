/** Reported people / Status posts can be listed and acted on, by admins only. */
const mockReport = { id: 1, reporterId: 2, reportedUserId: 3, update: jest.fn() };
const mockTarget = { id: 3, role: 'user', update: jest.fn() };
const mockRevoke = jest.fn();
jest.mock('../../src/models', () => ({
  UserReport: { findByPk: async () => mockReport },
  Users: { findByPk: async id => (id === 3 ? mockTarget : { id, role: id === 9 ? 'admin' : 'user' }) },
}));
jest.mock('../../src/services/tokenService', () => ({ revokeAllUserTokens: mockRevoke }));
jest.mock('../../src/services/webSocketService', () => ({}));
jest.mock('../../src/services/messageDeliveryService', () => ({}));
const express = require('express');
const request = require('supertest');
const router = require('../../src/routes/admin');

const app = id => express().use(express.json(), (req, _res, next) => { req.user = { id }; next(); }, router);
beforeEach(() => { mockReport.update.mockClear(); mockTarget.update.mockClear(); mockRevoke.mockClear(); mockTarget.role = 'user'; });

test('a normal user cannot suspend anyone', async () => {
  await request(app(5)).patch('/user-reports/1').send({ action: 'suspend' }).expect(403);
  expect(mockTarget.update).not.toHaveBeenCalled();
});
test('an admin suspends the reported user and signs them out', async () => {
  await request(app(9)).patch('/user-reports/1').send({ action: 'suspend' }).expect(200);
  expect(mockTarget.update).toHaveBeenCalledWith({ isBanned: true });
  expect(mockRevoke).toHaveBeenCalledWith(3);
  expect(mockReport.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'actioned', reviewedBy: 9 }));
});
test('an admin account cannot be suspended from a report', async () => {
  mockTarget.role = 'admin';
  await request(app(9)).patch('/user-reports/1').send({ action: 'suspend' }).expect(409);
  expect(mockReport.update).not.toHaveBeenCalled();
});
test('an admin can lift a suspension', async () => {
  await request(app(9)).patch('/user-reports/1').send({ action: 'unsuspend' }).expect(200);
  expect(mockTarget.update).toHaveBeenCalledWith({ isBanned: false });
});
