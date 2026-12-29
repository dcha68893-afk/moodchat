const { Op } = require('sequelize');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

class AuthService {
  // In-memory storage for development (fallback when database is unavailable)
  static tokenStore = new Map();
  static verificationStore = new Map();
  static resetStore = new Map();
  static blacklistStore = new Map();

  constructor() {
    this.db = null;
    this._User = null;
    this.initialized = false;
  }

  // Lazily re-resolves the User model from this.db on every access while
  // unset. setDatabase() below still does the eager assignment so the
  // normal/fast path is unchanged; this getter is what makes a *late*
  // DB/model readiness self-heal instead of permanently wedging auth.
  get User() {
    if (!this._User && this.db && typeof this.db.getUserModel === 'function') {
      const model = this.db.getUserModel();
      if (model) {
        this._User = model;
        this.initialized = true;
        console.log('✅ [AuthService] User model became available (lazy re-check)');
      }
    }
    return this._User;
  }

  set User(model) {
    this._User = model;
  }

  setDatabase(databaseService) {
    if (!databaseService) {
      console.warn('⚠️ [AuthService] No database service provided');
      return;
    }

    this.db = databaseService;
    this.User = databaseService.getUserModel();
    
    if (this.User) {
      this.initialized = true;
      console.log('✅ [AuthService] Connected to database User model');
    } else {
      console.warn('⚠️ [AuthService] User model not found in database');
    }
  }

  // E2E-WRAP-SECRET FIX: lazily issues a stable, random, per-account secret
  // (independent of the login password) that the frontend uses to wrap the
  // local E2E private key, generated once and reused on every future login.
  // Persisted so it survives password changes. Never touches this.User's
  // toJSON() output except right here where callers explicitly re-attach it.
  async _ensureE2EWrapSecret(user) {
    if (user.e2eWrapSecret) return user.e2eWrapSecret;
    const secret = crypto.randomBytes(32).toString('hex');
    try {
      await user.update({ e2eWrapSecret: secret });
    } catch (e) {
      console.warn('⚠️ [AuthService] Failed to persist e2eWrapSecret:', e.message);
    }
    return secret;
  }

  async register(userData, deviceInfo = {}) {
    try {
      console.log("🔧 [AuthService] Register called with:", { 
        username: userData.username, 
        email: userData.email
      });

      // Validate required fields
      if (!userData.username || !userData.email || !userData.password) {
        throw new Error('Username, email, and password are required');
      }

      // Check if database is available
      if (this.User) {
        try {
          // Check if user already exists in database
          const existingUser = await this.User.findOne({
            where: {
              [Op.or]: [
                { email: userData.email.toLowerCase().trim() },
                { username: userData.username.trim() }
              ]
            }
          });

          if (existingUser) {
            const errorMsg = existingUser.email === userData.email.toLowerCase().trim()
              ? 'Email already registered'
              : 'Username already taken';
            throw new Error(errorMsg);
          }

          // Create user in database - pass plain password, model will hash it
          const user = await this.User.create({
            username: userData.username.trim(),
            email: userData.email.toLowerCase().trim(),
            password: userData.password, // Model hook will hash it
            firstName: userData.firstName || null,
            lastName: userData.lastName || null,
            isActive: true,
            isVerified: process.env.NODE_ENV === 'development',
            status: 'online',
            avatar: `https://ui-avatars.com/api/?name=${encodeURIComponent(userData.username)}&background=random&color=fff`
          });

          console.log("✅ [AuthService] User created in database with ID:", user.id);

          // Generate tokens
          const tokens = this.generateTokens(user.id);

          // Store refresh token in central token service
          await require('../services/tokenService').storeRefreshToken(tokens.refreshToken, user.id);

          const userWithoutPassword = user.toJSON();
          delete userWithoutPassword.password;
          // E2E-WRAP-SECRET FIX: attach explicitly — toJSON() strips it for
          // every other caller (see Users.js), this is the one place it
          // should reach the client, right after their own registration.
          userWithoutPassword.e2eWrapSecret = await this._ensureE2EWrapSecret(user);

          return {
            success: true,
            user: userWithoutPassword,
            tokens: {
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken,
              tokenType: tokens.tokenType,
              expiresIn: tokens.expiresIn
            }
          };
        } catch (dbError) {
          console.error('❌ Database error during registration:', dbError.message);
          throw dbError;
        }
      } else {
        throw new Error('Database not available - User model not initialized');
      }
    } catch (error) {
      console.error('❌ [AuthService] Registration error:', error.message);
      throw error;
    }
  }

  async login(identifier, password, deviceInfo = {}) {
    try {
      console.log("🔧 [AuthService] Login attempt for:", identifier);

      // Check if database is available
      if (!this.User) {
        console.error('❌ [AuthService] User model not available');
        throw new Error('Service temporarily unavailable');
      }

      // Find user
      let user;
      if (identifier.includes('@')) {
        user = await this.User.findOne({ 
          where: { 
            email: identifier.toLowerCase().trim(),
            isActive: true
          } 
        });
      } else {
        user = await this.User.findOne({ 
          where: { 
            username: identifier.trim(),
            isActive: true
          } 
        });
      }

      if (!user) {
        console.log("❌ [AuthService] User not found");
        throw new Error('Invalid credentials');
      }

      // FIX: admin Ban seller / Suspend buyer set Users.isBanned - a banned account must not be able to log in.
      if (user.isBanned === true) {
        console.log("⛔ [AuthService] Banned user login blocked:", user.id);
        const banned = new Error('This account has been suspended. Contact support if you think this is a mistake.');
        banned.code = 'ACCOUNT_BANNED';
        banned.statusCode = 403;
        throw banned;
      }

      console.log("✅ [AuthService] User found:", user.id);

      // Validate password using model method
      const isValidPassword = await user.validatePassword(password);
      
      if (!isValidPassword) {
        console.log("❌ [AuthService] Invalid password");
        throw new Error('Invalid credentials');
      }

      // Update last seen and status
      await user.update({
        lastSeen: new Date(),
        status: 'online'
      });

      // Generate tokens
      const tokens = this.generateTokens(user.id);

      // Store refresh token in central token service
      await require('../services/tokenService').storeRefreshToken(tokens.refreshToken, user.id);

      // Prepare response
      const userWithoutPassword = user.toJSON();
      delete userWithoutPassword.password;
      // E2E-WRAP-SECRET FIX: see register() above for why this is attached
      // explicitly here instead of relying on toJSON().
      userWithoutPassword.e2eWrapSecret = await this._ensureE2EWrapSecret(user);

      return {
        success: true,
        user: userWithoutPassword,
        tokens: {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          tokenType: tokens.tokenType,
          expiresIn: tokens.expiresIn
        }
      };
    } catch (error) {
      console.error('❌ [AuthService] Login error:', error.message);
      throw error;
    }
  }

  // GOOGLE OAUTH FIX: verifies a Google ID token (from the frontend's Google
  // Identity Services button) and logs the user in, auto-creating an account
  // on first sign-in — mirrors register()/login()'s user-shape and token
  // issuance so the rest of the app (which only knows about local login)
  // doesn't need any special-casing for Google users.
  async loginWithGoogle(idToken) {
    try {
      if (!idToken) {
        throw new Error('Google credential is required');
      }
      if (!this.User) {
        throw new Error('Service temporarily unavailable');
      }

      const { OAuth2Client } = require('google-auth-library');
      const googleClientId = process.env.GOOGLE_CLIENT_ID;
      if (!googleClientId) {
        throw new Error('Google sign-in is not configured on the server');
      }
      const client = new OAuth2Client(googleClientId);
      // Web sign-in and the native Android app both issue tokens whose audience is the
      // WEB client ID. GOOGLE_CLIENT_ID may hold a comma-separated list if more are needed.
      const allowedAudiences = googleClientId.split(',').map(v => v.trim()).filter(Boolean);

      let payload;
      try {
        const ticket = await client.verifyIdToken({ idToken, audience: allowedAudiences });
        payload = ticket.getPayload();
      } catch (verifyErr) {
        console.error('❌ [AuthService] Google token verification failed:', verifyErr.message);
        throw new Error('Invalid Google credential');
      }

      if (!payload || !payload.email) {
        throw new Error('Google account has no email on file');
      }
      if (payload.email_verified === false) {
        throw new Error('Google email is not verified');
      }

      const googleId = payload.sub;
      const email = payload.email.toLowerCase().trim();

      // ROOT-CAUSE FIX (google-user-shows-"User"-everywhere): given_name and
      // family_name are OPTIONAL fields in a Google ID token — Google only
      // guarantees `name` (the full display name) will be present. Some
      // account types/consent flows never populate given_name/family_name
      // at all. This code only ever read those two optional fields, so for
      // any such account firstName/lastName were stored as null, and every
      // downstream `[firstName, lastName].filter(Boolean).join(' ') ||
      // username` computation (friend list, QR code generation, message
      // sender name, etc.) fell through to the auto-generated username —
      // or, if that generation also degraded to its own last-resort
      // fallback, to the literal string "user"/"User" seen throughout the
      // app. Fall back to splitting `payload.name` when given_name/
      // family_name are missing, so a real name is captured whenever
      // Google provides one in any form.
      let googleGivenName = payload.given_name || null;
      let googleFamilyName = payload.family_name || null;
      if (!googleGivenName && !googleFamilyName && payload.name) {
        const nameParts = payload.name.trim().split(/\s+/);
        googleGivenName = nameParts[0] || null;
        googleFamilyName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : null;
      }
      // FIX (google-shows-literal-"user"): the two fixes above cover
      // accounts where Google returned *some* name in given_name/
      // family_name/name. Some Google sign-ins (Workspace accounts whose
      // admin restricts the profile scope, or an ID token requested with
      // only openid+email) return NONE of those three fields — only email
      // is guaranteed. That left googleGivenName/googleFamilyName both
      // null, so displayName's `[firstName, lastName].filter(Boolean)... ||
      // username` fell through to username, and — for a brand-new account
      // whose derived username base also ended up empty (non-Latin email
      // local-part, symbols-only, etc.) — username itself was the literal
      // fallback string 'user' a few lines below. Derive a presentable name
      // from the email's local part as a last resort, so a real (if
      // imperfect) name always exists before username is ever consulted.
      if (!googleGivenName && !googleFamilyName) {
        const localPart = email.split('@')[0].replace(/[._+-]+/g, ' ').trim();
        if (localPart) {
          const words = localPart.split(/\s+/).filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1));
          googleGivenName = words[0] || null;
          googleFamilyName = words.length > 1 ? words.slice(1).join(' ') : null;
        }
      }

      // Match an existing account by googleId first, then by email so a user
      // who registered with email/password can also sign in with Google.
      let user = await this.User.findOne({ where: { googleId } });
      if (!user) {
        user = await this.User.findOne({ where: { email } });
      }

      if (user && user.isBanned === true) {
        const banned = new Error('This account has been suspended. Contact support if you think this is a mistake.');
        banned.code = 'ACCOUNT_BANNED';
        banned.statusCode = 403;
        throw banned;
      }

      if (user) {
        const updates = { lastSeen: new Date(), status: 'online' };
        // Account pre-hijacking: anyone can register with someone else's e-mail and never verify it.
        // Google has now proven who owns the address, so whatever the earlier registrant set up
        // (password, second factor, sessions, push token) must stop working. The real owner keeps
        // Google sign-in and can set a new password through "Forgot password".
        const takeover = !user.googleId && !user.isVerified;
        if (takeover) {
          Object.assign(updates, {
            password: crypto.randomBytes(32).toString('hex'), hasLocalPassword: false,
            mfaEnabled: false, mfaSecret: null, mfaBackupCodes: null, registrationPin: null, fcmToken: null
          });
        }
        if (!user.googleId) updates.googleId = googleId;
        if (!user.isVerified) updates.isVerified = true;
        // ROOT-CAUSE FIX (same as above): also backfill firstName/lastName
        // on an EXISTING account if they're still empty from a previous
        // sign-in that hit this gap — otherwise a user created before this
        // fix stays stuck showing "User" forever, even after the fix ships.
        if (!user.firstName && !user.lastName && (googleGivenName || googleFamilyName)) {
          updates.firstName = googleGivenName ? String(googleGivenName).trim().slice(0, 50) : null;
          updates.lastName = googleFamilyName ? String(googleFamilyName).trim().slice(0, 50) : null;
        }
        await user.update(updates);
        if (takeover) await require('../services/tokenService').revokeAllUserTokens(user.id);
      } else {
        // Derive a unique username from the Google profile since Necpa requires one.
        // FIX (google-signin-rejects-short-names): the Users model only accepts usernames that are
        // 3-50 characters of [a-zA-Z0-9_]. The old code lower-cased the Google first name and stripped
        // everything else, so a short name ("Al", "Jo", "Li"), a name written in a non-Latin script
        // ("王", "أحمد") or an accented name that collapsed to 1-2 letters produced a username
        // below 3 characters and Sequelize rejected the whole sign-in with "Username must be between 3
        // and 50 characters". A Google account must NEVER be refused because of how its name looks, so
        // the username is now built defensively: sanitised, padded up to the minimum, capped below the
        // maximum, and made unique. The person's real name is still kept in firstName/lastName.
        const USERNAME_MIN = 3;
        const USERNAME_MAX = 50;
        const cleanUsernamePart = (value) => String(value || '')
          .normalize('NFKD')
          .replace(/[\u0300-\u036f]/g, '')      // "Jóse" -> "Jose"
          .toLowerCase()
          .replace(/[^a-z0-9_]/g, '');
        const emailLocal = cleanUsernamePart(email.split('@')[0]);
        let base = cleanUsernamePart(googleGivenName)
          || cleanUsernamePart(payload.name)
          || emailLocal;
        // Too short (e.g. "al")? Extend it with the e-mail name, then with random characters.
        if (base.length < USERNAME_MIN && emailLocal && !base.includes(emailLocal)) {
          base = emailLocal.startsWith(base) ? emailLocal : (base + emailLocal);
        }
        if (base.length < USERNAME_MIN) {
          base = (base || 'user') + crypto.randomBytes(3).toString('hex');
        }
        // Leave room for a collision suffix (up to 7 characters) under the 50-character column limit.
        base = base.slice(0, USERNAME_MAX - 8);
        if (base.length < USERNAME_MIN) base = base + crypto.randomBytes(3).toString('hex');

        let username = base;
        let suffix = 0;
        // eslint-disable-next-line no-await-in-loop
        while (await this.User.findOne({ where: { username } })) {
          suffix += 1;
          username = `${base}${suffix}${crypto.randomBytes(1).toString('hex')}`.slice(0, USERNAME_MAX);
          if (suffix > 25) {
            username = `${base}${crypto.randomBytes(3).toString('hex')}`.slice(0, USERNAME_MAX);
          }
        }

        // The model requires a password column; Google-only accounts get a
        // random one the user never sees/uses (they always sign in via Google).
        const randomPassword = crypto.randomBytes(32).toString('hex');

        user = await this.User.create({
          username,
          email,
          password: randomPassword, // hashed by the model's beforeCreate hook
          firstName: googleGivenName ? String(googleGivenName).trim().slice(0, 50) : null,
          lastName: googleFamilyName ? String(googleFamilyName).trim().slice(0, 50) : null,
          avatar: payload.picture || `https://ui-avatars.com/api/?name=${encodeURIComponent(username)}&background=random&color=fff`,
          isActive: true,
          isVerified: true,
          status: 'online',
          googleId,
          authProvider: 'google',
          // See the hasLocalPassword column comment on the model: this
          // account's "password" is a random string the user never saw and
          // can never type, so it must not be treated as a real password
          // for change-password's current-password check.
          hasLocalPassword: false
        });

        console.log('✅ [AuthService] New user created via Google sign-in:', user.id);
        require('./emailService').welcomeEmail(user.email, { name: user.firstName || user.username, userId: user.id });
      }

      // FIX (admin-features-not-recognized, Google sign-in path): same
      // ADMIN_EMAIL/ADMIN_USERNAME promotion added to /auth/login and
      // /auth/register — Google sign-in went through this separate service
      // and had it too, so an admin logging in via Google never got
      // role='admin'.
      try {
        const adminEmail    = (process.env.ADMIN_EMAIL    || '').toLowerCase().trim();
        const adminUsername = (process.env.ADMIN_USERNAME || '').toLowerCase().trim();
        const googleUserEmail    = (user.email    || '').toLowerCase().trim();
        const googleUserUsername = (user.username || '').toLowerCase().trim();
        const matchesAdminEnv =
          (adminEmail    && googleUserEmail    && googleUserEmail    === adminEmail) ||
          (adminUsername && googleUserUsername && googleUserUsername === adminUsername);
        if (matchesAdminEnv && user.role !== 'admin' && typeof user.update === 'function') {
          await user.update({ role: 'admin' });
          console.log(`[Auth] Promoted ${user.email || user.username} to admin role (matched ADMIN_EMAIL/ADMIN_USERNAME in .env, Google sign-in)`);
        }
      } catch (adminBootstrapError) {
        console.error('[Auth] Admin bootstrap check failed (Google sign-in):', adminBootstrapError.message);
      }

      // FIX: generateTokens(user.id) was called with no userData, so its
      // internal `role: userData.role || 'user'` always hardcoded 'user'
      // into the JWT regardless of the real DB role — meaning a Google
      // sign-in's access token could never carry role='admin' (or any other
      // non-default role) even after the promotion above. Pass the real
      // email/username/role through so the token matches the DB row.
      const tokens = this.generateTokens(user.id, { email: user.email, username: user.username, role: user.role });
      await require('../services/tokenService').storeRefreshToken(tokens.refreshToken, user.id);

      const userWithoutPassword = user.toJSON();
      delete userWithoutPassword.password;
      // E2E-WRAP-SECRET FIX: this is the actual fix for the reported bug —
      // Google logins previously never received any password-equivalent
      // secret, so the frontend never initialized E2E encryption for them
      // at all and silently sent/stored their messages as plaintext. See
      // register() above and Users.js for the full explanation.
      userWithoutPassword.e2eWrapSecret = await this._ensureE2EWrapSecret(user);

      return {
        success: true,
        user: userWithoutPassword,
        tokens: {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          tokenType: tokens.tokenType,
          expiresIn: tokens.expiresIn
        }
      };
    } catch (error) {
      console.error('❌ [AuthService] Google login error:', error.message);
      return { success: false, message: error.message, code: error.code === 'ACCOUNT_BANNED' ? 'ACCOUNT_BANNED' : 'GOOGLE_AUTH_ERROR' };
    }
  }

  generateTokens(userId, userData = {}) {
    try {
      const tokenService = require('../services/tokenService');
      const user = {
        id: userId, userId: userId,
        email: userData.email || null,
        username: userData.username || null,
        role: userData.role || 'user'
      };
      const accessToken  = tokenService.generateAccessToken(user);
      const refreshToken = tokenService.generateRefreshToken(user);
      return {
        accessToken,
        refreshToken,
        tokenType: 'Bearer',
        expiresIn:  24 * 60 * 60,
        expiresAt:  new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
      };
    } catch(e) {
      throw new Error('Token service unavailable');
    }
  }

// SECURITY FIX #8: Removed this.JWT_SECRET (never set on instance) and replaced with
  // tokenService.verifyAccessToken() — single source of truth for verification.
  async verifyToken(token) {
    try {
      const tokenService = require('../services/tokenService');
      const result = tokenService.verifyAccessToken(token);
      if (result.valid) {
        return { success: true, data: result.decoded };
      }
      return { success: false, message: result.message || result.error };
    } catch (error) {
      console.error('Token verification error:', error.message);
      return { success: false, message: error.message };
    }
  }

async refreshToken(refreshToken) {
  try {
    const tokenService = require('../services/tokenService');
    const tokenData = await tokenService.validateStoredRefreshToken(refreshToken);
    if (!tokenData || !tokenData.valid) {
      throw new Error('Invalid or expired refresh token');
    }

    // SECURITY FIX: Use tokenService.verifyRefreshToken instead of raw jwt.verify with this.JWT_SECRET
    const verifyResult = tokenService.verifyRefreshToken(refreshToken);
    if (!verifyResult.valid) {
      throw new Error('Invalid or expired refresh token');
    }
    const decoded = verifyResult.decoded;

    // FIX: a banned / deactivated account must not be able to keep renewing its session.
    if (this.User) {
      const account = await this.User.findByPk(decoded.userId, { attributes: ['id', 'isActive', 'isBanned'] });
      if (!account || account.isActive === false || account.isBanned === true) {
        await tokenService.invalidateRefreshToken(refreshToken).catch(() => {});
        throw new Error('This account has been suspended');
      }
    }
    
    // Generate new tokens
    const tokens = this.generateTokens(decoded.userId);

    // Delete old refresh token
    await tokenService.invalidateRefreshToken(refreshToken);

    // Store new refresh token
    await tokenService.storeRefreshToken(tokens.refreshToken, decoded.userId);

    return {
      success: true,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn
    };
  } catch (error) {
    console.error('Refresh token error:', error.message);
    return { success: false, message: error.message };
  }
}

  async logout(userId) {
    try {
      console.log('Logout for user:', userId);
      return { success: true };
    } catch (error) {
      console.error('Logout error:', error.message);
      return { success: false, message: error.message };
    }
  }

  async getCurrentUser(userId) {
    try {
      if (!this.User) {
        throw new Error('User model not available');
      }

      const user = await this.User.findByPk(userId, {
        attributes: { exclude: ['password'] }
      });
      
      if (user) {
        return { success: true, user: user.toJSON() };
      }

      return { success: false, message: 'User not found' };
    } catch (error) {
      console.error('Get current user error:', error.message);
      return { success: false, message: error.message };
    }
  }

  async forgotPassword(email) {
    try {
      if (!this.User) {
        throw new Error('User model not available');
      }

      const user = await this.User.findOne({ 
        where: { email: email.toLowerCase().trim() } 
      });
      
      if (!user) {
        // Don't reveal that user doesn't exist for security
        return { success: true, message: 'If an account exists, a reset email has been sent' };
      }

      // Generate reset token
      const resetToken = crypto.randomBytes(32).toString('hex');
      const resetTokenExpiry = new Date(Date.now() + 3600000); // 1 hour

      await user.update({
        resetToken: resetToken,
        resetTokenExpiry: resetTokenExpiry
      });

      console.log(`📧 Password reset token issued for ${email}`);

      return { 
        success: true, 
        message: 'Password reset email sent',
        resetToken: process.env.NODE_ENV === 'development' ? resetToken : undefined
      };
    } catch (error) {
      console.error('Forgot password error:', error.message);
      return { success: false, message: error.message };
    }
  }

  async resetPassword(token, newPassword) {
    try {
      if (!this.User) {
        throw new Error('User model not available');
      }

      const user = await this.User.findOne({
        where: {
          resetToken: token,
          resetTokenExpiry: { [Op.gt]: new Date() }
        }
      });

      if (!user) {
        throw new Error('Invalid or expired reset token');
      }

      // Update password - model hook will hash it
      await user.update({
        password: newPassword,
        resetToken: null,
        resetTokenExpiry: null
      });

      return { success: true, message: 'Password reset successful' };
    } catch (error) {
      console.error('Reset password error:', error.message);
      return { success: false, message: error.message };
    }
  }

validateJWTConfig() {
    // FIX (Forensic Audit P0): JWT_ACCESS_SECRET first to match tokenService.js signing order
    const secret = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET;
    // Check if secret is properly configured (not using default fallback)
    if (!secret) {
        console.warn('JWT_SECRET not properly configured');
        return false;
    }
    console.log('✅ JWT_SECRET properly configured');
    return true;
}
}

// Create and export a single instance
const authServiceInstance = new AuthService();
module.exports = authServiceInstance;