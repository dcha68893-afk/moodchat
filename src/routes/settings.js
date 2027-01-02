const path = require('path');
const asyncHandler = require('express-async-handler');
// Per-request settings logs are debug-only (free-tier log volume). Enable with DEBUG_SETTINGS=1.
const debugLog = process.env.DEBUG_SETTINGS === '1' ? console.log.bind(console) : () => {};
const express = require('express');
const router = express.Router();
// ── CRITICAL: Inject global.__socketIO into req.io so all handlers can emit ──
router.use((req, _, next) => { if (!req.io) req.io = global.__socketIO || null; next(); });
const { apiRateLimiter } = require('../middleware/rateLimiter');
const { User, Settings, Friend, sequelize } = require('../models');
// FIX (500-ERRORS-LIVE-AUDIT): this file called a `getSequelize()` function
// (registration-pin routes, /devices/revoke-all) and referenced a bare
// `models` variable (`models.Friend` in /block-user, /unblock-user) that
// were never imported or defined anywhere in this file — both are plain
// ReferenceErrors, so every request to those 4 routes threw before doing
// any work and always returned a 500, regardless of input. The real
// Sequelize instance and the Friend model are already exported from
// '../models' (see models/index.js), so they're imported above instead.
function getSequelize() { return sequelize; }
const { Op } = require('sequelize');
const bcrypt = require('bcryptjs');
const emailService = require('../services/emailService');
const { hashPassword, comparePassword } = require('../utils/passwordUtils');
const multer = require('multer');
const cloudinaryService = require('../services/cloudinaryService');
// FIX (IDENTITY-CENTRALIZATION): this route (Settings -> Edit Profile) is
// the app's real master controller for avatar/cover/username/bio, but it
// only ever told the editor's OWN devices about a change (see
// _emitSettingsUpdated below, which targets `user:${userId}` only). Friends
// and group co-members never found out, so they kept seeing the old
// avatar/name/bio until they manually refreshed. This service fans the
// change out to everyone who can see this identity anywhere in the app.
const { broadcastIdentityUpdate } = require('../services/identityBroadcastService');
const { diffChangedFields } = require('../utils/identityNormalizer');

// Configure multer for file uploads
const storage = multer.memoryStorage();
const upload = multer({
    storage: storage,
    limits: {
        fileSize: 5 * 1024 * 1024, // 5MB
    },
    fileFilter: (req, file, cb) => {
        const allowedTypes = /jpeg|jpg|png|gif/;
        const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
        const mimetype = allowedTypes.test(file.mimetype);

        if (mimetype && extname) {
            return cb(null, true);
        } else {
            cb(new Error('Only image files are allowed'));
        }
    }
});

console.log('✅ Settings routes initialized');

// Helper function for safe database queries
const safeDbQuery = async (queryFn, defaultValue = null) => {
    try {
        return await queryFn();
    } catch (error) {
        console.error('Database query error:', error.message);
        return defaultValue;
    }
};

// Helper function to safely get user ID
const getUserId = (req) => {
    if (!req.user) {
        console.error('[Settings] req.user is undefined!');
        return null;
    }
    return req.user.userId || req.user.id;
};

// ─── Helper: emit settings_updated socket event to the requesting user ───────
function _emitSettingsUpdated(req, settingsPayload) {
    try {
        // FIX (IDENTITY-CENTRALIZATION): server.js only ever sets
        // `global.__io` (see src/server.js), so the __socketIO/io fallbacks
        // here were dead paths; also fall back to the webSocketService
        // singleton's own getIO(), which is the pattern the rest of the
        // codebase (controllers/callController.js, routes/friends.js, etc.)
        // already relies on, so this keeps working even if server.js's
        // global variable name changes again.
        let io = global.__socketIO || global.__io || global.io;
        if (!io) {
            try { io = require('../services/webSocketService').getIO(); } catch (_) {}
        }
        if (!io) return;
        const userId = getUserId(req);
        if (!userId) return;
        // Emit to all sockets for this user so every open tab/device receives the update
        [`user:${userId}`, `user_${userId}`, `user:${String(userId)}`, `user_${String(userId)}`].forEach(room => {
            io.to(room).emit('settings_updated', {
                type: 'settings_updated',
                userId,
                settings: settingsPayload,
                timestamp: Date.now()
            });
        });
    } catch (e) {
        console.warn('[Settings] Socket emit failed (non-critical):', e.message);
    }
}

// ─── Canonical global settings snapshot helpers ──────────────────────────────
const DEFAULT_SETTINGS = {
    appearance: {
        theme: 'light',
        accentColor: '#4F46E5',
        fontSize: 16,
        reduceMotion: false,
        language: 'en',
        timeFormat: '12h',
        dateFormat: 'mm/dd/yyyy'
    },
    notifications: {
        enabled: true,
        messageNotifications: true,
        emailNotifications: true,
        pushNotifications: true,
        groupNotifications: true,
        callNotifications: true,
        statusNotifications: true,
        friendRequestNotifications: true,
        notificationSound: true,
        notificationVibration: true,
        popupNotifications: true,
        doNotDisturb: false
    },
    privacy: {
        profileVisibility: 'everyone',
        photoVisibility: 'everyone',
        onlineStatus: true,
        lastSeen: 'everyone',
        readReceipts: true,
        typingIndicators: true,
        whoCanAddMe: 'everyone',
        contactDiscovery: true,
        statusVisibility: 'everyone'
    },
    chat: {
        wallpaper: 'default',
        enterKeySends: false,
        mediaDownload: 'wifi',
        autoDownloadMedia: true,
        saveMedia: false,
        disappearingMessages: 'off',
        fontSize: 'medium',
        bubbleStyle: 'default'
    },
    account: {
        displayName: 'User',
        username: 'user',
        email: '',
        avatar: null,
        coverPhoto: null,
        firstName: null,
        lastName: null,
        bio: null,
        loginAlerts: true,
        securityAlerts: true,
        autoBackup: false,
        backupFrequency: 'weekly',
        deleteAccountAfter: 'never'
    },
    advanced: {
        dataSaver: false,
        syncEnabled: true,
        offlineMode: true,
        debugMode: false,
        lowBandwidth: false
    },
    calls: {
        // FIX (friend-or-non-friend calling): this template default was
        // 'friends', out of sync with both the DB column's own default
        // ('everyone' — see src/models/Settings.js) and the actual
        // enforcement logic (CallSignalingService.js, which also defaults
        // unset to 'everyone'). A brand-new user whose settings got
        // populated from this template — rather than the DB default —
        // would silently start out restricted to friends-only calls,
        // contradicting the product decision that calls (and messages) are
        // allowed between any two users by default.
        whoCanCallMe: 'everyone',
        ringtone: 'default',
        callVibration: true,
        autoAnswer: false,
        autoReject: false,
        speakerDefault: false,
        videoQuality: 'auto',
        microphoneDefault: 'default',
        noiseCancellation: true,
        echoCancellation: true,
        liveReactions: true,
        inCallChat: true
    },
    groups: {
        groupInvitations: 'friends',
        groupPrivacy: 'public',
        groupAnnouncements: true,
        groupSpamDetection: true,
        memberWarnings: true,
        messageApproval: false,
        keywordFiltering: false,
        groupMediaDownload: true
    },
    friends: {
        friendSuggestions: true,
        nearbyDiscovery: false,
        friendCategories: true,
        trustScore: false
    },
    status: {
        visibility: 'everyone',
        autoDownloadMedia: true,
        moodAutoShare: false
    }
};

function _isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function _clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function _mergeDeep(target, source) {
    const base = _isObject(target) ? _clone(target) : {};
    if (!_isObject(source)) return base;

    Object.keys(source).forEach((key) => {
        const incoming = source[key];
        if (_isObject(incoming) && _isObject(base[key])) {
            base[key] = _mergeDeep(base[key], incoming);
        } else if (incoming !== undefined) {
            base[key] = _clone(incoming);
        }
    });

    return base;
}

function _normalizeFontSize(value) {
    if (value === 'small' || value === 'medium' || value === 'large') return value;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 'medium';
    if (numeric <= 14) return 'small';
    if (numeric >= 18) return 'large';
    return 'medium';
}

function _normalizeVisibility(value, fallback = 'everyone') {
    if (value === undefined || value === null || value === '') return fallback;
    const normalized = String(value).toLowerCase();
    if (normalized === 'public' || normalized === 'all') return 'everyone';
    // FIX (PRIVACY-FRIENDSONLY-NOT-RECOGNIZED): the settings UI dropdown
    // (settings-ui.js) sends and expects back the literal value
    // "friendsOnly" — this previously normalized to "contacts", which the
    // dropdown's `selected` check never matched, so the setting looked reset
    // to "Everyone" on every reload even when saved correctly. Normalize to
    // "friendsOnly" (the frontend's own canonical value) instead.
    if (normalized === 'friends' || normalized === 'contacts' || normalized === 'friendsonly') return 'friendsOnly';
    if (normalized === 'nobody' || normalized === 'none') return 'nobody';
    if (normalized === 'everyone') return 'everyone';
    return fallback;
}

function _normalizeLastSeen(value) {
    if (value === true) return 'everyone';
    if (value === false) return 'nobody';
    return _normalizeVisibility(value, 'everyone');
}

function _ensureTheme(value) {
    if (value === 'system') return 'auto';
    return ['light', 'dark', 'auto'].includes(value) ? value : 'light';
}

function _normalizeLanguage(value) {
    const allowed = ['en', 'sw', 'es', 'fr', 'de', 'ar', 'zh', 'ja', 'ru'];
    return allowed.includes(value) ? value : 'en';
}

function _buildSettingsResponse(user, settingsRow) {
    const userData = user && user.toJSON ? user.toJSON() : (user || {});
    const row = settingsRow && settingsRow.toJSON ? settingsRow.toJSON() : (settingsRow || {});
    const userSettings = _isObject(userData.settings) ? userData.settings : {};
    const priv = _mergeDeep({}, row.privacy || {});
    const chatPrefs = _mergeDeep({}, row.chatPreferences || {});
    const snapshot = _mergeDeep(DEFAULT_SETTINGS, userSettings);

    const theme = _ensureTheme(row.theme || userData.theme || snapshot.appearance.theme);
    const language = _normalizeLanguage(row.language || userData.language || snapshot.appearance.language);
    const fontSize = _normalizeFontSize(
        (snapshot.chat && snapshot.chat.fontSize)
        || row.fontSize
        || (snapshot.appearance && snapshot.appearance.fontSize)
    );
    const profileVisibility = _normalizeVisibility(
        snapshot.privacy && (snapshot.privacy.profileVisibility || snapshot.privacy.photoVisibility),
        _normalizeVisibility(priv.profileVisibility, 'everyone')
    );
    const statusVisibility = _normalizeVisibility(
        snapshot.privacy && snapshot.privacy.statusVisibility,
        _normalizeVisibility(priv.statusVisibility, 'everyone')
    );
    const lastSeen = _normalizeLastSeen(
        snapshot.privacy && snapshot.privacy.lastSeen !== undefined ? snapshot.privacy.lastSeen : priv.lastSeen
    );
    const notificationsEnabled = (row.notificationsEnabled !== false) && snapshot.notifications.enabled !== false;
    const soundEnabled = (row.soundEnabled !== false) && snapshot.notifications.notificationSound !== false && notificationsEnabled;
    const vibrationEnabled = (row.vibrationEnabled !== false) && snapshot.notifications.notificationVibration !== false;
    const autoDownloadMedia = (row.autoDownload !== false) && snapshot.chat.autoDownloadMedia !== false;

    return _mergeDeep(snapshot, {
        appearance: {
            theme,
            language,
            accentColor: row.accentColor || snapshot.appearance.accentColor || '#4F46E5',
            fontSize: fontSize === 'small' ? 14 : fontSize === 'large' ? 18 : 16
        },
        notifications: {
            enabled: notificationsEnabled,
            messageNotifications: notificationsEnabled && snapshot.notifications.messageNotifications !== false,
            emailNotifications: row.emailNotifications !== false && snapshot.notifications.emailNotifications !== false,
            pushNotifications: row.pushNotifications !== false && snapshot.notifications.pushNotifications !== false,
            groupNotifications: notificationsEnabled && snapshot.notifications.groupNotifications !== false,
            callNotifications: notificationsEnabled && snapshot.notifications.callNotifications !== false,
            statusNotifications: notificationsEnabled && snapshot.notifications.statusNotifications !== false,
            friendRequestNotifications: notificationsEnabled && snapshot.notifications.friendRequestNotifications !== false,
            notificationSound: soundEnabled,
            notificationVibration: vibrationEnabled,
            popupNotifications: notificationsEnabled && snapshot.notifications.popupNotifications !== false,
            doNotDisturb: snapshot.notifications.doNotDisturb === true
        },
        privacy: {
            profileVisibility,
            photoVisibility: profileVisibility,
            onlineStatus: priv.onlineStatus !== false && snapshot.privacy.onlineStatus !== false,
            lastSeen,
            readReceipts: priv.readReceipts !== false && snapshot.privacy.readReceipts !== false,
            typingIndicators: priv.typingIndicators !== false && snapshot.privacy.typingIndicators !== false,
            canMessageMe: priv.canMessageMe || snapshot.privacy.canMessageMe || 'everyone',
            whoCanAddMe: priv.whoCanAddMe || snapshot.privacy.whoCanAddMe || 'everyone',
            contactDiscovery: priv.contactDiscovery !== false && snapshot.privacy.contactDiscovery !== false,
            statusVisibility
        },
        chat: {
            wallpaper: chatPrefs.wallpaper || snapshot.chat.wallpaper || 'default',
            enterKeySends: chatPrefs.enterToSend === true || snapshot.chat.enterKeySends === true,
            mediaDownload: autoDownloadMedia ? (snapshot.chat.mediaDownload || 'wifi') : 'never',
            autoDownloadMedia,
            saveMedia: chatPrefs.saveToGallery === true || snapshot.chat.saveMedia === true,
            disappearingMessages: snapshot.chat.disappearingMessages || 'off',
            fontSize,
            bubbleStyle: chatPrefs.bubbleStyle || snapshot.chat.bubbleStyle || 'default'
        },
        account: {
            id: userData.id,
            displayName: userData.username || snapshot.account.displayName || 'User',
            username: userData.username || snapshot.account.username || 'user',
            email: userData.email || snapshot.account.email || '',
            avatar: userData.avatar || snapshot.account.avatar || null,
            coverPhoto: userData.coverPhoto || snapshot.account.coverPhoto || null,
            firstName: userData.firstName || snapshot.account.firstName || null,
            lastName: userData.lastName || snapshot.account.lastName || null,
            bio: userData.bio || snapshot.account.bio || null,
            loginAlerts: snapshot.account.loginAlerts !== false,
            securityAlerts: snapshot.account.securityAlerts !== false,
            autoBackup: snapshot.account.autoBackup === true,
            backupFrequency: snapshot.account.backupFrequency || 'weekly',
            deleteAccountAfter: snapshot.account.deleteAccountAfter || 'never'
        },
        advanced: {
            dataSaver: row.dataSaver === true || snapshot.advanced.dataSaver === true,
            syncEnabled: snapshot.advanced.syncEnabled !== false,
            offlineMode: snapshot.advanced.offlineMode !== false,
            debugMode: snapshot.advanced.debugMode === true,
            lowBandwidth: snapshot.advanced.lowBandwidth === true
        },
        calls: {
            // FIX (friend-or-non-friend calling): same inconsistency as the
            // template default above — this fallback (used when an existing
            // row/snapshot has no explicit value) must also be 'everyone' to
            // match the DB default and actual enforcement, not 'friends'.
            whoCanCallMe: snapshot.calls.whoCanCallMe || 'everyone',
            ringtone: chatPrefs.ringtone || snapshot.calls.ringtone || 'default',
            callVibration: chatPrefs.callVibration !== false && snapshot.calls.callVibration !== false,
            autoAnswer: snapshot.calls.autoAnswer === true,
            autoReject: snapshot.calls.autoReject === true,
            speakerDefault: snapshot.calls.speakerDefault === true,
            videoQuality: chatPrefs.mediaQuality || snapshot.calls.videoQuality || 'auto',
            microphoneDefault: snapshot.calls.microphoneDefault || 'default',
            noiseCancellation: snapshot.calls.noiseCancellation !== false,
            echoCancellation: snapshot.calls.echoCancellation !== false,
            liveReactions: snapshot.calls.liveReactions !== false,
            inCallChat: snapshot.calls.inCallChat !== false
        },
        status: {
            visibility: statusVisibility,
            autoDownloadMedia,
            moodAutoShare: snapshot.status.moodAutoShare === true
        },
        theme,
        language,
        notification_enabled: notificationsEnabled,
        ringtone_enabled: soundEnabled,
        dark_mode: theme === 'dark',
        privacy_last_seen: lastSeen,
        privacy_profile_photo: profileVisibility,
        privacy_status: statusVisibility,
        read_receipts: priv.readReceipts !== false && snapshot.privacy.readReceipts !== false,
        auto_download_media: autoDownloadMedia,
        font_size: fontSize,
        wallpaper: chatPrefs.wallpaper || snapshot.chat.wallpaper || 'default'
    });
}

async function _getUserAndSettings(userId) {
    const user = await safeDbQuery(
        () => User.findByPk(userId, {
            attributes: ['id', 'username', 'email', 'avatar', 'coverPhoto', 'firstName', 'lastName', 'bio', 'theme', 'language', 'settings']
        }),
        null
    );

    let settingsRow = null;
    if (Settings) {
        const defaults = {
            userId,
            theme: 'light',
            language: 'en',
            notificationsEnabled: true,
            emailNotifications: true,
            pushNotifications: true,
            soundEnabled: true,
            vibrationEnabled: true,
            accentColor: '#4F46E5',
            fontSize: 'medium',
            timezone: 'UTC',
            dataSaver: false,
            autoDownload: true,
            privacy: {
                profileVisibility: 'everyone',
                readReceipts: true,
                typingIndicators: true,
                onlineStatus: true,
                lastSeen: 'everyone',
                whoCanAddMe: 'everyone',
                statusVisibility: 'everyone',
                contactDiscovery: true
            },
            chatPreferences: {
                enterToSend: false,
                mediaQuality: 'auto',
                saveToGallery: false,
                messageBackup: true,
                wallpaper: 'default',
                bubbleStyle: 'default',
                ringtone: 'default',
                callVibration: true
            }
        };
        const [row] = await Settings.findOrCreate({ where: { userId }, defaults });
        settingsRow = row;
    }

    return { user, settingsRow };
}

function _preparePartialSettingsUpdate(body) {
    const source = _isObject(body) ? body : {};
    const partial = _mergeDeep({}, source);

    if (source.theme || source.language || source.dark_mode !== undefined || source.font_size || source.accentColor || source.accent_color) {
        partial.appearance = _mergeDeep(partial.appearance || {}, {});
        if (source.theme) partial.appearance.theme = source.theme;
        if (source.dark_mode === true) partial.appearance.theme = 'dark';
        if (source.dark_mode === false && !source.theme) partial.appearance.theme = 'light';
        if (source.language) partial.appearance.language = source.language;
        if (source.accentColor) partial.appearance.accentColor = source.accentColor;
        if (source.accent_color) partial.appearance.accentColor = source.accent_color;
        if (source.font_size) partial.appearance.fontSize = source.font_size;
    }

    if (source.notification_enabled !== undefined || source.ringtone_enabled !== undefined || source.notificationsEnabled !== undefined) {
        partial.notifications = _mergeDeep(partial.notifications || {}, {});
        if (source.notification_enabled !== undefined) partial.notifications.enabled = source.notification_enabled !== false;
        if (source.notificationsEnabled !== undefined) partial.notifications.enabled = source.notificationsEnabled !== false;
        if (source.ringtone_enabled !== undefined) partial.notifications.notificationSound = source.ringtone_enabled !== false;
    }

    if (source.privacy_last_seen || source.privacy_profile_photo || source.privacy_status || source.read_receipts !== undefined) {
        partial.privacy = _mergeDeep(partial.privacy || {}, {});
        if (source.privacy_last_seen) partial.privacy.lastSeen = source.privacy_last_seen;
        if (source.privacy_profile_photo) {
            partial.privacy.profileVisibility = source.privacy_profile_photo;
            partial.privacy.photoVisibility = source.privacy_profile_photo;
        }
        if (source.privacy_status) partial.privacy.statusVisibility = source.privacy_status;
        if (source.read_receipts !== undefined) partial.privacy.readReceipts = source.read_receipts !== false;
    }

    if (source.auto_download_media !== undefined || source.wallpaper || source.font_size || source.chat_settings) {
        partial.chat = _mergeDeep(partial.chat || {}, source.chat_settings || {});
        if (source.auto_download_media !== undefined) partial.chat.autoDownloadMedia = source.auto_download_media !== false;
        if (source.wallpaper) partial.chat.wallpaper = source.wallpaper;
        if (source.font_size) partial.chat.fontSize = source.font_size;
    }

    if (source.call_settings) {
        partial.calls = _mergeDeep(partial.calls || {}, source.call_settings);
    }

    if (source.fontSize !== undefined) {
        partial.chat = _mergeDeep(partial.chat || {}, { fontSize: source.fontSize });
    }

    return partial;
}

async function _persistSettingsSnapshot(userId, partialPayload) {
    const prepared = _preparePartialSettingsUpdate(partialPayload);
    const { user, settingsRow } = await _getUserAndSettings(userId);
    const userData = user && user.toJSON ? user.toJSON() : (user || {});
    const rowData = settingsRow && settingsRow.toJSON ? settingsRow.toJSON() : (settingsRow || {});
    const current = _buildSettingsResponse(user, settingsRow);
    const snapshot = _mergeDeep(current, prepared || {});

    const normalized = _buildSettingsResponse(
        {
            ...userData,
            settings: snapshot,
            theme: snapshot.appearance && snapshot.appearance.theme,
            language: snapshot.appearance && snapshot.appearance.language
        },
        {
            ...rowData,
            theme: snapshot.appearance && snapshot.appearance.theme,
            language: snapshot.appearance && snapshot.appearance.language,
            accentColor: snapshot.appearance && snapshot.appearance.accentColor,
            fontSize: _normalizeFontSize(snapshot.chat && snapshot.chat.fontSize),
            notificationsEnabled: snapshot.notifications && snapshot.notifications.enabled !== false && snapshot.notifications.messageNotifications !== false,
            emailNotifications: snapshot.notifications && snapshot.notifications.emailNotifications !== false,
            pushNotifications: snapshot.notifications && snapshot.notifications.pushNotifications !== false,
            soundEnabled: snapshot.notifications && snapshot.notifications.notificationSound !== false,
            vibrationEnabled: snapshot.notifications && snapshot.notifications.notificationVibration !== false,
            dataSaver: snapshot.advanced && snapshot.advanced.dataSaver === true,
            autoDownload: snapshot.chat && snapshot.chat.autoDownloadMedia !== false,
            privacy: {
                profileVisibility: snapshot.privacy && (snapshot.privacy.profileVisibility || snapshot.privacy.photoVisibility),
                readReceipts: snapshot.privacy && snapshot.privacy.readReceipts !== false,
                typingIndicators: snapshot.privacy && snapshot.privacy.typingIndicators !== false,
                canMessageMe: snapshot.privacy && snapshot.privacy.canMessageMe || 'everyone',
                onlineStatus: snapshot.privacy && snapshot.privacy.onlineStatus !== false,
                lastSeen: snapshot.privacy && snapshot.privacy.lastSeen,
                whoCanAddMe: snapshot.privacy && snapshot.privacy.whoCanAddMe,
                statusVisibility: snapshot.privacy && snapshot.privacy.statusVisibility,
                contactDiscovery: snapshot.privacy && snapshot.privacy.contactDiscovery !== false
            },
            chatPreferences: {
                enterToSend: snapshot.chat && snapshot.chat.enterKeySends === true,
                mediaQuality: (snapshot.calls && snapshot.calls.videoQuality) || 'auto',
                saveToGallery: snapshot.chat && snapshot.chat.saveMedia === true,
                messageBackup: true,
                wallpaper: snapshot.chat && snapshot.chat.wallpaper,
                bubbleStyle: snapshot.chat && snapshot.chat.bubbleStyle,
                ringtone: snapshot.calls && snapshot.calls.ringtone,
                callVibration: snapshot.calls && snapshot.calls.callVibration !== false
            }
        }
    );

    if (user) {
        await user.update({
            theme: normalized.appearance.theme,
            language: normalized.appearance.language,
            settings: normalized
        });
    }

    if (settingsRow) {
        await settingsRow.update({
            theme: normalized.appearance.theme,
            language: normalized.appearance.language,
            accentColor: normalized.appearance.accentColor,
            fontSize: _normalizeFontSize(normalized.chat.fontSize),
            notificationsEnabled: normalized.notifications.enabled !== false && normalized.notifications.messageNotifications !== false,
            emailNotifications: normalized.notifications.emailNotifications !== false,
            pushNotifications: normalized.notifications.pushNotifications !== false,
            soundEnabled: normalized.notifications.notificationSound !== false,
            vibrationEnabled: normalized.notifications.notificationVibration !== false,
            dataSaver: normalized.advanced.dataSaver === true,
            autoDownload: normalized.chat.autoDownloadMedia !== false,
            privacy: {
                profileVisibility: normalized.privacy.profileVisibility,
                readReceipts: normalized.privacy.readReceipts !== false,
                typingIndicators: normalized.privacy.typingIndicators !== false,
                canMessageMe: normalized.privacy.canMessageMe || 'everyone',
                onlineStatus: normalized.privacy.onlineStatus !== false,
                lastSeen: normalized.privacy.lastSeen,
                whoCanAddMe: normalized.privacy.whoCanAddMe,
                statusVisibility: normalized.privacy.statusVisibility,
                contactDiscovery: normalized.privacy.contactDiscovery !== false
            },
            chatPreferences: {
                enterToSend: normalized.chat.enterKeySends === true,
                mediaQuality: normalized.calls.videoQuality || 'auto',
                saveToGallery: normalized.chat.saveMedia === true,
                messageBackup: true,
                wallpaper: normalized.chat.wallpaper,
                bubbleStyle: normalized.chat.bubbleStyle,
                ringtone: normalized.calls.ringtone,
                callVibration: normalized.calls.callVibration !== false
            }
        });
    }

    return normalized;
}

const getSettingsHandler = asyncHandler(async (req, res) => {
    const userId = getUserId(req);
    if (!userId) {
        return res.status(401).json({ status: 'error', message: 'Authentication required' });
    }

    const { user, settingsRow } = await _getUserAndSettings(userId);
    const settingsPayload = _buildSettingsResponse(user, settingsRow);

    debugLog('[Settings] Loaded settings for user:', userId);
    return res.status(200).json({
        success: true,
        status: 'success',
        data: { settings: settingsPayload }
    });
});

const updateProfileHandler = asyncHandler(async (req, res) => {
    const userId = getUserId(req);
    if (!userId) {
        return res.status(401).json({ status: 'error', message: 'Authentication required' });
    }

    const { displayName, username, bio, theme, language, firstName, lastName, profileVisibility } = req.body || {};
    const updateData = {};

    // FIX: displayName was previously written into updateData.username, silently
    // overwriting the user's login username whenever they edited the separate
    // "Display Name" field in the UI. There is no real displayName column on
    // Users (it's a virtual `${firstName} ${lastName}`.trim() || username) —
    // map it to firstName instead, which actually feeds that computed value,
    // and leave username alone unless the user explicitly changes the
    // Username field.
    if (displayName !== undefined && firstName === undefined) updateData.firstName = displayName;
    if (username !== undefined) updateData.username = username;
    if (bio !== undefined) updateData.bio = bio;
    if (theme !== undefined) updateData.theme = _ensureTheme(theme);
    if (language !== undefined) updateData.language = _normalizeLanguage(language);
    if (firstName !== undefined) updateData.firstName = firstName;
    if (lastName !== undefined) updateData.lastName = lastName;

    const { photoUrl } = req.body || {};
    // FIX (silent-photo-save-failure): every branch below used to swallow
    // upload failures — log-only in the catch, or just skip setting
    // updateData.avatar when uploadToCloudinary() returns null (which it
    // does silently, with no exception, whenever Cloudinary isn't
    // configured on the server — see cloudinaryService.js _load()). The
    // handler then fell through to its normal 200 "Profile updated
    // successfully" response regardless, so a manually-uploaded photo could
    // silently never reach the database while the UI reported success.
    // Google-login avatars never hit this path at all (authService.js writes
    // payload.picture straight into the avatar column), which is why only
    // manual uploads were affected. Track failures here so the response can
    // reflect what actually happened.
    let avatarUploadError = null;
    let coverUploadError = null;

    if (req.file) {
        try {
            // FIX: was importing 'uploadToCloudinary' from '../utils/fileUpload',
            // which exports a multer instance, not this function — the
            // destructure silently produced undefined, the call threw, and the
            // catch below swallowed it, so avatar upload never worked even
            // when a real multipart file arrived. The real implementation is
            // uploadUserAvatar() in services/cloudinaryService.js, whose
            // result shape is { url, publicId, ... }, not { secure_url }.
            const { uploadUserAvatar, isConfigured } = require('../services/cloudinaryService');
            const uploadResult = await uploadUserAvatar(req.file.buffer, userId);
            if (uploadResult && uploadResult.url) {
                updateData.avatar = uploadResult.url;
            } else {
                avatarUploadError = isConfigured() ? 'Photo upload failed' : 'Photo upload is not configured on this server';
            }
        } catch (uploadError) {
            console.error('Error uploading avatar:', uploadError);
            avatarUploadError = 'Photo upload failed';
        }
    } else if (typeof photoUrl === 'string' && photoUrl.startsWith('data:image/')) {
        // Settings is loaded in an iframe that relays every request through
        // the parent window as JSON (see app.realtime.socket.js / chat.html's
        // API_REQUEST handler) — there's no multipart upload path from there,
        // so the frontend sends the photo as a base64 data URL instead.
        // Decode it here and route it through the same Cloudinary upload.
        try {
            const { uploadUserAvatar, isConfigured } = require('../services/cloudinaryService');
            const matches = photoUrl.match(/^data:image\/(\w+);base64,(.+)$/);
            if (matches) {
                const buffer = Buffer.from(matches[2], 'base64');
                if (buffer.length > 10 * 1024 * 1024) {
                    return res.status(413).json({ status: 'error', success: false, message: 'Photo too large (max 10MB)' });
                }
                const uploadResult = await uploadUserAvatar(buffer, userId);
                if (uploadResult && uploadResult.url) {
                    updateData.avatar = uploadResult.url;
                } else {
                    avatarUploadError = isConfigured() ? 'Photo upload failed' : 'Photo upload is not configured on this server';
                }
            } else {
                avatarUploadError = 'Invalid image data';
            }
        } catch (uploadError) {
            console.error('Error uploading avatar from data URL:', uploadError);
            avatarUploadError = 'Photo upload failed';
        }
    } else if (photoUrl === '') {
        // Explicit removal (removePhoto() sends photoUrl: '')
        updateData.avatar = '';
    }

    // NEW: cover photo (banner), same base64-relay pattern as the avatar
    // handling above — settings.html runs in an iframe with no real
    // multipart upload path, so the frontend sends a base64 data URL.
    const { coverPhotoUrl } = req.body || {};
    if (typeof coverPhotoUrl === 'string' && coverPhotoUrl.startsWith('data:image/')) {
        try {
            const { isConfigured } = require('../services/cloudinaryService');
            const matches = coverPhotoUrl.match(/^data:image\/(\w+);base64,(.+)$/);
            if (matches) {
                const buffer = Buffer.from(matches[2], 'base64');
                if (buffer.length > 10 * 1024 * 1024) {
                    return res.status(413).json({ status: 'error', success: false, message: 'Cover photo too large (max 10MB)' });
                }
                const uploadResult = await cloudinaryService.uploadToCloudinary(buffer, {
                    folder: 'necpa/user-covers',
                    publicId: `user_${userId}_cover`,
                    width: 1600,
                    height: 600,
                    crop: 'fill',
                });
                if (uploadResult && uploadResult.url) {
                    updateData.coverPhoto = uploadResult.url;
                } else {
                    coverUploadError = isConfigured() ? 'Cover photo upload failed' : 'Photo upload is not configured on this server';
                }
            } else {
                coverUploadError = 'Invalid image data';
            }
        } catch (uploadError) {
            console.error('Error uploading cover photo from data URL:', uploadError);
            coverUploadError = 'Cover photo upload failed';
        }
    } else if (coverPhotoUrl === '') {
        updateData.coverPhoto = '';
    }

    // FIX: if this request's ONLY purpose was the photo/cover upload and it
    // failed, respond with a real error instead of the generic 200 below —
    // otherwise the frontend (and OfflineQueue) has no way to tell a genuine
    // failure apart from success. settings-ui.js always sends photoUrl and
    // coverPhotoUrl as their own dedicated requests (see savePhoto() /
    // saveCoverPhoto() in settings-ui.js), so if the only field submitted
    // for this request was the failed image, nothing else in updateData was
    // ever going to be set — safe to fail the whole request.
    const requestedOnlyPhoto = avatarUploadError && Object.keys(updateData).length === 0 &&
        displayName === undefined && username === undefined && bio === undefined &&
        theme === undefined && language === undefined && firstName === undefined &&
        lastName === undefined && profileVisibility === undefined && coverPhotoUrl === undefined;
    const requestedOnlyCover = coverUploadError && Object.keys(updateData).length === 0 &&
        displayName === undefined && username === undefined && bio === undefined &&
        theme === undefined && language === undefined && firstName === undefined &&
        lastName === undefined && profileVisibility === undefined && photoUrl === undefined;
    if (requestedOnlyPhoto || requestedOnlyCover) {
        return res.status(502).json({
            status: 'error',
            success: false,
            message: avatarUploadError || coverUploadError,
            code: 'PHOTO_UPLOAD_FAILED'
        });
    }

    if (Object.keys(updateData).length > 0) {
        await User.update(updateData, { where: { id: userId } });
    }

    const updatedUser = await User.findByPk(userId, {
        attributes: ['id', 'username', 'email', 'avatar', 'coverPhoto', 'firstName', 'lastName', 'bio', 'theme', 'language', 'settings', 'isVerified', 'status', 'lastSeen']
    });

    // FIX (IDENTITY-CENTRALIZATION): propagate to everyone who can see this
    // user (friends + group co-members), not just the editor's own tabs.
    // Runs in addition to, not instead of, the existing settings_updated
    // emit below (that one stays for the owner's own-device sync/back-compat).
    const changedIdentityFields = diffChangedFields(null, updateData);
    if (changedIdentityFields.length) {
        broadcastIdentityUpdate(userId, updatedUser, changedIdentityFields).catch(() => {});
    }

    const settingsPayload = await _persistSettingsSnapshot(userId, {
        appearance: {
            theme: updatedUser && updatedUser.theme,
            language: updatedUser && updatedUser.language
        },
        account: {
            displayName: updatedUser && updatedUser.username,
            username: updatedUser && updatedUser.username,
            email: updatedUser && updatedUser.email,
            avatar: updatedUser && updatedUser.avatar,
            coverPhoto: updatedUser && updatedUser.coverPhoto,
            firstName: updatedUser && updatedUser.firstName,
            lastName: updatedUser && updatedUser.lastName,
            bio: updatedUser && updatedUser.bio
        },
        // FIX (PROFILE-VISIBILITY-DROPPED): the settings UI sends
        // profileVisibility through PUT /api/settings/profile (section:
        // 'profile' → this same endpoint, see settings-core.js
        // _sendUpdateToBackend), but this handler never read it from the
        // body at all — it was silently discarded on every save, so
        // "Friends Only" / "Nobody" never actually persisted no matter how
        // many times the user picked it.
        ...(profileVisibility !== undefined ? {
            privacy: {
                profileVisibility: _normalizeVisibility(profileVisibility),
                photoVisibility: _normalizeVisibility(profileVisibility),
            }
        } : {})
    });

    _emitSettingsUpdated(req, settingsPayload);
    debugLog('[Settings] Saved profile settings for user:', userId);

    const uploadWarnings = {};
    if (avatarUploadError) uploadWarnings.avatar = avatarUploadError;
    if (coverUploadError) uploadWarnings.coverPhoto = coverUploadError;

    return res.status(200).json({
        success: true,
        status: 'success',
        message: 'Profile updated successfully',
        data: { profile: updatedUser, settings: settingsPayload },
        ...(Object.keys(uploadWarnings).length ? { warnings: uploadWarnings } : {})
    });
});

const updateNotificationsHandler = asyncHandler(async (req, res) => {
    const userId = getUserId(req);
    if (!userId) {
        return res.status(401).json({ status: 'error', message: 'Authentication required' });
    }

    const payload = _isObject(req.body && req.body.notifications) ? req.body.notifications : (req.body || {});
    const settingsPayload = await _persistSettingsSnapshot(userId, { notifications: payload });

    _emitSettingsUpdated(req, settingsPayload);
    debugLog('[Settings] Saved notification settings for user:', userId);

    return res.status(200).json({
        success: true,
        status: 'success',
        message: 'Notification settings updated',
        data: { settings: settingsPayload, notifications: settingsPayload.notifications }
    });
});

const updateThemeHandler = asyncHandler(async (req, res) => {
    const userId = getUserId(req);
    if (!userId) {
        return res.status(401).json({ status: 'error', message: 'Authentication required' });
    }

    const theme = _ensureTheme(req.body && req.body.theme);
    if (!theme) {
        return res.status(400).json({ status: 'error', message: 'Invalid theme selection' });
    }

    const settingsPayload = await _persistSettingsSnapshot(userId, { appearance: { theme } });
    _emitSettingsUpdated(req, settingsPayload);
    debugLog('[Settings] Saved theme for user:', userId, theme);

    return res.status(200).json({
        success: true,
        status: 'success',
        message: 'Theme updated successfully',
        data: { theme, settings: settingsPayload }
    });
});

const updateLanguageHandler = asyncHandler(async (req, res) => {
    const userId = getUserId(req);
    if (!userId) {
        return res.status(401).json({ status: 'error', message: 'Authentication required' });
    }

    const language = _normalizeLanguage(req.body && req.body.language);
    const settingsPayload = await _persistSettingsSnapshot(userId, { appearance: { language } });
    _emitSettingsUpdated(req, settingsPayload);
    debugLog('[Settings] Saved language for user:', userId, language);

    return res.status(200).json({
        success: true,
        status: 'success',
        message: 'Language updated successfully',
        data: { language, settings: settingsPayload }
    });
});

const updatePrivacyHandler = asyncHandler(async (req, res) => {
    const userId = getUserId(req);
    if (!userId) {
        return res.status(401).json({ status: 'error', message: 'Authentication required' });
    }

    const payload = _isObject(req.body && req.body.privacy) ? req.body.privacy : (req.body || {});
    const settingsPayload = await _persistSettingsSnapshot(userId, { privacy: payload });

    _emitSettingsUpdated(req, settingsPayload);

    // FIX (IDENTITY-CENTRALIZATION): profileVisibility/onlineStatusVisibility
    // control what friends/groups are ALLOWED to see of this identity —
    // tell them immediately so a stricter setting takes effect without
    // waiting for their next full refetch.
    if (payload && (payload.profileVisibility !== undefined || payload.onlineStatusVisibility !== undefined || payload.lastSeenVisibility !== undefined)) {
        const user = await User.findByPk(userId, { attributes: ['id', 'username', 'avatar', 'coverPhoto', 'bio', 'firstName', 'lastName', 'isVerified', 'status', 'lastSeen'] });
        if (user) broadcastIdentityUpdate(userId, user, ['privacy']).catch(() => {});
    }
    debugLog('[Settings] Saved privacy settings for user:', userId);

    return res.status(200).json({
        success: true,
        status: 'success',
        message: 'Privacy settings updated',
        data: { settings: settingsPayload, privacy: settingsPayload.privacy }
    });
});

const updateAllSettingsHandler = asyncHandler(async (req, res) => {
    const userId = getUserId(req);
    if (!userId) {
        return res.status(401).json({ status: 'error', message: 'Authentication required' });
    }

    const settingsPayload = await _persistSettingsSnapshot(userId, req.body || {});
    _emitSettingsUpdated(req, settingsPayload);
    debugLog('[Settings] Saved full settings snapshot for user:', userId);

    return res.status(200).json({
        success: true,
        status: 'success',
        message: 'Settings updated successfully',
        data: { settings: settingsPayload }
    });
});

const resetSettingsHandler = asyncHandler(async (req, res) => {
    const userId = getUserId(req);
    if (!userId) {
        return res.status(401).json({ status: 'error', message: 'Authentication required' });
    }

    const settingsPayload = await _persistSettingsSnapshot(userId, _clone(DEFAULT_SETTINGS));
    _emitSettingsUpdated(req, settingsPayload);
    debugLog('[Settings] Reset settings for user:', userId);

    return res.status(200).json({
        success: true,
        status: 'success',
        message: 'Settings reset successfully',
        data: { settings: settingsPayload }
    });
});

router.get('/', apiRateLimiter, getSettingsHandler);
router.put('/profile', apiRateLimiter, upload.single('avatar'), updateProfileHandler);
router.patch('/profile', apiRateLimiter, upload.single('avatar'), updateProfileHandler);
router.put('/notifications', apiRateLimiter, updateNotificationsHandler);
router.patch('/notifications', apiRateLimiter, updateNotificationsHandler);
router.put('/theme', apiRateLimiter, updateThemeHandler);
router.patch('/theme', apiRateLimiter, updateThemeHandler);
router.put('/language', apiRateLimiter, updateLanguageHandler);
router.patch('/language', apiRateLimiter, updateLanguageHandler);
router.put('/privacy', apiRateLimiter, updatePrivacyHandler);
router.patch('/privacy', apiRateLimiter, updatePrivacyHandler);
router.put('/', apiRateLimiter, updateAllSettingsHandler);
router.patch('/', apiRateLimiter, updateAllSettingsHandler);
router.post('/reset', apiRateLimiter, resetSettingsHandler);
// Change password
router.post(
    '/change-password',
    apiRateLimiter,
    asyncHandler(async (req, res) => {
        try {
            const userId = getUserId(req);
            
            if (!userId) {
                return res.status(401).json({
                    status: 'error',
                    message: 'Authentication required'
                });
            }
            
            const { currentPassword, newPassword, confirmPassword } = req.body;

            if (!newPassword || !confirmPassword) {
                return res.status(400).json({
                    status: 'error',
                    message: 'New password and confirmation are required'
                });
            }

            if (newPassword !== confirmPassword) {
                return res.status(400).json({
                    status: 'error',
                    message: 'New passwords do not match'
                });
            }

            if (newPassword.length < 8) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Password must be at least 8 characters long'
                });
            }

            const user = await User.findByPk(userId);

            if (!user) {
                return res.status(404).json({
                    status: 'error',
                    message: 'User not found'
                });
            }

            // FIX (Google-only accounts locked out of Change Password): a
            // Google sign-in account's stored password is a random string
            // the account owner never saw (see authService.loginWithGoogle),
            // so there is no "current password" they could ever correctly
            // type. hasLocalPassword tracks whether a real, user-chosen
            // password exists yet — only require and verify one when it
            // does. This is "Set app password" for a Google-only account
            // that hasn't set one, and unchanged "Change Password" (still
            // requires + verifies the current password) for everyone else.
            const isSettingFirstPassword = user.hasLocalPassword === false;

            if (!isSettingFirstPassword) {
                if (!currentPassword) {
                    return res.status(400).json({
                        status: 'error',
                        message: 'Current password is required'
                    });
                }

                const isPasswordValid = await comparePassword(currentPassword, user.password);

                if (!isPasswordValid) {
                    return res.status(400).json({
                        status: 'error',
                        message: 'Current password is incorrect'
                    });
                }
            }

            const hashedPassword = await hashPassword(newPassword);
            await user.update({
                password: hashedPassword,
                hasLocalPassword: true
            });
            emailService.passwordChangedAlert(user.email, { userId: user.id });

            res.status(200).json({
                status: 'success',
                message: isSettingFirstPassword
                    ? 'Password set successfully — you can now also log in with your email and this password.'
                    : 'Password changed successfully'
            });
        } catch (error) {
            console.error('Error changing password:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to change password'
            });
        }
    })
);

// Get blocked users - safe response
router.get(
    '/blocked-users',
    apiRateLimiter,
    asyncHandler(async (req, res) => {
        try {
            const userId = getUserId(req);
            
            if (!userId) {
                return res.status(401).json({
                    status: 'error',
                    message: 'Authentication required'
                });
            }

            res.status(200).json({
                status: 'success',
                data: { blockedUsers: [] }
            });
        } catch (error) {
            console.error('Error getting blocked users:', error);
            res.status(200).json({
                status: 'success',
                data: { blockedUsers: [] }
            });
        }
    })
);

// Block a user
router.post(
    '/block-user',
    apiRateLimiter,
    asyncHandler(async (req, res) => {
        try {
            const userId = getUserId(req);
            if (!userId) return res.status(401).json({ status: 'error', message: 'Authentication required' });

            const { targetUserId } = req.body;
            if (!targetUserId) return res.status(400).json({ status: 'error', message: 'Target user ID is required' });
            if (String(userId) === String(targetUserId)) return res.status(400).json({ status: 'error', message: 'Cannot block yourself' });

            // FIX (500-ERRORS-LIVE-AUDIT): `models` was never imported in this
            // file; `Friend` is already destructured from '../models' at the top.
            if (Friend) {
                const existing = await Friend.findOne({
                    where: {
                        [Op.or]: [
                            { requesterId: userId, addresseeId: targetUserId },
                            { requesterId: targetUserId, addresseeId: userId }
                        ]
                    }
                });
                if (existing) {
                    await existing.update({ status: 'blocked', requesterId: userId, addresseeId: targetUserId, blockedAt: new Date() });
                } else {
                    await Friend.create({ requesterId: userId, addresseeId: targetUserId, status: 'blocked', blockedAt: new Date() });
                }
            }

            res.status(200).json({ status: 'success', message: 'User blocked successfully', data: { blockedUserId: targetUserId } });
        } catch (error) {
            console.error('Error blocking user:', error);
            res.status(500).json({ status: 'error', message: 'Failed to block user' });
        }
    })
);

// Unblock a user
router.post(
    '/unblock-user',
    apiRateLimiter,
    asyncHandler(async (req, res) => {
        try {
            const userId = getUserId(req);
            if (!userId) return res.status(401).json({ status: 'error', message: 'Authentication required' });

            const { targetUserId } = req.body;
            if (!targetUserId) return res.status(400).json({ status: 'error', message: 'Target user ID is required' });

            // FIX (500-ERRORS-LIVE-AUDIT): `models` was never imported in this
            // file; `Friend` is already destructured from '../models' at the top.
            if (Friend) {
                const relation = await Friend.findOne({
                    where: { requesterId: userId, addresseeId: targetUserId, status: 'blocked' }
                });
                if (relation) await relation.destroy();
            }

            res.status(200).json({ status: 'success', message: 'User unblocked successfully', data: { unblockedUserId: targetUserId } });
        } catch (error) {
            console.error('Error unblocking user:', error);
            res.status(500).json({ status: 'error', message: 'Failed to unblock user' });
        }
    })
);

// Export user data
router.get(
    '/export-data',
    apiRateLimiter,
    asyncHandler(async (req, res) => {
        try {
            const userId = getUserId(req);
            
            if (!userId) {
                return res.status(401).json({
                    status: 'error',
                    message: 'Authentication required'
                });
            }
            
            const { format = 'json' } = req.query;

            const user = await User.findByPk(userId, {
                attributes: { exclude: ['password'] }
            });

            if (!user) {
                return res.status(404).json({
                    status: 'error',
                    message: 'User not found'
                });
            }

            const exportData = {
                exportedAt: new Date(),
                user: {
                    id: user.id,
                    username: user.username,
                    email: user.email,
                    profile: {
                        displayName: user.username,
                        bio: user.bio,
                        avatar: user.avatar,
                        theme: user.theme || 'light',
                        language: user.language || 'en'
                    },
                    security: {
                        createdAt: user.createdAt,
                        lastLogin: user.lastSeen
                    }
                },
                settings: {
                    notifications: {},
                    privacy: {},
                    account: {}
                }
            };

            if (format === 'csv') {
                const csvData = [
                    ['Field', 'Value'],
                    ['User ID', exportData.user.id],
                    ['Username', exportData.user.username],
                    ['Email', exportData.user.email],
                    ['Display Name', exportData.user.profile.displayName],
                    ['Bio', exportData.user.profile.bio || ''],
                    ['Created At', exportData.user.security.createdAt],
                    ['Theme', exportData.user.profile.theme],
                    ['Language', exportData.user.profile.language]
                ];

                const csv = csvData.map(row => row.map(field => `"${field || ''}"`).join(',')).join('\n');

                res.setHeader('Content-Type', 'text/csv');
                res.setHeader(
                    'Content-Disposition',
                    `attachment; filename=user_data_${user.username}_${new Date().toISOString().split('T')[0]}.csv`
                );
                return res.send(csv);
            }

            res.status(200).json({
                status: 'success',
                data: exportData
            });
        } catch (error) {
            console.error('Error exporting user data:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to export user data'
            });
        }
    })
);

// Delete account
router.delete(
    '/account',
    apiRateLimiter,
    asyncHandler(async (req, res) => {
        try {
            const userId = getUserId(req);

            if (!userId) {
                return res.status(401).json({
                    status: 'error',
                    message: 'Authentication required'
                });
            }

            const { confirmation, password } = req.body;

            if (!confirmation || confirmation.toLowerCase() !== 'delete my account') {
                return res.status(400).json({
                    status: 'error',
                    message: 'Confirmation text is required and must match "delete my account"'
                });
            }

            // FIX (Play Store compliance audit #1/#20): this handler used to
            // duplicate account.js's deletion logic with its own, DIFFERENT
            // bugs — most seriously `const Token = models.Token`, referencing
            // a `models` variable that is never defined anywhere in this
            // file, throwing a ReferenceError on every single call. Because
            // that error was swallowed by the catch block below and returned
            // as a generic 500, and because this is the endpoint the actual
            // frontend "Delete Account" button calls, account deletion was
            // completely non-functional. Both this route and DELETE
            // /api/account now call the same canonical service — see
            // src/services/accountDeletionService.js.
            const { requestDeletion } = require('../services/accountDeletionService');
            const result = await requestDeletion(userId, { password, confirmation, req });
            return res.status(result.status).json({
                status: result.success ? 'success' : 'error',
                message: result.message
            });
        } catch (error) {
            console.error('Error deleting account:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to delete account'
            });
        }
    })
);


// ─── 2FA TOTP routes (P1 audit fix) ─────────────────────────────────────────

// FIX (2FA "Invalid TOTP token" even with a correct code): authenticator apps
// display codes as "123 456" and users paste/type them that way; otplib's
// verify() compares the raw string, so any space/dash made a correct code
// fail. Also otplib's default window is 0 (exact 30s step), so a phone or
// server clock a few seconds off rejected valid codes. Normalize to digits
// only and accept +/-1 step (30s) of drift.
function verifyTotp(token, secret) {
    const { authenticator } = require('otplib');
    const clean = String(token == null ? '' : token).replace(/\D/g, '');
    if (clean.length !== 6 || !secret) return false;
    authenticator.options = { ...authenticator.options, window: 1 };
    try { return authenticator.verify({ token: clean, secret }); } catch (_) { return false; }
}

// Returns how many 30s steps the submitted code is away from "now" (e.g. -3 means
// the phone clock is ~90s behind), or null if it matches nothing within +/-10
// steps (=> the code was generated from a DIFFERENT secret than the one stored).
function diagnoseTotp(token, secret) {
    try {
        const { authenticator } = require('otplib');
        const clean = String(token == null ? '' : token).replace(/\D/g, '');
        if (clean.length !== 6 || !secret) return null;
        const wide = authenticator.clone({ window: [10, 10] });
        const delta = wide.checkDelta(clean, secret);
        return typeof delta === 'number' ? delta : null;
    } catch (_) { return null; }
}

router.get('/2fa/status', apiRateLimiter, asyncHandler(async (req, res) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ status: 'error', message: 'Authentication required' });
        const user = await User.findByPk(userId, { attributes: ['id', 'mfaEnabled'] });
        if (!user) return res.status(404).json({ status: 'error', message: 'User not found' });
        res.json({ status: 'success', data: { mfaEnabled: user.mfaEnabled === true } });
    } catch (e) { console.error('2FA status error:', e); res.status(500).json({ status: 'error', message: 'Failed' }); }
}));

router.post('/2fa/setup', apiRateLimiter, asyncHandler(async (req, res) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ status: 'error', message: 'Authentication required' });
        const user = await User.findByPk(userId);
        if (!user) return res.status(404).json({ status: 'error', message: 'User not found' });
        if (user.mfaEnabled) return res.status(400).json({ status: 'error', message: '2FA is already enabled' });

        const { authenticator } = require('otplib');
        const QRCode = require('qrcode');
        const crypto = require('crypto');

        // FIX (2FA "Invalid TOTP token" with a correctly copied key): every call
        // used to generate a NEW secret and overwrite the previous one. Retried or
        // duplicated setup requests (slow Render cold start, double taps, request
        // retries) left the server holding a different secret than the one the UI
        // displayed / the user scanned. While 2FA is not yet enabled, setup is now
        // idempotent: it returns the same pending secret until it is verified.
        // Send { regenerate: true } to deliberately start over.
        const wantNew = !!(req.body && req.body.regenerate === true);
        const existingCodes = Array.isArray(user.mfaBackupCodes)
            ? user.mfaBackupCodes.map(c => c && c.code).filter(Boolean) : [];
        const reuse = !wantNew && !!user.mfaSecret && existingCodes.length > 0;

        const secret = reuse ? user.mfaSecret : authenticator.generateSecret();
        const otpUrl = authenticator.keyuri(user.email || user.username, 'Necpa', secret);
        const qrCode = await QRCode.toDataURL(otpUrl);
        const backupCodes = reuse
            ? existingCodes
            : Array.from({ length: 8 }, () => crypto.randomBytes(4).toString('hex').toUpperCase());

        if (!reuse) {
            await user.update({
                mfaSecret: secret,
                mfaBackupCodes: backupCodes.map(code => ({ code, used: false }))
            });
        }

        res.json({ status: 'success', data: { qrCode, secret, backupCodes } });
    } catch (e) { console.error('2FA setup error:', e); res.status(500).json({ status: 'error', message: 'Failed to set up 2FA' }); }
}));

router.post('/2fa/verify', apiRateLimiter, asyncHandler(async (req, res) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ status: 'error', message: 'Authentication required' });
        const { token } = req.body;
        if (!token) return res.status(400).json({ status: 'error', message: 'TOTP token is required' });
        const user = await User.findByPk(userId);
        if (!user || !user.mfaSecret) return res.status(400).json({ status: 'error', message: 'Run /2fa/setup first' });

        if (!verifyTotp(token, user.mfaSecret)) {
            const delta = diagnoseTotp(token, user.mfaSecret);
            console.warn('[2FA verify] failed userId=' + userId + ' clockDeltaSteps=' + delta);
            const msg = delta !== null
                ? 'Your code is correct but your phone clock is about ' + Math.abs(delta * 30) + ' seconds ' + (delta < 0 ? 'behind' : 'ahead') + '. Set your phone date/time to automatic and try a fresh code.'
                : 'Invalid TOTP token — this code was not generated from the key currently saved on the server. Delete the old entry in your authenticator app and add the key shown on this screen (tap Set Up 2FA only once).';
            return res.status(400).json({ status: 'error', message: msg, reason: delta !== null ? 'clock_drift' : 'secret_mismatch' });
        }

        await user.update({ mfaEnabled: true });
        emailService.twoFactorChangedAlert(user.email, { enabled: true, userId: user.id });
        res.json({ status: 'success', message: '2FA enabled on your account' });
    } catch (e) { console.error('2FA verify error:', e); res.status(500).json({ status: 'error', message: 'Failed to verify 2FA' }); }
}));

router.post('/2fa/disable', apiRateLimiter, asyncHandler(async (req, res) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ status: 'error', message: 'Authentication required' });
        const { password, token } = req.body;
        if (!password || !token) return res.status(400).json({ status: 'error', message: 'Password and TOTP token are required' });

        const user = await User.findByPk(userId);
        if (!user) return res.status(404).json({ status: 'error', message: 'User not found' });
        if (!user.mfaEnabled) return res.status(400).json({ status: 'error', message: '2FA is not enabled' });

        if (!await comparePassword(password, user.password))
            return res.status(400).json({ status: 'error', message: 'Incorrect password' });

        if (!verifyTotp(token, user.mfaSecret))
            return res.status(400).json({ status: 'error', message: 'Invalid TOTP token' });

        await user.update({ mfaEnabled: false, mfaSecret: null, mfaBackupCodes: null });
        emailService.twoFactorChangedAlert(user.email, { enabled: false, userId: user.id });
        res.json({ status: 'success', message: '2FA disabled' });
    } catch (e) { console.error('2FA disable error:', e); res.status(500).json({ status: 'error', message: 'Failed to disable 2FA' }); }
}));

// ─── Message retention cron (P2 audit fix) ───────────────────────────────────
try {
    const schedule = require('node-schedule');
    const { Message } = require('../models');
    if (Message && schedule) {
        schedule.scheduleJob('0 3 * * 0', async () => {
            console.log('[MessageRetention] Running weekly sweep…');
            try {
                const retentionDays = { '1month': 30, '6months': 180, '1year': 365 };
                const allSettings = await Settings.findAll({ attributes: ['userId', 'chatPreferences'] });
                for (const s of allSettings) {
                    const hist = s.chatPreferences?.messageHistory;
                    if (!hist || hist === 'forever') continue;
                    const days = retentionDays[hist];
                    if (!days) continue;
                    const cutoff = new Date(Date.now() - days * 86400 * 1000);
                    await Message.update(
                        { isDeleted: true, deletedAt: new Date() },
                        { where: { senderId: s.userId, sentAt: { [Op.lt]: cutoff }, isDeleted: false } }
                    );
                }
                console.log('[MessageRetention] Sweep complete');
            } catch (e) { console.error('[MessageRetention] Error:', e.message); }
        });
        console.log('[Settings] ✅ Message retention cron scheduled (Sun 03:00)');
    }
} catch (e) { console.warn('[Settings] Message retention cron unavailable:', e.message); }


// ─────────────────────────────────────────────────────────────────────────────
// PHASE 2: Two-step verification PIN
// ─────────────────────────────────────────────────────────────────────────────
router.get('/registration-pin/status', apiRateLimiter, asyncHandler(async (req, res) => {
  const sequelize = getSequelize();
  const [row] = await sequelize.query(
    `SELECT "registrationPin" IS NOT NULL AS enabled FROM "Users" WHERE id=:userId LIMIT 1`,
    { replacements: { userId: req.user.id }, type: sequelize.QueryTypes.SELECT }
  );
  res.json({ success: true, data: { enabled: !!(row?.enabled) } });
}));

router.post('/registration-pin', apiRateLimiter, asyncHandler(async (req, res) => {
  const { pin } = req.body;
  if (!pin || !/^\d{6}$/.test(pin))
    return res.status(400).json({ success: false, message: 'PIN must be exactly 6 digits' });
  if (/^(\d)\1{5}$/.test(pin) || ['123456','654321','000000'].includes(pin))
    return res.status(400).json({ success: false, message: 'Choose a less obvious PIN' });
  const hashed = await bcrypt.hash(pin, 10);
  const sequelize = getSequelize();
  await sequelize.query(
    `UPDATE "Users" SET "registrationPin"=:pin,"updatedAt"=NOW() WHERE id=:userId`,
    { replacements: { pin: hashed, userId: req.user.id } }
  );
  res.json({ success: true, message: 'Registration PIN saved' });
}));

router.delete('/registration-pin', apiRateLimiter, asyncHandler(async (req, res) => {
  const sequelize = getSequelize();
  await sequelize.query(
    `UPDATE "Users" SET "registrationPin"=NULL,"updatedAt"=NOW() WHERE id=:userId`,
    { replacements: { userId: req.user.id } }
  );
  res.json({ success: true, message: 'PIN removed' });
}));

// DELETE /api/settings/devices/revoke-all — revoke all other sessions
router.delete('/devices/revoke-all', apiRateLimiter, asyncHandler(async (req, res) => {
  const sequelize = getSequelize();
  // FIX: linked_devices has no Sequelize model/migration anywhere in this
  // codebase (see routes/devices.js) — ensure it exists before querying it,
  // since this route can be the first one hit after a fresh server start.
  try {
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS linked_devices (
        id            SERIAL PRIMARY KEY,
        "userId"      INTEGER NOT NULL,
        "deviceId"    VARCHAR(64) NOT NULL,
        "deviceName"  VARCHAR(200),
        platform      VARCHAR(50) DEFAULT 'web',
        "publicKey"   TEXT,
        "isActive"    BOOLEAN NOT NULL DEFAULT true,
        "lastSeenAt"  TIMESTAMPTZ,
        "createdAt"   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        "updatedAt"   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT linked_devices_user_device_unique UNIQUE ("userId", "deviceId")
      );
    `);
  } catch (_) {}
  await sequelize.query(
    `UPDATE linked_devices SET "isActive"=false,"updatedAt"=NOW() WHERE "userId"=:userId`,
    { replacements: { userId: req.user.id } }
  );
  // Sessions live in the Tokens table. A failure here must surface, never report a false success.
  await require('../services/tokenService').revokeAllUserTokens(req.user.id);
  res.json({ success: true, message: 'All sessions were signed out. Sign in again on this device.' });
}));


module.exports = router;