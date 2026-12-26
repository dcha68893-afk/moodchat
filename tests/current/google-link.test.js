'use strict';
let mockPayload;
jest.mock('google-auth-library', () => ({ OAuth2Client: class { async verifyIdToken() { return { getPayload: () => mockPayload }; } } }), { virtual: true });
const mockRevoke = jest.fn();
jest.mock('../../src/services/tokenService', () => ({ revokeAllUserTokens: (...a) => mockRevoke(...a), storeRefreshToken: async () => {} }));

process.env.GOOGLE_CLIENT_ID = 'test-client';
const auth = require('../../src/services/authService');

function account(extra) {
  const u = { id: 7, email: 'victim@example.test', username: 'victim', role: 'user', firstName: 'V', password: 'old-hash', ...extra };
  u.update = jest.fn(async (changes) => Object.assign(u, changes));
  u.toJSON = () => ({ id: u.id });
  return u;
}
async function signIn(user) {
  mockPayload = { sub: 'g-1', email: user.email, email_verified: true, given_name: 'V' };
  auth.User = { findOne: async ({ where }) => (where.email || user.googleId === where.googleId ? user : null) };
  auth.generateTokens = () => ({ accessToken: 'a', refreshToken: 'r' });
  auth._ensureE2EWrapSecret = async () => 's';
  return auth.loginWithGoogle('id-token');
}
beforeEach(() => mockRevoke.mockReset());

test('linking Google to an unverified password account removes the earlier password and sessions', async () => {
  const user = account({ isVerified: false, mfaEnabled: true });
  expect((await signIn(user)).success).toBe(true);
  expect(user.password).not.toBe('old-hash');
  expect(user.hasLocalPassword).toBe(false);
  expect(user.mfaEnabled).toBe(false);
  expect(mockRevoke).toHaveBeenCalledWith(7);
});

test.each([{ isVerified: true }, { isVerified: false, googleId: 'g-1' }])('keeps the password for %o', async (state) => {
  const user = account(state);
  expect((await signIn(user)).success).toBe(true);
  expect(user.password).toBe('old-hash');
  expect(mockRevoke).not.toHaveBeenCalled();
});
