/** A public M-Pesa callback is only believed when Safaricom itself agrees. */
jest.mock('../../src/services/mpesaStkService', () => ({ verifyCheckout: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
const express = require('express');
const request = require('supertest');
const stk = require('../../src/services/mpesaStkService');
const guard = require('../../middleware/mpesaCallbackGuard');

const handler = jest.fn((req, res) => res.json({ handled: true }));
const app = express();
app.use(express.json()); app.use(guard); app.post('/api/money/pay-callback', handler);
const post = code => request(app).post('/api/money/pay-callback').send({ Body: { stkCallback: { CheckoutRequestID: 'ws_1', ResultCode: code } } });

beforeEach(() => { handler.mockClear(); stk.verifyCheckout.mockReset(); });

test('a forged success is dropped', async () => {
  stk.verifyCheckout.mockResolvedValue({ state: 'failed', code: 1032 });
  await post(0).expect(200);
  expect(handler).not.toHaveBeenCalled();
});
test('a confirmed success reaches the handler', async () => {
  stk.verifyCheckout.mockResolvedValue({ state: 'success', code: 0 });
  await post(0).expect(200, { handled: true });
});
test('a fake failure cannot cancel a successful payment', async () => {
  stk.verifyCheckout.mockResolvedValue({ state: 'success', code: 0 });
  await post(1).expect(200);
  expect(handler).not.toHaveBeenCalled();
});
