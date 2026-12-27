'use strict';
/**
 * Access-token revocation (logout, password reset, account deletion).
 *
 * Access tokens may have NO expiry (session timeout "off"), so a revocation must outlive the old
 * 24 h TTL and must still work when Redis is down. Each entry is kept in memory, in Redis when
 * available, and durably in the Tokens table (token_type 'access_blacklist' / 'access_cutoff').
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const redisClient = require('../utils/redisClient');

const LONG_TTL = 10 * 365 * 24 * 60 * 60; // seconds, for tokens without exp
const MISS_CACHE_MS = 30 * 1000;
const revoked = new Map(); // key -> value
const misses = new Map();  // key -> recheck-after timestamp

const hashKey = token => 'blacklist:access:' + crypto.createHash('sha256').update(token).digest('hex');
const cutoffKey = userId => 'cutoff:access:' + userId;

function tokenModel() {
  try { const db = require('../models'); return db.Token || db.sequelize?.models?.Token || null; }
  catch (_) { return null; }
}

async function save(key, userId, value, type, ttl) {
  revoked.set(key, value);
  misses.delete(key);
  await redisClient.set(key, value, ttl);
  const Token = tokenModel();
  if (!Token || !userId) return true;
  try {
    await Token.create({ userId, token: `${key}|${value}`, tokenType: type, expiresAt: new Date(Date.now() + ttl * 1000), isRevoked: false });
  } catch (e) {
    console.warn('[TokenBlacklist] could not persist revocation:', e.message);
  }
  return true;
}

async function lookup(key, userId, type) {
  if (revoked.has(key) && type !== 'access_cutoff') return revoked.get(key);
  const cached = await redisClient.get(key);
  if (cached !== null && cached !== undefined) return cached;
  if ((misses.get(key) || 0) > Date.now()) return revoked.get(key) || null;
  const Token = tokenModel();
  if (Token && userId) {
    try {
      const rows = await Token.findAll({ where: { userId, tokenType: type }, order: [['id', 'DESC']], limit: type === 'access_cutoff' ? 1 : 500 });
      const row = rows.find(r => String(r.token).startsWith(key + '|'));
      if (row) {
        const value = String(row.token).slice(key.length + 1);
        revoked.set(key, value);
        misses.set(key, Date.now() + MISS_CACHE_MS);
        return value;
      }
    } catch (e) {
      console.warn('[TokenBlacklist] lookup failed:', e.message);
    }
  }
  if (misses.size > 20000) misses.clear();
  misses.set(key, Date.now() + MISS_CACHE_MS);
  return revoked.get(key) || null;
}

/** Revoke one access token (logout). */
async function blacklistAccessToken(token) {
  if (!token) return false;
  const d = jwt.decode(token) || {};
  const ttl = d.exp ? d.exp - Math.floor(Date.now() / 1000) : LONG_TTL;
  if (ttl <= 0) return true;
  return save(hashKey(token), d.userId || d.id, '1', 'access_blacklist', ttl);
}

/** Revoke every access token a user was issued before now (password reset, account deletion). */
async function revokeAccessTokensIssuedBefore(userId) {
  return save(cutoffKey(userId), userId, String(Math.floor(Date.now() / 1000)), 'access_cutoff', LONG_TTL);
}

async function isAccessTokenBlacklisted(token) {
  if (!token) return false;
  const d = jwt.decode(token) || {};
  const userId = d.userId || d.id;
  if (await lookup(hashKey(token), userId, 'access_blacklist')) return true;
  if (!userId) return false;
  const cutoff = Number(await lookup(cutoffKey(userId), userId, 'access_cutoff'));
  return !!cutoff && Number(d.iat || 0) < cutoff;
}

/** Synchronous check for socket handshakes: covers revocations made by this process. */
function isRevokedInMemory(token, decoded) {
  if (revoked.has(hashKey(token))) return true;
  const cutoff = Number(revoked.get(cutoffKey(decoded && (decoded.userId || decoded.id))));
  return !!cutoff && Number(decoded.iat || 0) < cutoff;
}

module.exports = { blacklistAccessToken, isAccessTokenBlacklisted, revokeAccessTokensIssuedBefore, isRevokedInMemory };
