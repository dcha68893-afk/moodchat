const _slog = (...a) => { if (process.env.DEBUG_SERVER) console.log(...a); };
// FIX (Play Store compliance audit #13): three call sites below used to log
// the actual verification/reset token value (e.g. `[VERIFY TOKEN] For
// x@y.com: <the real token>`) gated only behind DEBUG_SERVER. A token is a
// credential — anyone with log access while that flag is set (including by
// accident in production, a common real-world misconfiguration) could take
// over the account it belongs to. The debug log itself still fires (useful
// to confirm a token was generated for the right address); only the token
// value has been removed from every log line, in every environment.
﻿// src/routes/auth.js - CORRECTED VERSION
require('dotenv').config();
const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const asyncHandler = require('express-async-handler');
// P1 FIX (Forensic Audit): bcrypt truncates at 72 bytes — pre-hash with SHA-256 first
const { hashPassword, comparePassword } = require('../utils/passwordUtils');

const router = express.Router();

// AUTH-X FIX: Do NOT capture db.Users at module load time — at that point
// sequelize.sync() has not completed and db.Users is undefined, causing every
// auth endpoint to throw "Cannot read property 'findOne' of undefined".
// Resolve lazily on first request via a getter function instead.
const _getDb = () => require('../models');
const _getUsers = () => {
    const db = _getDb();
    return db.User || db.Users || db.sequelize?.models?.Users || db.sequelize?.models?.User;
};

// IMPORT tokenService
const tokenService = require('../services/tokenService');
const { blacklistAccessToken } = require('../services/tokenBlacklistService');
const loginAttemptService = require('../services/loginAttemptService');
const emailService = require('../services/emailService');
const { checkPwnedPassword } = require('../utils/pwnedPasswordCheck');
const passwordHistoryService = require('../services/passwordHistoryService');

// IMPORT authenticateToken middleware
const { authenticateToken } = require('../middleware/auth');

// P1 FIX (Forensic Audit - "SAME SECRET FALLBACK"): match tokenService.js's
// canonical resolution order (JWT_ACCESS_SECRET first) so tokens signed here
// (reset/verification/MFA-temp) use the same secret tokenService resolves to,
// avoiding inconsistent verification if JWT_SECRET and JWT_ACCESS_SECRET differ.
const JWT_SECRET = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET;

// E2E-WRAP-SECRET FIX (Phase 5 forensic audit): root cause of "Manual login
// fails encryption, Google login works". js/e2e-encryption.js derives the key
// that wraps the user's local E2E private key from a password stashed in
// sessionStorage at login. Manual login has a real typed password to stash;
// Google login never had one (loginWithGoogle() generates a random password
// server-side and never returns it) — so the frontend never called
// KynectaE2E.init() for Google users at all, and encryptForChat() silently
// fell back to returning PLAINTEXT. That's why Google "worked": it was never
// actually encrypting anything. Manual users hit the real crypto path and
// could hit a genuine failure there instead.
//
// NOTE: authService.js's login()/register()/loginWithGoogle() also generate
// this now, but /register and /login below have their own independent
// implementations that never call authService at all (only /google does,
// via loginWithGoogle further down) — so this needs its own lazy-issue call
// right here to actually take effect for the endpoints the frontend uses.
const crypto = require('crypto');
async function ensureE2EWrapSecret(user) {
    if (user.e2eWrapSecret) return user.e2eWrapSecret;
    const secret = crypto.randomBytes(32).toString('hex');
    try {
        await user.update({ e2eWrapSecret: secret });
    } catch (e) {
        console.warn('⚠️ [Auth] Failed to persist e2eWrapSecret:', e.message);
    }
    return secret;
}

_slog('✅ AUTH ROUTER LOADED - FIXED VERSION');

// REGISTER ENDPOINT
router.post('/register', asyncHandler(async (req, res) => {
    _slog('📝 REGISTER called');
    const { email, username, password, name, acceptPrivacyPolicy } = req.body;

    // Validate required fields
    if (!email || !username || !password) {
        return res.status(400).json({
            success: false,
            message: 'Email, username and password are required'
        });
    }

    // P3 FIX (Forensic Audit): proper email validation via validator.js
    // (falls back to a basic regex if the package isn't installed yet)
    let isEmailValid;
    try {
        isEmailValid = require('validator').isEmail(email);
    } catch (_) {
        isEmailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    }
    if (!isEmailValid) {
        return res.status(400).json({
            success: false,
            message: 'Valid email is required'
        });
    }

    if (username.length < 3) {
        return res.status(400).json({
            success: false,
            message: 'Username must be at least 3 characters'
        });
    }

    if (password.length < 8) {
        return res.status(400).json({
            success: false,
            message: 'Password must be at least 8 characters'
        });
    }

    // P2 FIX (Forensic Audit): reject passwords found in known data breaches
    // via the HaveIBeenPwned k-anonymity API. Fails open on API errors.
    const pwnedCheck = await checkPwnedPassword(password);
    if (pwnedCheck.pwned) {
        return res.status(400).json({
            success: false,
            message: 'This password was leaked in a data breach on another website, so it is not safe. Please use a different password.',
            errorCode: 'PASSWORD_PWNED'
        });
    }

    try {
        // Check if email already exists
        const existingEmail = await _getUsers().findOne({ where: { email } });
        if (existingEmail) {
            return res.status(409).json({
                success: false,
                message: 'Email already in use'
            });
        }

        // Check if username already exists
        const existingUsername = await _getUsers().findOne({ where: { username } });
        if (existingUsername) {
            return res.status(409).json({
                success: false,
                message: 'Username already taken'
            });
        }

        // Hash password
        const hashedPassword = await hashPassword(password);

        // Create user
        const newUser = await _getUsers().create({
            email,
            username,
            password: hashedPassword,
            ...(name && { firstName: name.split(' ')[0], lastName: name.split(' ').slice(1).join(' ') || null }),
            role: 'user',
            status: 'offline',
            // P3 FIX (Forensic Audit): "Privacy policy acceptance on registration"
            // Stored when the frontend sends acceptPrivacyPolicy: true (e.g. a
            // required checkbox). Optional for now so existing/older frontend
            // builds that don't send this field don't break registration.
            ...(acceptPrivacyPolicy === true && { acceptedPrivacyPolicyAt: new Date() })
        });

        // FIX (admin-features-not-recognized): ADMIN_EMAIL/ADMIN_USERNAME in
        // .env was never actually read anywhere in this file (the only place
        // that promotion logic existed was src/controllers/authController.js,
        // which is dead code — nothing in src/routes ever requires it, so
        // saving admin credentials in .env had no effect no matter how the
        // matching account registered or logged in). Promote here, before the
        // JWT (which embeds role) is generated, so a brand-new account whose
        // email/username matches .env is admin immediately.
        try {
            const adminEmail    = (process.env.ADMIN_EMAIL    || '').toLowerCase().trim();
            const adminUsername = (process.env.ADMIN_USERNAME || '').toLowerCase().trim();
            const newUserEmail     = (newUser.email    || '').toLowerCase().trim();
            const newUserUsername  = (newUser.username || '').toLowerCase().trim();
            const matchesAdminEnv =
                (adminEmail    && newUserEmail    && newUserEmail    === adminEmail) ||
                (adminUsername && newUserUsername && newUserUsername === adminUsername);
            if (matchesAdminEnv && newUser.role !== 'admin' && typeof newUser.update === 'function') {
                await newUser.update({ role: 'admin' });
                _slog(`[Auth] Promoted ${newUser.email || newUser.username} to admin role (matched ADMIN_EMAIL/ADMIN_USERNAME in .env)`);
            }
        } catch (adminBootstrapError) {
            console.error('[Auth] Admin bootstrap check failed:', adminBootstrapError.message);
        }

        // Generate tokens
        const token = tokenService.generateAccessToken(newUser);
        const refreshToken = tokenService.generateRefreshToken(newUser);

        await tokenService.storeRefreshToken(refreshToken, newUser.id, 7 * 24 * 60 * 60 * 1000, {
            userAgent: req.headers['user-agent'] || null,
            ipAddress: req.ip || null
        });

        _slog('✅ User registered:', newUser.id, newUser.username);
        // P3 FIX (Forensic Audit): seed password history with the initial password
        passwordHistoryService.recordPasswordHash(newUser.id, hashedPassword)
            .catch(e => console.warn('[Auth] Failed to record initial password history:', e.message));

        // Send an email verification link. The link is a signed, 24-hour token, so nothing has to be stored
        // (sharing the password-reset column used to make each link cancel the other). isVerified stays false
        // until /auth/verify-email is hit; login is NOT blocked, so an email outage never locks anyone out.
        try {
            const verificationToken = jwt.sign(
                { userId: newUser.id, email: newUser.email, type: 'email_verification' },
                JWT_SECRET,
                { expiresIn: '24h' }
            );
            emailService.verificationEmail(newUser.email, { verificationToken, userId: newUser.id })
                .catch(e => console.warn('[Auth] Failed to send verification email:', e.message));
        } catch (verifyErr) {
            console.warn('[Auth] Failed to generate verification token:', verifyErr.message);
        }

        res.status(201).json({
            success:      true,
            token:        token,
            accessToken:  token,
            refreshToken: refreshToken,
            expiresIn:    24 * 60 * 60,
            expiresAt:    new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
            requiresVerification: !newUser.isVerified,
            user: {
                id:       newUser.id,
                username: newUser.username,
                email:    newUser.email,
                avatar:   newUser.avatar || null,
                role:     newUser.role   || 'user',
                createdAt: newUser.createdAt,
                isVerified: newUser.isVerified || false,
                // ROOT-CAUSE FIX (incomplete-profile-after-auth): this response
                // — and /login and /google below — used to return only
                // id/username/email/avatar/role, never firstName/lastName/bio/
                // status/displayName. GET /auth/me returns the full shape, but
                // the frontend stores THIS response's `user` object to
                // localStorage/currentUser immediately on login/register, and
                // several UI spots (js/app.core.js, js/app.core.session.js)
                // render `user.displayName || 'User'` with no username
                // fallback — so any account whose cached object lacked
                // displayName rendered the literal string "User" until (or
                // unless) a later /auth/me call happened to overwrite it.
                // Returning the same fields /me returns here closes that gap
                // at the source for every auth path, not just Google's.
                firstName:   newUser.firstName || null,
                lastName:    newUser.lastName  || null,
                bio:         newUser.bio       || '',
                status:      newUser.status    || 'offline',
                displayName: [newUser.firstName, newUser.lastName].filter(Boolean).join(' ').trim() || newUser.username,
                // E2E-WRAP-SECRET FIX: see note near the top of this file.
                e2eWrapSecret: await ensureE2EWrapSecret(newUser)
            }
        });
    } catch (error) {
        console.error('❌ Registration error:', error);
        res.status(500).json({
            success: false,
            message: 'Registration failed: ' + error.message
        });
    }
}));

// LOGIN ENDPOINT
router.post('/login', asyncHandler(async (req, res) => {
    _slog('🔐 LOGIN called');
    const { identifier, password } = req.body;
    
    if (!identifier || !password) {
        return res.status(400).json({ 
            success: false, 
            message: 'Email/username and password are required' 
        });
    }

    const clientIp = req.ip || req.headers['x-forwarded-for'] || req.connection?.remoteAddress || 'unknown';

    // P1 FIX (Forensic Audit): account lockout now persisted in Redis
    // (with in-memory fallback) so it survives server restarts and is
    // shared across instances, instead of an in-memory Map.
    const lockoutStatus = await loginAttemptService.checkLockout(identifier, clientIp);
    if (lockoutStatus.locked) {
        const remainingMinutes = Math.ceil(lockoutStatus.remainingSeconds / 60);
        return res.status(429).json({
            success: false,
            message: `Too many login attempts. Please wait ${remainingMinutes} minute(s) before trying again.`,
            errorCode: 'RATE_LIMITED'
        });
    }
    
    try {
        // Safe login query: try default SELECT * first; if migration columns are
        // missing (pg error 42703 = undefined_column) fall back to base columns only.
        const UsersModel = _getUsers();
        let user;
        // BUG FIX (login audit): the frontend's login page has Email/Mobile/
        // Username tabs and always POSTs whatever was typed as `identifier`
        // regardless of which tab was active — but this lookup only ever
        // matched against `email` or `username`, never `phone`. Users have a
        // `phone` column (settable from their profile) but logging in with
        // it always failed with "Invalid credentials" since it never
        // matched anything. Adding `phone` to the OR clause fixes the
        // Mobile tab without touching the frontend at all.
        const loginOrClause = [
            { email: identifier },
            { username: identifier },
            { phone: identifier }
        ];
        try {
            user = await UsersModel.findOne({
                where: {
                    [require('sequelize').Op.or]: loginOrClause
                }
            });
        } catch (findErr) {
            const isMissingCol = (findErr.original?.code === '42703') ||
                                 (findErr.message || '').includes('does not exist');
            if (isMissingCol) {
                console.warn('[AUTH] ⚠️  DB column missing — retrying with base attributes. Run migrations!', findErr.message);
                user = await UsersModel.findOne({
                    where: {
                        [require('sequelize').Op.or]: loginOrClause
                    },
                    attributes: ['id', 'email', 'username', 'phone', 'password', 'avatar',
                                 'firstName', 'lastName', 'role', 'isVerified',
                                 'isActive', 'status', 'lastSeen', 'settings',
                                 'theme', 'language', 'createdAt', 'updatedAt']
                });
            } else {
                throw findErr;
            }
        }
        
        if (!user) {
            await loginAttemptService.recordFailedAttempt(identifier, clientIp);
            return res.status(401).json({ success: false, message: 'Invalid credentials' });
        }
        
        const valid = await comparePassword(password, user.password);
        if (!valid) {
            const newCount = await loginAttemptService.recordFailedAttempt(identifier, clientIp);

            // P1/P2 FIX: alert the account owner once they hit the lockout threshold
            if (newCount >= loginAttemptService.MAX_ATTEMPTS && user.email) {
                emailService.loginAttemptsAlert(user.email, {
                    identifier,
                    ip: clientIp,
                    attempts: newCount,
                    userId: user.id
                }).catch(e => console.warn('[Auth] Failed to send login attempts alert:', e.message));
            }

            return res.status(401).json({ success: false, message: 'Invalid credentials' });
        }

        // FIX: admin Ban seller / Suspend buyer set Users.isBanned. Checked only after the password is
        // verified so the message is never shown to someone who does not own the account.
        if (user.isBanned === true || user.isActive === false) {
            return res.status(403).json({
                success: false,
                message: 'This account has been suspended. Contact support if you think this is a mistake.',
                errorCode: 'ACCOUNT_BANNED'
            });
        }

        // Successful login — clear any tracked failed attempts
        await loginAttemptService.clearAttempts(identifier, clientIp);

        // P2 FIX (Forensic Audit): notify the user of a login from a device
        // (User-Agent) we haven't seen for this account before.
        //
        // FIX (Security settings audit): this used to fire unconditionally,
        // completely ignoring Settings > Security > "Login Notifications"
        // (saved by settings-ui.js as security.loginNotifications via
        // PUT /api/settings). The toggle saved fine and showed "Saved" but
        // had zero effect on whether an email actually went out — a classic
        // placeholder setting. `user.settings` is already selected in the
        // attributes list above, so this is just reading what's already in
        // memory. Default is opt-out (true unless explicitly set to false),
        // matching the frontend's own `settings.loginNotifications !== false`
        // default-checked logic in settings-ui.js's loadSecuritySection().
        const loginNotificationsEnabled = user.settings?.security?.loginNotifications !== false;
        const userAgent = req.headers['user-agent'] || null;
        if (user.email && userAgent && loginNotificationsEnabled) {
            tokenService.hasKnownDevice(user.id, userAgent).then(known => {
                if (!known) {
                    emailService.newDeviceLoginAlert(user.email, {
                        userId: user.id,
                        device: userAgent,
                        ip: clientIp,
                        time: new Date().toISOString()
                    }).catch(e => console.warn('[Auth] Failed to send new-device alert:', e.message));
                }
            }).catch(() => {});
        }

        // FIX (admin-features-not-recognized): ADMIN_EMAIL/ADMIN_USERNAME in
        // .env was never actually read anywhere in this file — the only
        // place that promotion logic existed was the dead-code
        // src/controllers/authController.js (nothing under src/routes
        // requires it), so saving admin credentials as env vars had no
        // effect and logging in with that account never got role='admin'.
        // Promote here, before the JWT (which embeds role) is generated.
        try {
            const adminEmail    = (process.env.ADMIN_EMAIL    || '').toLowerCase().trim();
            const adminUsername = (process.env.ADMIN_USERNAME || '').toLowerCase().trim();
            const loginUserEmail    = (user.email    || '').toLowerCase().trim();
            const loginUserUsername = (user.username || '').toLowerCase().trim();
            const matchesAdminEnv =
                (adminEmail    && loginUserEmail    && loginUserEmail    === adminEmail) ||
                (adminUsername && loginUserUsername && loginUserUsername === adminUsername);
            if (matchesAdminEnv && user.role !== 'admin' && typeof user.update === 'function') {
                await user.update({ role: 'admin' });
                _slog(`[Auth] Promoted ${user.email || user.username} to admin role (matched ADMIN_EMAIL/ADMIN_USERNAME in .env)`);
            }
        } catch (adminBootstrapError) {
            console.error('[Auth] Admin bootstrap check failed:', adminBootstrapError.message);
        }

        // P2 FIX (Forensic Audit): if 2FA/MFA is enabled, do not issue real
        // access/refresh tokens yet. Issue a short-lived tempToken that only
        // POST /auth/2fa/challenge can exchange (with a valid TOTP code) for
        // real tokens.
        if (user.mfaEnabled === true) {
            const tempToken = jwt.sign(
                { userId: user.id, type: 'mfa_temp' },
                JWT_SECRET,
                { expiresIn: '10m' }
            );
            return res.json({
                success: true,
                requiresMfa: true,
                tempToken
            });
        }
        
        // Generate tokens
        const token = tokenService.generateAccessToken(user);
        const refreshToken = tokenService.generateRefreshToken(user);
        
        await tokenService.storeRefreshToken(refreshToken, user.id, 7 * 24 * 60 * 60 * 1000, {
            userAgent: req.headers['user-agent'] || null,
            ipAddress: req.ip || null
        });
        
        res.json({
            success:      true,
            token:        token,
            accessToken:  token,
            refreshToken: refreshToken,
            expiresIn:    24 * 60 * 60,
            expiresAt:    new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
            user: {
                id:       user.id,
                username: user.username,
                email:    user.email,
                avatar:   user.avatar || null,
                role:     user.role   || 'user',
                createdAt: user.createdAt,
                // ROOT-CAUSE FIX (incomplete-profile-after-auth): see the
                // matching comment on /register above — same missing-fields
                // gap, same fix, so a manual login's cached user object is
                // complete without waiting on a separate /auth/me call.
                firstName:   user.firstName || null,
                lastName:    user.lastName  || null,
                bio:         user.bio       || '',
                status:      user.status    || 'offline',
                displayName: [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.username,
                // E2E-WRAP-SECRET FIX: see note near the top of this file —
                // this is the field manual login was already correctly able
                // to derive a substitute for client-side (the typed
                // password); returning it here too converges both login
                // paths onto the same, more robust mechanism.
                e2eWrapSecret: await ensureE2EWrapSecret(user)
            }
        });
    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ 
            success: false, 
            message: 'Login failed: ' + error.message 
        });
    }
}));

// POST /auth/google — "Sign in with Google" (frontend: js/google-auth.js)
// FIX: authService.loginWithGoogle() already existed (verifies the Google ID
// token, auto-creates an account on first sign-in, issues tokens) but no
// route ever called it, so POST /api/auth/google 404'd — "route not found"
// on the Google button. This just wires the existing service to the route
// the frontend has always been calling, matching /login's response shape
// (token/accessToken/refreshToken/expiresIn/user) so the frontend's existing
// handleCredentialResponse() needs no changes.
router.post('/google', asyncHandler(async (req, res) => {
    const { credential } = req.body;
    if (!credential) {
        return res.status(400).json({ success: false, message: 'Google credential is required' });
    }

    const authService = require('../services/authService');
    const result = await authService.loginWithGoogle(credential);

    if (!result.success) {
        const status = result.code === 'ACCOUNT_BANNED' ? 403 : (result.code === 'GOOGLE_AUTH_ERROR' ? 401 : 500);
        return res.status(status).json({ success: false, message: result.message || 'Google sign-in failed' });
    }

    // FIX (Security settings audit, Google sign-in path): the /login route
    // (above) already sends a new-device email alert gated on Settings >
    // Security > "Login Notifications", but that logic lived only in the
    // manual-login branch — signing in via Google never checked the
    // setting or sent the alert at all, so a Google-only account got no
    // notification no matter what the toggle said. Same gate, same email,
    // now on this path too. authService.loginWithGoogle()'s returned
    // `result.user` doesn't carry the settings JSON column, so it's fetched
    // here the same way /login already has it in memory.
    try {
        const userAgent = req.headers['user-agent'] || null;
        if (result.user.email && userAgent) {
            const clientIp = req.ip || req.headers['x-forwarded-for'] || req.connection?.remoteAddress || 'unknown';
            const settingsRow = await _getUsers().findByPk(result.user.id, { attributes: ['settings'] });
            const loginNotificationsEnabled = settingsRow?.settings?.security?.loginNotifications !== false;
            if (loginNotificationsEnabled) {
                const known = await tokenService.hasKnownDevice(result.user.id, userAgent);
                if (!known) {
                    emailService.newDeviceLoginAlert(result.user.email, {
                        userId: result.user.id,
                        device: userAgent,
                        ip: clientIp,
                        time: new Date().toISOString()
                    }).catch(e => console.warn('[Auth] Failed to send new-device alert (Google):', e.message));
                }
            }
        }
    } catch (alertErr) {
        console.warn('[Auth] Google login-notification check failed:', alertErr.message);
    }

    res.json({
        success:      true,
        token:        result.tokens.accessToken,
        accessToken:  result.tokens.accessToken,
        refreshToken: result.tokens.refreshToken,
        expiresIn:    result.tokens.expiresIn || 24 * 60 * 60,
        user: {
            id:       result.user.id,
            username: result.user.username,
            email:    result.user.email,
            avatar:   result.user.avatar || null,
            role:     result.user.role || 'user',
            createdAt: result.user.createdAt,
            // ROOT-CAUSE FIX (google-login-shows-"User"-everywhere): this is
            // the actual bug reported as "Google login shows 'user' and
            // incomplete details". authService.loginWithGoogle() already
            // resolves real firstName/lastName from the Google profile (see
            // the ROOT-CAUSE FIX comment in authService.js) and returns them
            // on result.user — but this route's response mapping was as
            // narrow as e2eWrapSecret used to be before the fix just below,
            // dropping firstName/lastName/bio/status/displayName the exact
            // same way. The frontend (js/google-auth.js) stores this `user`
            // object directly to localStorage/currentUser, and UI code like
            // js/app.core.session.js renders `user.displayName || 'User'`
            // with no username fallback — so a Google account always showed
            // the literal string "User" until a separate /auth/me call
            // happened to overwrite it (which several code paths never
            // trigger). Returning the same fields /auth/me returns closes
            // this at the source instead of relying on a later hydration.
            firstName:   result.user.firstName || null,
            lastName:    result.user.lastName  || null,
            bio:         result.user.bio       || '',
            status:      result.user.status    || 'offline',
            displayName: [result.user.firstName, result.user.lastName].filter(Boolean).join(' ').trim() || result.user.username,
            // E2E-WRAP-SECRET FIX: THIS is the actual root-cause fix for
            // "Manual login fails encryption, Google login works" — see the
            // note near the top of this file. authService.loginWithGoogle()
            // already generates/returns e2eWrapSecret on result.user; it
            // just needs to survive this route's narrow response mapping
            // instead of being dropped like the rest of result.user was.
            e2eWrapSecret: result.user.e2eWrapSecret
        }
    });
}));

// GET /auth/e2e-secret — re-issue the E2E wrap secret to a signed-in GOOGLE account.
// ROOT-CAUSE FIX (returning Google users could never unlock secure messaging):
// /auth/google returns `e2eWrapSecret` exactly once, at sign-in, and the frontend
// keeps it only in sessionStorage. When the app/tab is reopened the access token
// is restored from localStorage but sessionStorage is empty, so a Google user has
// NO secret to unlock their locally stored identity key -- and, unlike a password
// user, no password to type into the unlock prompt. Group sending then reported
// "Secure messaging is still unlocking" forever. This endpoint lets the client
// silently re-fetch the same stable secret for the lifetime of a valid session.
// Deliberately limited to Google-provisioned accounts: password accounts keep the
// existing "type your password to unlock" behaviour (no change in their security).
router.get('/e2e-secret', authenticateToken, asyncHandler(async (req, res) => {
    const userId = req.user.userId || req.user.id;
    const user = await _getUsers().findByPk(userId);
    if (!user) {
        return res.status(404).json({ success: false, message: 'User not found' });
    }
    const isGoogleAccount = !!(user.googleId || String(user.authProvider || '').toLowerCase() === 'google');
    if (!isGoogleAccount) {
        return res.status(403).json({
            success: false,
            code: 'E2E_SECRET_PASSWORD_ACCOUNT',
            message: 'Secure messaging is unlocked with your password for this account'
        });
    }
    const e2eWrapSecret = await ensureE2EWrapSecret(user);
    res.set('Cache-Control', 'no-store');
    return res.json({ success: true, e2eWrapSecret });
}));

// GET /me - Get current user info
router.get('/me', authenticateToken, asyncHandler(async (req, res) => {
    try {
        const userId = req.user.userId || req.user.id;
        
        _slog('[AUTH] /me called for user:', userId);
        
        const user = await _getUsers().findByPk(userId, {
            attributes: ['id', 'username', 'email', 'avatar', 'firstName', 'lastName', 'bio', 'role', 'status', 'lastSeen', 'mfaEnabled', 'isVerified', 'settings']
        });
        
        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'User not found'
            });
        }
        
        const displayName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.username;

        // PHASE15 FIX: Frontend getCurrentUser() reads response.data and sets
        // window.currentUser = response.data. If we nest the user under data.user,
        // then window.currentUser ends up as { user: {...} } which breaks
        // window.currentUser.id throughout the app.
        // FIX: expose user fields directly on data (and also keep data.user for
        // any code that explicitly reads response.data.user).
        const userPayload = {
            id: user.id,
            username: user.username,
            email: user.email,
            avatar: user.avatar,
            displayName: displayName,
            firstName: user.firstName,
            lastName: user.lastName,
            bio: user.bio,
            role: user.role || 'user',
            createdAt: user.createdAt,
            status: user.status || 'offline',
            lastActive: user.lastSeen,
            mfaEnabled: !!user.mfaEnabled,
            isVerified: !!user.isVerified,
            emailUpdates: !(user.settings && user.settings.notifications && user.settings.notifications.emailUpdates === false)
        };

        res.json({
            success: true,
            user: userPayload,   // top-level user for legacy callers
            data: userPayload    // data IS the user — so window.currentUser = response.data works
        });
    } catch (error) {
        console.error('[AUTH] Error in /me endpoint:', error);
        res.status(500).json({
            success: false,
            message: 'Server error: ' + error.message
        });
    }
}));

// POST /validate-token
router.post('/validate-token', async (req, res) => {
    _slog('🔍 VALIDATE TOKEN CALLED');
    
    let token = req.headers.authorization?.split(' ')[1] || req.body.token;
    
    if (!token) {
        return res.status(400).json({ 
            success: false, 
            valid: false, 
            message: 'Token required' 
        });
    }
    
    try {
        const result = tokenService.verifyAccessToken(token);
        
        if (result.valid) {
            _slog('✅ Token valid for user:', result.decoded.userId);
            
            res.json({
                success: true,
                valid: true,
                authValidated: true,
                user: {
                    id: result.decoded.userId,
                    userId: result.decoded.userId,
                    email: result.decoded.email,
                    username: result.decoded.username,
                    role: result.decoded.role || 'user'
                },
                userId: result.decoded.userId
            });
        } else {
            res.status(401).json({ 
                success: false, 
                valid: false, 
                message: result.message || 'Invalid token',
                code: result.error
            });
        }
    } catch (error) {
        console.error('❌ Token validation error:', error.message);
        res.status(401).json({ 
            success: false, 
            valid: false, 
            message: error.message 
        });
    }
});

// POST /refresh
router.post('/refresh', asyncHandler(async (req, res) => {
    _slog('🔄 Refresh token called');
    
    const refreshToken = req.body.refreshToken || req.headers['x-refresh-token'];
    
    if (!refreshToken) {
        return res.status(400).json({
            success: false,
            message: 'Refresh token required'
        });
    }
    
    const result = tokenService.verifyRefreshToken(refreshToken);
    
    if (!result.valid) {
        return res.status(401).json({
            success: false,
            message: 'Invalid or expired refresh token'
        });
    }
    
    const stored = await tokenService.validateStoredRefreshToken(refreshToken);
    if (!stored.valid) {
        if (stored.transient) {
            return res.status(503).json({
                success: false,
                message: 'Could not verify refresh token right now — please retry',
                errorCode: 'REFRESH_VALIDATION_UNAVAILABLE'
            });
        }
        // SECURITY FIX (audit-driven, paired with tokenService.js's new
        // reuse-detection branch above): a detected replay of an
        // already-used refresh token now gets its own distinct error
        // instead of the generic "not found or expired" 401. This matters
        // because every other refresh token for this user was just
        // revoked server-side (see tokenService.js) — the client needs to
        // know this was a forced full logout due to a suspected stolen
        // token, not an ordinary expiry it can quietly recover from.
        if (stored.error === 'TOKEN_REUSE_DETECTED') {
            return res.status(401).json({
                success: false,
                message: 'This session was ended because a refresh token was reused, which can indicate it was stolen. Please log in again on all devices.',
                errorCode: 'REFRESH_TOKEN_REUSE_DETECTED'
            });
        }
        return res.status(401).json({
            success: false,
            message: 'Refresh token not found or expired'
        });
    }
    
    const user = await _getUsers().findByPk(stored.userId);
    
    if (!user) {
        return res.status(404).json({
            success: false,
            message: 'User not found'
        });
    }
    
    const newToken = tokenService.generateAccessToken(user);
    const newRefreshToken = tokenService.generateRefreshToken(user);
    
    await tokenService.invalidateRefreshToken(refreshToken);
    await tokenService.storeRefreshToken(newRefreshToken, user.id, 7 * 24 * 60 * 60 * 1000, {
        userAgent: req.headers['user-agent'] || null,
        ipAddress: req.ip || null
    });
    
    res.json({
        success: true,
        token: newToken,
        refreshToken: newRefreshToken,
        user: {
            id: user.id,
            username: user.username,
            email: user.email,
            role: user.role,
            createdAt: user.createdAt,
        }
    });
}));

// POST /logout
router.post('/logout', authenticateToken, asyncHandler(async (req, res) => {
    const refreshToken = req.body.refreshToken;
    if (refreshToken) {
        await tokenService.deleteRefreshToken(refreshToken);
    }

    // FIX (logout on one device silently logged out every other device
    // too): this used to run unconditionally on every /logout call,
    // revoking every refresh token this user has anywhere — even though
    // this backend otherwise fully supports independent multi-device
    // sessions (per-device token rows, GET /auth/sessions listing them,
    // hasKnownDevice() new-device alerts). Every actual frontend logout call
    // site never sent `refreshToken` in the body either (fixed separately in
    // js/api.core.js), so this blanket branch was in practice the ONLY thing
    // that ever ran — meaning logging out on your phone silently logged out
    // your laptop too, every time. Kept as an explicit opt-in
    // (`{ everywhere: true }`) for a real "log out of all devices" action
    // instead of removing the capability outright.
    const userId = req.user?.userId || req.user?.id;

    // FIX (logout left this phone linked to the account): drop this device's FCM token (clients send it as `fcmToken`) so
    // the signed-out user stops getting pushes here. Scoped to (userId, token): other devices of the same user keep theirs.
    if (userId && req.body && typeof req.body.fcmToken === 'string' && req.body.fcmToken) {
        try { await require('../services/pushService').unregisterToken(userId, req.body.fcmToken); }
        catch (e) { console.warn('[Auth] Could not unlink push token on logout (non-fatal):', e.message); }
    }

    if (userId && req.body.everywhere === true) {
        try {
            const TokenModel = tokenService.getTokenModel();
            if (TokenModel) {
                await TokenModel.destroy({ where: { userId, tokenType: 'refresh' } });
            }
        } catch (revokeErr) {
            console.warn('[Auth] Could not revoke all refresh tokens on logout (non-fatal):', revokeErr.message);
        }
    }

    if (userId) {
        // Update user status to offline
        try {
            const db = require('../models');
            const Users = db.User || db.Users;
            if (Users) {
                await Users.update(
                    { status: 'offline', lastSeen: new Date() },
                    { where: { id: userId } }
                );
            }
        } catch (_) {}
    }

    // P1 FIX (Forensic Audit): blacklist the access token so it can't be
    // used for impersonation for the remainder of its 24h lifetime.
    const accessToken = tokenService.extractTokenFromRequest(req);
    if (accessToken) {
        await blacklistAccessToken(accessToken);
    }

    res.json({
        success: true,
        message: 'Logged out successfully'
    });
}));

// POST /forgot-password
// FIX: This route was missing — frontend calls /auth/forgot-password but it was never registered
router.post('/forgot-password', asyncHandler(async (req, res) => {
    _slog('📧 FORGOT PASSWORD called');
    const { email } = req.body;

    if (!email || !email.includes('@')) {
        return res.status(400).json({
            success: false,
            message: 'Valid email is required'
        });
    }

    try {
        const user = await _getUsers().findOne({ where: { email: email.toLowerCase().trim() } });

        // Always return success to prevent email enumeration attacks
        if (!user) {
            return res.status(200).json({
                success: true,
                message: 'If an account exists with this email, a password reset link has been sent'
            });
        }

        // A second request within a minute keeps the link that was just sent (and saves the email allowance).
        if (user.resetToken && user.resetTokenExpiry && new Date(user.resetTokenExpiry).getTime() - Date.now() > 59 * 60 * 1000) {
            return res.status(200).json({ success: true, message: 'If an account exists with this email, a password reset link has been sent' });
        }

        const jwt = require('jsonwebtoken');
        const JWT_SECRET_KEY = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET; // P1 FIX: canonical order

        // Generate a signed reset token (expires in 1 hour)
        const resetToken = jwt.sign(
            { userId: user.id, email: user.email, type: 'reset' },
            JWT_SECRET_KEY,
            { expiresIn: '1h' }
        );

        const resetTokenExpiry = new Date(Date.now() + 3600000); // 1 hour

        await user.update({
            resetToken: resetToken,
            resetTokenExpiry: resetTokenExpiry
        });

        // P1 FIX (Forensic Audit): actually send the password reset email.
        // Falls back to console logging if SMTP is not configured (dev mode).
        _slog(`📧 [RESET TOKEN] Generated for ${email} (value withheld from logs — see fix comment above this block)`);
        emailService.passwordResetEmail(user.email, { resetToken, userId: user.id })
            .catch(e => console.warn('[Auth] Failed to send password reset email:', e.message));

        return res.status(200).json({
            success: true,
            message: 'If an account exists with this email, a password reset link has been sent',
            // REMOVE the line below before going to production — it exposes the token
            // Never hand the token to the caller unless explicitly enabled for local testing.
            ...(process.env.NODE_ENV !== 'production' && process.env.EXPOSE_RESET_TOKEN === 'true' && { resetToken })
        });
    } catch (error) {
        console.error('❌ Forgot password error:', error);
        return res.status(500).json({
            success: false,
            message: 'Failed to process password reset request'
        });
    }
}));

// GET /verify-email?token=X
// P1 FIX (Forensic Audit): wires up email verification — sets isVerified=true
router.get('/verify-email', asyncHandler(async (req, res) => {
    const resetToken = req.query.token;

    if (!resetToken) {
        return res.status(400).json({ success: false, message: 'Verification token is required' });
    }

    try {
        let decoded;
        try {
            decoded = jwt.verify(resetToken, JWT_SECRET);
        } catch (jwtErr) {
            return res.status(400).json({ success: false, message: 'Invalid or expired verification token' });
        }

        if (decoded.type !== 'email_verification') {
            return res.status(400).json({ success: false, message: 'Invalid verification token type' });
        }

        const user = await _getUsers().findByPk(decoded.userId);
        // The address in the link must still be the address on the account.
        if (!user || user.isActive === false || String(user.email).toLowerCase() !== String(decoded.email).toLowerCase()) {
            return res.status(400).json({ success: false, message: 'Invalid or expired verification token' });
        }

        if (!user.isVerified) {
            await user.update({ isVerified: true });
            emailService.welcomeEmail(user.email, { name: user.firstName || user.username, userId: user.id });
        }

        _slog('✅ Email verified for user:', user.id);

        return res.status(200).json({
            success: true,
            message: 'Email verified successfully. You can now use all features of your account.'
        });
    } catch (error) {
        console.error('❌ Email verification error:', error);
        return res.status(500).json({ success: false, message: 'Failed to verify email' });
    }
}));

// POST /resend-verification  { email }
// P1 FIX (Forensic Audit): allow resending the verification email
const resendTimes = new Map();
router.post('/resend-verification', asyncHandler(async (req, res) => {
    const { email } = req.body;

    if (!email || !email.includes('@')) {
        return res.status(400).json({ success: false, message: 'Valid email is required' });
    }

    try {
        const user = await _getUsers().findOne({ where: { email: email.toLowerCase().trim() } });

        // Always return success to prevent email enumeration
        if (!user || user.isVerified) {
            return res.status(200).json({
                success: true,
                message: 'If an unverified account exists with this email, a verification link has been sent'
            });
        }

        const verificationToken = jwt.sign(
            { userId: user.id, email: user.email, type: 'email_verification' },
            JWT_SECRET,
            { expiresIn: '24h' }
        );
        // One verification email per account every 2 minutes.
        const last = resendTimes.get(user.id) || 0;
        if (Date.now() - last >= 120000) {
            if (resendTimes.size > 5000) resendTimes.clear();
            resendTimes.set(user.id, Date.now());
            emailService.verificationEmail(user.email, { verificationToken, userId: user.id })
            .catch(e => console.warn('[Auth] Failed to send verification email:', e.message));
        }

        return res.status(200).json({
            success: true,
            message: 'If an unverified account exists with this email, a verification link has been sent'
        });
    } catch (error) {
        console.error('❌ Resend verification error:', error);
        return res.status(500).json({ success: false, message: 'Failed to resend verification email' });
    }
}));

// POST /reset-password
// FIX: This route was missing — frontend calls /auth/reset-password but it was never registered
router.post('/reset-password', asyncHandler(async (req, res) => {
    _slog('🔑 RESET PASSWORD called');
    const { token, newPassword, password } = req.body;
    const resetToken = token;
    const passwordToSet = newPassword || password;

    if (!resetToken) {
        return res.status(400).json({ success: false, message: 'Reset token is required' });
    }
    if (!passwordToSet || passwordToSet.length < 8) {
        return res.status(400).json({ success: false, message: 'New password must be at least 8 characters' });
    }

    try {
        const jwt = require('jsonwebtoken');
        const JWT_SECRET_KEY = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET; // P1 FIX: canonical order

        // Verify the JWT reset token
        let decoded;
        try {
            decoded = jwt.verify(resetToken, JWT_SECRET_KEY);
        } catch (jwtErr) {
            return res.status(400).json({ success: false, message: 'Invalid or expired reset token' });
        }

        if (decoded.type !== 'reset') {
            return res.status(400).json({ success: false, message: 'Invalid reset token type' });
        }

        // Find user and confirm token still matches (not already used)
        const { Op } = require('sequelize');
        const user = await _getUsers().findOne({
            where: {
                id: decoded.userId,
                resetToken: resetToken,
                resetTokenExpiry: { [Op.gt]: new Date() }
            }
        });

        if (!user) {
            return res.status(400).json({ success: false, message: 'Invalid or expired reset token' });
        }

        // P3 FIX (Forensic Audit): "Implement password history (last 5)"
        if (await passwordHistoryService.isPasswordReused(user.id, passwordToSet)) {
            return res.status(400).json({
                success: false,
                message: `You can't reuse one of your last ${passwordHistoryService.HISTORY_LIMIT} passwords. Please choose a different password.`,
                errorCode: 'PASSWORD_REUSED'
            });
        }

        // Hash the new password
        const hashedPassword = await hashPassword(passwordToSet);

        // Update password and clear the reset token
        await user.update({
            password: hashedPassword,
            resetToken: null,
            resetTokenExpiry: null,
            // The link arrived in their mailbox, and they now have a password of their own (Google accounts had none).
            isVerified: true,
            hasLocalPassword: true
        });
        await passwordHistoryService.recordPasswordHash(user.id, hashedPassword);
        // A reset is often a response to a stolen session: end every existing one.
        await tokenService.revokeAllUserTokens(user.id);

        _slog('✅ Password reset successful for user:', user.id);

        // P2 FIX (Forensic Audit): notify the user their password changed,
        // so they can react quickly if it wasn't them.
        if (user.email) {
            emailService.passwordChangedAlert(user.email, { userId: user.id })
                .catch(e => console.warn('[Auth] Failed to send password changed alert:', e.message));
        }

        return res.status(200).json({
            success: true,
            message: 'Password has been reset successfully. You can now log in with your new password.'
        });
    } catch (error) {
        console.error('❌ Reset password error:', error);
        return res.status(500).json({ success: false, message: 'Failed to reset password' });
    }
}));

// GET /sessions
router.get('/sessions', authenticateToken, asyncHandler(async (req, res) => {
    try {
        const userId = req.user.userId || req.user.id;
        
        _slog('[AUTH] /sessions called for user:', userId);
        
        const sessions = await tokenService.listUserRefreshSessions(userId);
        res.status(200).json({
            success: true,
            data: sessions
        });
        
    } catch (error) {
        console.error('[AUTH] Error fetching sessions:', error.message);
        res.status(200).json({
            success: true,
            data: []
        });
    }
}));

// Temporary debug endpoint to check token
router.get('/check-token', authenticateToken, asyncHandler(async (req, res) => {
    res.json({
        success: true,
        user: req.user,
        tokenReceived: true
    });
}));

// ── P1 FIX: FCM push token registration ──────────────────────────────────────
// POST /api/auth/fcm-token  { token: "fcm_device_token" }
router.post('/fcm-token', authenticateToken, asyncHandler(async (req, res) => {
    const { token } = req.body;
    if (!token || typeof token !== 'string' || token.length < 10) {
        return res.status(400).json({ success: false, message: 'Valid FCM token required' });
    }
    try {
        const pushService = require('../services/pushService');
        const userId = req.user?.id || req.user?.uid;
        const saved = await pushService.registerToken(userId, token);
        return res.json({ success: true, message: saved ? 'FCM token registered' : 'Token save skipped' });
    } catch (e) {
        return res.status(500).json({ success: false, message: 'Failed to register token', error: e.message });
    }
}));

// DELETE /api/auth/fcm-token  — clear token on logout
router.delete('/fcm-token', authenticateToken, asyncHandler(async (req, res) => {
    try {
        const db   = require('../models');
        const User = db.models?.Users || db.Users;
        const userId = req.user?.id || req.user?.uid;
        if (User && userId) await User.update({ fcmToken: null }, { where: { id: userId } });
        return res.json({ success: true, message: 'FCM token cleared' });
    } catch (e) {
        return res.status(500).json({ success: false, message: 'Failed to clear token' });
    }
}));

// ── P2 FIX (Forensic Audit): Two-Factor Authentication (TOTP) ────────────────
// POST /auth/2fa/enable — generate a TOTP secret + QR code for the logged-in user
router.post('/2fa/enable', authenticateToken, asyncHandler(async (req, res) => {
    try {
        const { authenticator } = require('otplib');
        const QRCode = require('qrcode');

        const userId = req.user.userId || req.user.id;
        const user = await _getUsers().findByPk(userId);
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        if (user.mfaEnabled) {
            return res.status(409).json({ success: false, message: '2FA is already enabled' });
        }

        const secret = authenticator.generateSecret();
        const otpauthUrl = authenticator.keyuri(user.email, 'Necpa', secret);
        const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl);

        // Store secret but DO NOT enable 2FA yet — must verify first via /2fa/verify
        await user.update({ mfaSecret: secret });

        return res.json({
            success: true,
            message: 'Scan the QR code with your authenticator app, then verify with a code to enable 2FA',
            secret,
            otpauthUrl,
            qrCode: qrCodeDataUrl
        });
    } catch (e) {
        console.error('❌ 2FA enable error:', e);
        return res.status(500).json({ success: false, message: 'Failed to start 2FA setup', error: e.message });
    }
}));

// POST /auth/2fa/verify  { token: "123456" } — confirms setup and turns on mfaEnabled
router.post('/2fa/verify', authenticateToken, asyncHandler(async (req, res) => {
    try {
        const { authenticator } = require('otplib');
        const { token: totpToken } = req.body;

        if (!totpToken) {
            return res.status(400).json({ success: false, message: 'TOTP code is required' });
        }

        const userId = req.user.userId || req.user.id;
        const user = await _getUsers().findByPk(userId);
        if (!user || !user.mfaSecret) {
            return res.status(400).json({ success: false, message: '2FA setup has not been started' });
        }

        const isValid = authenticator.verify({ token: totpToken, secret: user.mfaSecret });
        if (!isValid) {
            return res.status(400).json({ success: false, message: 'Invalid TOTP code' });
        }

        await user.update({ mfaEnabled: true });
        emailService.twoFactorChangedAlert(user.email, { enabled: true, userId: user.id });

        return res.json({ success: true, message: '2FA has been enabled for your account' });
    } catch (e) {
        console.error('❌ 2FA verify error:', e);
        return res.status(500).json({ success: false, message: 'Failed to verify 2FA code', error: e.message });
    }
}));

// POST /auth/2fa/disable  { token: "123456" } — requires a valid TOTP code to turn off 2FA
router.post('/2fa/disable', authenticateToken, asyncHandler(async (req, res) => {
    try {
        const { authenticator } = require('otplib');
        const { token: totpToken } = req.body;

        const userId = req.user.userId || req.user.id;
        const user = await _getUsers().findByPk(userId);
        if (!user || !user.mfaEnabled) {
            return res.status(400).json({ success: false, message: '2FA is not enabled' });
        }

        if (!totpToken || !authenticator.verify({ token: totpToken, secret: user.mfaSecret })) {
            return res.status(400).json({ success: false, message: 'Invalid TOTP code' });
        }

        await user.update({ mfaEnabled: false, mfaSecret: null });
        emailService.twoFactorChangedAlert(user.email, { enabled: false, userId: user.id });

        return res.json({ success: true, message: '2FA has been disabled for your account' });
    } catch (e) {
        console.error('❌ 2FA disable error:', e);
        return res.status(500).json({ success: false, message: 'Failed to disable 2FA', error: e.message });
    }
}));

// POST /auth/2fa/challenge  { tempToken, token: "123456" }
// Exchanges a valid tempToken (from /auth/login when mfaEnabled) + TOTP code
// for real access/refresh tokens.
router.post('/2fa/challenge', asyncHandler(async (req, res) => {
    try {
        const { authenticator } = require('otplib');
        const { tempToken, token: totpToken } = req.body;

        if (!tempToken || !totpToken) {
            return res.status(400).json({ success: false, message: 'tempToken and TOTP code are required' });
        }

        let decoded;
        try {
            decoded = jwt.verify(tempToken, JWT_SECRET);
        } catch (jwtErr) {
            return res.status(401).json({ success: false, message: 'Invalid or expired tempToken' });
        }

        if (decoded.type !== 'mfa_temp') {
            return res.status(400).json({ success: false, message: 'Invalid token type' });
        }

        const user = await _getUsers().findByPk(decoded.userId);
        if (!user || !user.mfaEnabled || !user.mfaSecret) {
            return res.status(400).json({ success: false, message: '2FA is not enabled for this account' });
        }

        const cleanToken = String(totpToken).replace(/\s/g, '').toUpperCase();
        let isValid = authenticator.verify({ token: totpToken, secret: user.mfaSecret });

        // FIX (2FA audit): fall back to a one-time backup code if the TOTP
        // check fails. Backup codes are generated during /2fa/setup and
        // shown to the user once — without this fallback they were
        // decorative only, since nothing ever consumed them.
        let usedBackupCode = false;
        if (!isValid && Array.isArray(user.mfaBackupCodes)) {
            const codes = user.mfaBackupCodes;
            const matchIdx = codes.findIndex(c => !c.used && String(c.code).replace(/-/g, '').toUpperCase() === cleanToken.replace(/-/g, ''));
            if (matchIdx >= 0) {
                codes[matchIdx].used = true;
                await user.update({ mfaBackupCodes: codes });
                isValid = true;
                usedBackupCode = true;
            }
        }

        if (!isValid) {
            return res.status(401).json({ success: false, message: 'Invalid TOTP code' });
        }

        // Issue real tokens now that MFA is satisfied
        const accessToken = tokenService.generateAccessToken(user);
        const refreshToken = tokenService.generateRefreshToken(user);

        await tokenService.storeRefreshToken(refreshToken, user.id, 7 * 24 * 60 * 60 * 1000, {
            userAgent: req.headers['user-agent'] || null,
            ipAddress: req.ip || null
        });

        return res.json({
            success:      true,
            token:        accessToken,
            accessToken:  accessToken,
            refreshToken: refreshToken,
            expiresIn:    24 * 60 * 60,
            expiresAt:    new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
            user: {
                id:       user.id,
                username: user.username,
                email:    user.email,
                avatar:   user.avatar || null,
                role:     user.role   || 'user',
                createdAt: user.createdAt,
                // E2E-WRAP-SECRET FIX: same gap as /login and /register —
                // without this, MFA-enabled accounts would fall through to
                // finalizeLoginSuccess()'s password fallback instead of the
                // stable secret, which is harmless but inconsistent. See the
                // note near the top of this file.
                e2eWrapSecret: await ensureE2EWrapSecret(user)
            }
        });
    } catch (e) {
        console.error('❌ 2FA challenge error:', e);
        return res.status(500).json({ success: false, message: '2FA challenge failed', error: e.message });
    }
}));

// POST /validate — alias for /validate-token (frontend api.auth.js calls /api/auth/validate)
router.post('/validate', async (req, res) => {
    try {
        const { token } = req.body;
        if (!token) return res.status(400).json({ success: false, message: 'Token required', code: 'MISSING_TOKEN' });
        const tokenService = require('../services/tokenService');
        const result = tokenService.verifyAccessToken(token);
        if (result.valid) {
            return res.json({ success: true, valid: true, user: result.decoded });
        }
        return res.json({ success: false, valid: false, message: result.message || 'Invalid token', code: result.error || 'INVALID_TOKEN' });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});


module.exports = router;