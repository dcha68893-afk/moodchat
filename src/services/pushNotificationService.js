/**
 * pushNotificationService.js — Web Push (VAPID) + FCM-compatible notifications
 *
 * Implements:
 *  - Web Push API via VAPID (works on Chrome, Firefox, Edge, Safari 16.4+)
 *  - Notification grouping by conversation
 *  - Smart collapse: only latest message shown per chat
 *  - Mention notifications with priority
 *  - Silent background sync notifications
 *  - Reply-from-notification action
 *  - Mark-read-from-notification action
 *  - Notification analytics (delivery tracking)
 */

'use strict';

let webpush;
try {
  webpush = require('web-push');
} catch (e) {
  console.warn('[PushService] web-push not installed — push notifications disabled');
  webpush = null;
}

// ── VAPID key management ──────────────────────────────────────────────────────
let _vapidKeys = null;

function getVapidKeys() {
  if (_vapidKeys) return _vapidKeys;

  const pubKey  = process.env.VAPID_PUBLIC_KEY;
  const privKey = process.env.VAPID_PRIVATE_KEY;

  if (pubKey && privKey) {
    _vapidKeys = { publicKey: pubKey, privateKey: privKey };
  } else {
    // Auto-generate (development only — in prod set env vars and persist)
    if (webpush) {
      _vapidKeys = webpush.generateVAPIDKeys();
      console.warn('[PushService] ⚠️  No VAPID keys in env — generated ephemeral keys.');
      console.warn('[PushService]    Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY in .env for persistence.');
      console.warn('[PushService]    Public key:', _vapidKeys.publicKey);
    }
  }
  return _vapidKeys;
}

function initVapid() {
  if (!webpush) return false;
  const keys = getVapidKeys();
  if (!keys) return false;
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:admin@kynecta.com',
    keys.publicKey,
    keys.privateKey
  );
  console.log('[PushService] ✅ VAPID initialized');
  return true;
}

// ── Build notification payload ────────────────────────────────────────────────
function _buildPayload(type, data) {
  const payloads = {
    'message:new': {
      title:   data.senderName || 'New Message',
      body:    _truncate(data.content || 'Sent a message', 100),
      icon:    data.senderAvatar || '/icons/necpra-192.png',
      badge:   '/icons/necpra-192.png',
      tag:     `chat-${data.chatId}`,   // groups notifications per chat
      renotify: true,
      data: {
        type:    'message:new',
        chatId:  data.chatId,
        messageId: data.messageId,
        url:     `/chat.html?chatId=${data.chatId}`,
      },
      actions: [
        { action: 'reply',    title: '↩ Reply'      },
        { action: 'mark-read', title: '✓ Mark Read' },
      ],
    },
    'mention': {
      title:   `${data.senderName} mentioned you`,
      body:    _truncate(data.content || '', 100),
      icon:    data.senderAvatar || '/icons/necpra-192.png',
      badge:   '/icons/necpra-192.png',
      tag:     `mention-${data.chatId}-${data.messageId}`,
      data:    { type: 'mention', chatId: data.chatId, messageId: data.messageId, url: `/chat.html?chatId=${data.chatId}` },
      requireInteraction: true, // stays until dismissed
    },
    'duka:financing': {
      title:   data.title || 'NECPRA DUKA SMART',
      body:    _truncate(data.message || '', 140),
      icon:    '/icons/necpra-192.png',
      badge:   '/icons/necpra-192.png',
      tag:     `duka-fin-${data.kind || 'reminder'}`,
      data:    { type: 'duka:financing', kind: data.kind, url: '/duka.html' },
    },
    'reminder': {
      title:   'Reminder',
      body:    _truncate(data.text || '', 140),
      icon:    '/icons/necpra-192.png',
      badge:   '/icons/necpra-192.png',
      tag:     `reminder-${data.reminderId}`,
      requireInteraction: true,
      data:    { type: 'reminder', reminderId: data.reminderId, url: '/chat.html' },
    },
    'friend:request': {
      title:   `${data.fromName || 'Someone'} sent you a friend request`,
      body:    data.message || 'Wants to connect with you on Kynecta',
      icon:    data.fromAvatar || '/icons/necpra-192.png',
      badge:   '/icons/necpra-192.png',
      tag:     `friend-${data.requestId}`,
      data:    { type: 'friend:request', requestId: data.requestId, url: '/chat.html?tab=friends' },
    },
  };

  return payloads[type] || {
    title: 'Kynecta',
    body:  data.message || 'You have a new notification',
    icon:  '/icons/necpra-192.png',
    badge: '/icons/necpra-192.png',
    data:  { type, url: '/chat.html' },
  };
}

function _truncate(str, max) {
  if (!str) return '';
  return str.length > max ? str.slice(0, max - 1) + '…' : str;
}

// ── Core send function ────────────────────────────────────────────────────────
// initVapid() had no caller, so every web push went out unsigned and the browser's push service rejected it.
let _vapidReady = false;

async function sendToSubscription(subscription, payload) {
  if (!webpush) return false;
  try {
    if (!_vapidReady) _vapidReady = initVapid();
    await webpush.sendNotification(subscription, JSON.stringify(payload));
    return true;
  } catch (err) {
    // FIX-VAPID-MISMATCH-PRUNE: 410/404 = subscription genuinely expired/gone.
    // 401/403/400 = the push service rejected the request because it was
    // signed with a VAPID key that doesn't match the one this subscription
    // was registered under — exactly what happens if the server ever
    // restarted without persistent VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY env
    // vars (see getVapidKeys() above: falls back to a brand-new random
    // keypair on every restart otherwise). That subscription is just as
    // permanently dead as an expired one until the client re-subscribes —
    // previously these fell through to the generic branch below and were
    // never pruned, so the server kept retrying the same broken
    // subscription on every single message, forever, silently swallowing
    // the failure as "Send error: Received unexpected response code".
    if ([410, 404, 401, 403, 400].includes(err.statusCode)) {
      console.warn(`[PushService] Subscription unusable (HTTP ${err.statusCode}) — pruning`);
      return 'expired';
    }
    console.error(`[PushService] Send error (HTTP ${err.statusCode || '?'}):`, err.message);
    return false;
  }
}

// Automatic choice between app and website alerts: when Firebase has just accepted this alert for the person's
// installed Android app, skip their Android browser subscriptions. Otherwise the website alert is the fallback.
// Desktop browsers and iPhones always receive it.
async function _subscriptionsFor(userId, sequelize, appAccepted) {
  const q = (sql) => sequelize.query(sql, { replacements: { userId }, type: sequelize.QueryTypes.SELECT });
  let subs;
  try { subs = await q(`SELECT id, endpoint, p256dh, auth, "userAgent" FROM push_subscriptions WHERE "userId"=:userId`); }
  catch (_) { return q(`SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE "userId"=:userId`); }
  return appAccepted ? (subs || []).filter(s => !/Android/i.test(String(s.userAgent || ''))) : subs;
}

// ── Send to all user subscriptions ───────────────────────────────────────────
// FIX: sendToUser previously sent a push notification unconditionally to
// every subscribed device, never checking whether the recipient had turned
// off notifications for this category in Settings. messageNotifications /
// mentionNotifications / callNotifications were all fully wired end-to-end
// (saved, synced, displayed correctly) but never actually consulted by the
// one function that decides whether to push a notification. Also fetches
// notificationSound/notificationVibration here (same query, no extra DB
// hit) so they can ride along in the payload — the service worker runs in
// its own scope and can't easily ask the page for current settings, so
// this is the simplest reliable way to get the preference to it.
const NOTIFICATION_SETTING_KEY = {
  'message:new':    'messageNotifications',
  'mention':        'mentionNotifications',
};

async function _getRecipientNotificationPrefs(userId, type, sequelize) {
  const defaults = { enabled: true, sound: true, vibrate: true };
  try {
    const rows = await sequelize.query(
      `SELECT settings FROM "Users" WHERE id = :userId LIMIT 1`,
      { replacements: { userId }, type: sequelize.QueryTypes.SELECT }
    );
    const notif = rows?.[0]?.settings?.notifications || {};
    const settingKey = NOTIFICATION_SETTING_KEY[type];
    return {
      enabled: settingKey ? notif[settingKey] !== false : true,
      sound:   notif.notificationSound !== false,
      vibrate: notif.notificationVibration !== false,
    };
  } catch (_) {
    return defaults; // fail open — a lookup error shouldn't silently eat notifications
  }
}

async function sendToUser(userId, type, data, sequelize) {
  if (!webpush || !sequelize) return 0;

  const prefs = await _getRecipientNotificationPrefs(userId, type, sequelize);
  if (!prefs.enabled) return 0;

  const subs = type === 'duka:financing'
    ? await sequelize.query(`SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE "userId"=:userId`, { replacements: { userId }, type: sequelize.QueryTypes.SELECT })
    : await _subscriptionsFor(userId, sequelize, data && data.appAccepted);
  if (!subs || subs.length === 0) return 0;

  const payload   = _buildPayload(type, data);
  payload.silent  = !prefs.sound;
  payload.vibrate = prefs.vibrate ? [200, 100, 200] : [];
  const expired   = [];
  let delivered   = 0;   // returned so callers (e.g. DUKA instalment reminders) can log honestly

  await Promise.allSettled(subs.map(async (sub) => {
    const result = await sendToSubscription(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      payload
    );
    if (result === true) delivered++;
    if (result === 'expired') expired.push(sub.id);
  }));

  // Clean up expired subscriptions
  if (expired.length > 0) {
    await sequelize.query(
      `DELETE FROM push_subscriptions WHERE id IN (:ids)`,
      { replacements: { ids: expired } }
    ).catch(() => {});
  }
  return delivered;
}

// ── Everything that is not a direct message (groups, status, friend requests…) ──
async function sendGeneric(userId, payload, sequelize, appAccepted) {
  if (!webpush || !sequelize) return 0;
  const subs = await _subscriptionsFor(userId, sequelize, appAccepted);
  const expired = [];
  let delivered = 0;
  await Promise.allSettled((subs || []).map(async (sub) => {
    const result = await sendToSubscription(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
    if (result === true) delivered++;
    if (result === 'expired') expired.push(sub.id);
  }));
  if (expired.length) {
    await sequelize.query(`DELETE FROM push_subscriptions WHERE id IN (:ids)`, { replacements: { ids: expired } }).catch(() => {});
  }
  return delivered;
}

// ── New message notification ──────────────────────────────────────────────────
async function notifyNewMessage(recipientId, messageData, sequelize) {
  return sendToUser(recipientId, 'message:new', messageData, sequelize);
}

// ── Mention notification ──────────────────────────────────────────────────────
async function notifyMention(mentionedUserId, messageData, sequelize) {
  return sendToUser(mentionedUserId, 'mention', messageData, sequelize);
}

// ── Get VAPID public key (for service worker registration) ────────────────────
function getPublicKey() {
  const keys = getVapidKeys();
  return keys ? keys.publicKey : null;
}

module.exports = {
  initVapid,
  getPublicKey,
  sendToUser,
  sendGeneric,
  sendToSubscription,
  notifyNewMessage,
  notifyMention,
};
