const _slog = (...a) => { if (process.env.DEBUG_SERVER) console.log(...a); };
// src/routes/index.js - MAIN ROUTER AGGREGATION
// FIXED: Auth routes are now properly mounted (removed from ignored files)
// FIXED: All routes are correctly mounted with proper auth
// UPDATED: Status routes now have explicit public/protected endpoint documentation

const express = require('express');
const fs = require('fs');
const path = require('path');
const { authenticateToken } = require('../middleware/auth');
const router = express.Router();
// SECURITY: every public M-Pesa callback is confirmed with Safaricom before any handler below trusts it.
router.use(require('../../middleware/mpesaCallbackGuard'));
// Record keeping only: NECPRA does not take in, send, withdraw or request money from users (website and app).
// Recording receipts, offline contributions and cancelling an old request still work, as do M-PESA result callbacks.
const MONEY_OFF = [/^\/wallet\/(transfer|withdraw|topup|top-up|goals)(\/|$)/i, /^\/(marketplace|payments)\/(payment\/)?wallet\/(transfer|withdraw|topup|top-up)(\/|$)/i,
  /^\/money\/requests\/?$/i, /^\/money\/requests\/[^/]+\/pay\/?$/i, /^\/money\/circles\/[^/]+\/(contributions|prompt)(\/|$)/i];
router.use((req, res, next) => (req.method === 'POST' && MONEY_OFF.some(re => re.test(req.path)))
  ? res.status(403).json({ success: false, message: 'NECPRA keeps records only. Pay outside the app, then record the receipt.', errorCode: 'MONEY_MOVEMENT_OFF' })
  : next());

 // Google Play build: the installed app is intentionally limited to Airtime & Data.
 // Website sessions retain the full Money/Chama product. The Play WebView identifies
 // itself with the NecpraPlay user-agent marker used by the existing Play loan gate.
 router.use((req, res, next) => {
   const isPlayApp = /NecpraPlay/i.test(String(req.get('user-agent') || ''));
   const restrictedPlayPath = /^\/(?:money|chama-management|wallet)(?:\/|$)/i.test(req.path);
   if (isPlayApp && restrictedPlayPath) {
     return res.status(403).json({
       success: false,
       message: 'Money and Chama features are not available in the NECPRA Play app. Use Airtime & Data.',
       errorCode: 'PLAY_MONEY_FEATURES_DISABLED'
     });
   }
   return next();
 });

_slog('🔄 Loading all application routers...');

// ===== CONFIGURATION =====
const ROUTES_DIR = path.join(__dirname);
// IMPORTANT: auth.js should NOT be ignored - it needs to be loaded
// chatsParticipant.js is intentionally excluded: it's written against Mongoose
// (mongoose.startSession(), mongoose.Types.ObjectId) but ChatParticipant is a
// Sequelize/Postgres model and 'mongoose' has never been a project dependency —
// this route has never once mounted successfully. Its functionality already
// exists correctly (Sequelize-based) in routes/chats.js. Excluding it removes
// a guaranteed-to-fail require() on every boot instead of relying on the
// try/catch fallback to swallow it silently.
const IGNORED_FILES = new Set(['index.js', '.DS_Store', 'Thumbs.db', 'chatsParticipant.js']);

// ===== PUBLIC PATHS (No authentication required) =====
// NOTE: app.js mounts this router at /api, so paths here must NOT include /api prefix
const PUBLIC_PATHS = [
  '/airtime',
  '/auth/login',
  '/auth/register',
  '/auth/google',
  '/auth/refresh',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/validate-token',
  '/auth/verify-email',
  '/auth/resend-verification',
  '/auth/2fa/challenge',
  '/health',
  '/status',
  '/status/health',
  '/status/public',
  '/status/trending',
  '/status/search',
  '/status/mood/:moodType',
  '/status/:statusId',
  '/status/:statusId/comments',
  '/status/:statusId/likes',
  '/status/view',
  '/status/:statusId/view',
  '/info',
  '/cors-info',
  '/public',
  '/test',
  '/ping',
  '/'
];

// ===== STATUS ROUTE PUBLIC/PROTECTED BREAKDOWN =====
// Status router handles its own auth internally. Here's the breakdown:
// 
// 🔓 PUBLIC endpoints (no auth required):
//    GET  /api/status/health
//    GET  /api/status/
//    GET  /api/status/public
//    GET  /api/status/trending
//    GET  /api/status/search
//    GET  /api/status/mood/:moodType
//    GET  /api/status/:statusId
//    GET  /api/status/:statusId/comments
//    GET  /api/status/:statusId/likes
//    POST /api/status/view
//    POST /api/status/:statusId/view
//
// 🔒 PROTECTED endpoints (JWT required):
//    POST   /api/status/
//    GET    /api/status/my
//    GET    /api/status/friends
//    GET    /api/status/stats
//    GET    /api/status/user/:userId
//    PUT    /api/status/:statusId
//    DELETE /api/status/:statusId
//    POST   /api/status/:statusId/like
//    DELETE /api/status/:statusId/like
//    POST   /api/status/:statusId/comment
//    DELETE /api/status/:statusId/comment/:commentId

// ===== CUSTOM ROUTE MAPPING =====
// NOTE: No /api prefix — app.js already mounts this router at /api
const ROUTE_MAPPING = {
  'auth.js': '/auth',
  'users.js': '/users',
  'profiles.js': '/profile',
  'group.js': '/groups',
  // GROUP-V2: explicit mount so the dedicated group delivery pipeline cannot be skipped by route discovery.
  'group-messages.js': '/group-messages',
  'sealed-groups.routes.js': '/groups', // Phase 4
  'groupMembers.js': '/group-members',
  'friends.js': '/friends',
  'chats.js': '/chats',
  'messages.js': '/messages',
  'messagingFeatures.js': '/messaging',
  'encryption.js': '/encryption',
  'groupEncryption.js': '/group-encryption',
  'push.js': '/push',
  'twoFactor.js': '/2fa',
  'devices.js': '/devices',
  'status.js': '/status',
  'notifications.js': '/notifications',
  'settings.js': '/settings',
  'search.js': '/search',
  'moods.js': '/moods',
  'notes.js': '/notes',
  'media.js': '/media',
  'cloudinaryUpload.js': '/cloudinary',
  'calls.js': '/calls',
  'readReceipt.js': '/read-receipts',
  'sharedMood.js': '/shared-moods',
  'tools.js': '/tools',
  'typingIndicator.js': '/typing-indicators',
  'userStatus.js': '/user-status',
  'chatsParticipant.js': '/chats-participant',
  'features.js': '/features',
  'templates.js': '/templates',
  'categories.js': '/categories',
  'files.js': '/files',
  'analytics.js': '/analytics',
  'conversations.js': '/conversations',
  'teams.js': '/teams',
  'offline.js': '/offline',
  'account.js': '/account',
  'tokens.js': '/tokens',
  // GAMES: keep the multiplayer room API on an explicit, stable mount instead of relying on filename auto-discovery.
  'games.js': '/games',
  // FIX B-01: marketplace.routes.js was missing — all marketplace endpoints returned 404
  'marketplace.routes.js': '/marketplace',
  // PHASE14 FIX: payments.js — frontend calls /api/payments/* (mpesa, card, wallet)
  'payments.js': '/payments',
  'airtime.js': '/airtime',
  // NECPRA DUKA SMART (replaces the user-facing Marketplace). Auth is applied inside duka.js AND by this router.
  'duka.js': '/duka',
  'group-categories.js': '/group-categories',
  // NECPRA Universal Voice: config + metadata-only audit (JWT required).
  'voice.js': '/voice',
  // NECPRA Intelligence Engine: ask / risk scoring (JWT required, per-user quota).
  'intelligence.js': '/intelligence',
  // Wallet transfers / withdrawals (auth handled inside wallet.js; B2C callbacks are public, registered below)
  'wallet.js': '/wallet',
  // FIX: smart-groups.js was missing — ALL Group OS tabs returned 404
  // AUTH-X FIX: smart-groups.js has its own internal auth middleware.
  // Mounting it at /groups alongside group.js (which gets a separate auth
  // wrapper) is correct, but must NOT get an additional wrapper here.
  // Mark it as public so index.js doesn't add authenticateToken on top.
  'smart-groups.js': '/groups',
  // FIX: invites.js was missing — group invite links returned 404
  'invites.js': '/invites',
  // FIX (contact-us-goes-nowhere): new "Contact Us" backend — public submit
  // endpoint plus admin-only inbox (handled inside routes/contact.js itself).
  'contact.js': '/contact',
  // Chama management (governance, loans, funds, meetings, reports, audit). Explicit so route discovery can never change its URL.
  // Auth: the scanner wraps it in authenticateToken; mutating calls also require an adult (requireAdult inside the router).
  'chama-management.js': '/chama-management',
};

// ===== HELPER FUNCTIONS =====

function shouldProcessFile(filename) {
  if (IGNORED_FILES.has(filename)) return false;
  if (!filename.endsWith('.js')) return false;
  if (filename.includes('.test.js') || filename.includes('.spec.js')) return false;
  return true;
}

function deriveMountPath(filename) {
  if (ROUTE_MAPPING[filename]) return ROUTE_MAPPING[filename];
  
  const baseName = filename.replace('.js', '');
  
  // Special mappings for plural forms
  const specialMappings = {
    'groupMembers': '/group-members',
    'profiles': '/profile',
    'chatsParticipant': '/chats-participant',
    'typingIndicator': '/typing-indicators',
    'userStatus': '/user-status',
    'readReceipt': '/read-receipts',
    'sharedMood': '/shared-moods'
  };
  
  if (specialMappings[baseName]) return specialMappings[baseName];
  if (baseName.includes('-')) return `/${baseName}`;
  
  const kebabCase = baseName.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
  
  const pluralMap = {
    'group': '/groups',
    'friend': '/friends',
    'chat': '/chats',
    'message': '/messages',
    'notification': '/notifications',
    'setting': '/settings',
    'mood': '/moods',
    'note': '/notes',
    'media': '/media',
    'call': '/calls',
    'status': '/status',
    'user': '/users',
    'profile': '/profile',
    'token': '/tokens',
    'file': '/files',
    'template': '/templates',
    'category': '/categories',
    'feature': '/features'
  };
  
  return pluralMap[kebabCase] || `/${kebabCase}`;
}

function isPublicRoute(mountPath, filename) {
  // Auth routes are always public
  if (filename === 'auth.js') {
    return true;
  }

  // AUTH-X FIX: smart-groups.js has its own internal auth middleware
  // (the `auth()` function at the top of the file). Wrapping it in
  // authenticateToken here adds a double-auth that breaks every request
  // to Group OS endpoints. Mount without wrapper — internal auth is sufficient.
  if (filename === 'smart-groups.js') {
    return true;
  }

  // FIX (published accommodation listings never appear to buyers):
  // routes/accommodation.js was never require()'d anywhere by name — it
  // only ever got wired in through this scanner's auto-mount, which
  // derives an unmapped file's path from its filename ('accommodation.js'
  // -> '/accommodation', not in ROUTE_MAPPING or PUBLIC_PATHS) and, since
  // isPublicRoute() said "no", wrapped the WHOLE router in a hard
  // authenticateToken gate before any of its own routes ever ran. But the
  // file was written to manage its own auth per-route, exactly like
  // status.js/smart-groups.js above: GET /regions, /drilldown, /listings
  // (via optionalAuthenticateToken) and /listings/:id/availability are
  // meant to work for a logged-out visitor browsing stays, while
  // /listings/:id/book, /bookings/mine, /bookings/:id/cancel and
  // /seller/bookings already check req.user themselves and 401 on their
  // own if it's missing. The blanket wrapper made every one of those
  // "public" routes 401 for a logged-out buyer, so the Accommodation &
  // Rentals browse screen — which calls GET /api/accommodation/listings
  // with no login required, same as every other category — came back
  // empty regardless of how many listings were approved. A logged-in
  // seller checking their own fresh listing wouldn't always notice this,
  // since their own session already carried a valid token.
  if (filename === 'airtime.js') return true;

  if (filename === 'accommodation.js') {
    return true;
  }

  // FIX (contact-us-goes-nowhere): contact.js must allow anonymous visitors
  // to POST a message without a token. It applies its own
  // optionalAuthenticateToken (submit) / authenticateToken+adminOnly (admin
  // inbox) internally — see routes/contact.js.
  if (filename === 'contact.js') {
    return true;
  }
  
  // Check exact matches
  if (PUBLIC_PATHS.includes(mountPath)) {
    return true;
  }
  
  // Check if path starts with any public path
  for (const publicPath of PUBLIC_PATHS) {
    if (mountPath === publicPath) {
      return true;
    }
    if (mountPath.startsWith(publicPath + '/') && publicPath !== '/') {
      return true;
    }
  }
  
  // Health and status endpoints are public
  if (mountPath === '/health' || mountPath === '/status' || 
      mountPath === '/info' || mountPath === '/cors-info' ||
      mountPath === '/public') {
    return true;
  }
  
  // Status route has public endpoints, but protected ones need auth
  // We handle this by mounting the entire status router WITHOUT auth middleware,
  // because the status router itself handles auth internally for protected endpoints
  if (mountPath === '/status') {
    return true; // Mount without auth - status router handles its own auth
  }
  
  return false;
}

// ===== SCAN AND MOUNT ROUTERS =====
function scanAndMountRouters() {
  try {
    const files = fs.readdirSync(ROUTES_DIR);
    const routeFiles = files.filter(shouldProcessFile);
    
    _slog(`📁 Found ${routeFiles.length} route file(s)`);
    
    const results = {
      total: routeFiles.length,
      mounted: 0,
      failed: 0,
      mountedRoutes: [],
      failedRoutes: [],
      publicRoutes: [],
      protectedRoutes: []
    };
    
    routeFiles.sort().forEach(filename => {
      const mountPath = deriveMountPath(filename);
      const filePath = path.join(ROUTES_DIR, filename);
      
      try {
        // Clear require cache in development
        if (process.env.NODE_ENV !== 'production') {
          delete require.cache[require.resolve(filePath)];
        }
        
        const routeModule = require(filePath);
        const routeHandler = routeModule.default || routeModule;
        
        let routerInstance = routeHandler;
        if (typeof routeHandler === 'function' && !routeHandler.stack) {
          routerInstance = routeHandler();
        }
        
        if (!routerInstance || typeof routerInstance !== 'function') {
          throw new Error(`Invalid router export from ${filename}`);
        }
        
        // Determine if this route should have auth applied at the root level
        const isPublic = isPublicRoute(mountPath, filename);
        
        // Auth routes - mount without auth middleware (always public)
        if (filename === 'auth.js') {
          _slog(`🔓 ${mountPath} - PUBLIC (Auth routes - no auth required)`);
          router.use(mountPath, routerInstance);
          results.publicRoutes.push({ 
            filename, 
            path: mountPath,
            note: 'All auth endpoints are public (login, register, refresh, etc.)'
          });
        }
        // Status routes - mount WITHOUT auth middleware (handles its own auth internally)
        else if (filename === 'status.js') {
          _slog(`🔓 ${mountPath} - HYBRID (Status router handles its own auth - see breakdown below)`);
          router.use(mountPath, routerInstance);
          results.publicRoutes.push({ 
            filename, 
            path: mountPath,
            note: 'HYBRID ROUTER - Some endpoints public, some protected. See /api/status/auth-info for details.'
          });
        }
        // Other routes - apply auth middleware for protected routes
        else if (!isPublic) {
          _slog(`🔒 ${mountPath} - PROTECTED (JWT required)`);
          // Create a new router that applies auth middleware first
          const protectedRouter = express.Router();
          protectedRouter.use(authenticateToken);
          protectedRouter.use(routerInstance);
          router.use(mountPath, protectedRouter);
          results.protectedRoutes.push({ filename, path: mountPath });
        } 
        // Public routes (non-auth)
        else {
          _slog(`🔓 ${mountPath} - PUBLIC (No auth required)`);
          router.use(mountPath, routerInstance);
          results.publicRoutes.push({ filename, path: mountPath });
        }
        
        results.mounted++;
        results.mountedRoutes.push({
          filename,
          path: mountPath,
          routes: routerInstance.stack ? routerInstance.stack.length : 'unknown',
          authRequired: !isPublic && filename !== 'auth.js' && filename !== 'status.js',
          isPublic: isPublic || filename === 'auth.js'
        });
        
        _slog(`✅ Mounted: ${mountPath} from ${filename}`);
        
      } catch (error) {
        results.failed++;
        results.failedRoutes.push({
          filename,
          path: mountPath,
          error: error.message
        });
        console.error(`❌ Failed to mount ${filename}: ${error.message}`);
      }
    });
    
    return results;
    
  } catch (error) {
    console.error('❌ Failed to scan routes directory:', error.message);
    return { total: 0, mounted: 0, failed: 0, mountedRoutes: [], failedRoutes: [], publicRoutes: [], protectedRoutes: [] };
  }
}

// ===== EXECUTE ROUTER MOUNTING =====
// FIX: Safaricom's STK-push callback is server-to-server and carries no JWT, but
// every router that handled it (/marketplace, /payments, /tools) is wrapped in
// authenticateToken by the scanner below, so it 401'd and no M-Pesa order was ever
// confirmed. Register it publicly FIRST so it matches before any auth wrapper.
try {
  const _moneyRouter = require('./money');
  if (typeof _moneyRouter.mpesaCallback === 'function') {
    router.post(['/money/mpesa/callback', '/money/pay-callback'], _moneyRouter.mpesaCallback);
    _slog('✅ Public NECPRA Money M-Pesa callback registered (no auth)');
  }
} catch (e) {
  console.error('❌ Failed to register NECPRA Money M-Pesa callback:', e.message);
}

try {
  const _mpCtrl = require('../controllers/marketplace.controller');
  ['/marketplace/payment/mpesa/callback', '/marketplace/payment/pay-callback', '/payments/mpesa/callback', '/payments/pay-callback'].forEach(p =>
    router.post(p, _mpCtrl.mpesaCallback.bind(_mpCtrl)));
  _slog('✅ Public M-Pesa callback registered (no auth)');
} catch (e) {
  console.error('❌ Failed to register public M-Pesa callback:', e.message);
}

// ONE shared STK callback for every module (marketplace, games, airtime, money, ...). Server-to-server, no JWT, so it is
// registered publicly BEFORE the scanner wraps /stk in authenticateToken. The legacy per-module callbacks above/below stay
// registered only so prompts that were already in flight before this deploy still settle.
try {
  const _stkRouter = require('./stk');
  router.post(['/stk/pay-callback'], _stkRouter.payCallback);
  _slog('✅ Public shared STK callback registered (no auth)');
} catch (e) {
  console.error('❌ Failed to register shared STK callback:', e.message);
}

// FIX (game coin purchase: "prompt sent" but coins/receipt never arrive): /games is mounted behind
// authenticateToken by the scanner below, and Safaricom's STK callback carries no JWT, so every real
// callback to /api/games/coins/payment-callback got a 401 before reaching the handler. Register it
// publicly FIRST, same as the marketplace/money callbacks above. The handler only acts on a pending
// purchase whose secret CheckoutRequestID it issued, and ignores everything else.
try {
  const _gamesRouter = require('./games');
  if (typeof _gamesRouter.paymentCallback === 'function') {
    router.post('/games/coins/payment-callback', _gamesRouter.paymentCallback);
    _slog('✅ Public games coin-purchase callback registered (no auth)');
  }
} catch (e) {
  console.error('❌ Failed to register games coin-purchase callback:', e.message);
}

// Daraja B2C (wallet withdrawal) Result/Timeout callbacks: server-to-server, no JWT, protected by a secret path segment.
try {
  const _walletRouter = require('./wallet');
  router.post('/wallet/b2c/result/:secret', _walletRouter.publicB2CResult);
  router.post('/wallet/b2c/timeout/:secret', _walletRouter.publicB2CTimeout);
  _slog('✅ Public wallet B2C callbacks registered (secret path, no JWT)');
} catch (e) {
  console.error('❌ Failed to register wallet B2C callbacks:', e.message);
}

// Brevo delivery reports: server-to-server, no JWT; authenticated by BREVO_WEBHOOK_SECRET.
router.post('/email/webhook', require('../services/emailService').webhookHandler);

const mountResults = scanAndMountRouters();

// FIX: tools.js's own route definitions are already prefixed with
// '/marketplace/...' (e.g. router.get('/marketplace/listings', ...)), which
// only resolves correctly if the whole file is mounted at root. The
// auto-discovery above mounts it at '/tools' instead (see ROUTE_MAPPING),
// so those routes were only reachable at /api/tools/marketplace/listings —
// not /api/marketplace/listings, which is what the frontend actually calls
// (loadListingsFromBackend(), loadSpotlightListingsFromBackend(), etc).
// That mismatch made every marketplace listing/spotlight/etc. fetch 404,
// which the frontend silently swallowed — the symptom being "Home shows
// nothing" and "listing never appears after approval".
// Mount the same tools.js router an additional time at root, wrapped with
// the same auth middleware as its normal /tools mount, so both paths work.
try {
  const toolsRouterAgain = require('./tools');
  const toolsInstance = (toolsRouterAgain.default || toolsRouterAgain);
  const protectedToolsRoot = express.Router();
  protectedToolsRoot.use(authenticateToken);
  protectedToolsRoot.use(toolsInstance);
  router.use('/', protectedToolsRoot);
  _slog('✅ Additionally mounted tools.js at root so /api/marketplace/* (its internal route prefix) resolves');
} catch (e) {
  console.error('❌ Failed to additionally mount tools.js at root:', e.message);
}

// ===== PRINT SUMMARY =====
_slog('\n' + '='.repeat(80));
_slog('📊 ROUTER MOUNT SUMMARY');
_slog('='.repeat(80));
_slog(`✅ Successfully mounted: ${mountResults.mounted}`);
_slog(`❌ Failed: ${mountResults.failed}`);
_slog('='.repeat(80) + '\n');

if (mountResults.failedRoutes.length > 0) {
  _slog('❌ Failed routes:');
  mountResults.failedRoutes.forEach(f => {
    _slog(`   - ${f.filename} -> ${f.path}: ${f.error}`);
  });
  _slog('');
}

// Print protected vs public routes
_slog('🔐 ROUTE AUTHENTICATION STATUS:');
_slog('-'.repeat(80));
_slog('   🔓 PUBLIC ROUTES (No auth required):');
mountResults.publicRoutes.forEach(route => {
  _slog(`      - ${route.path}${route.note ? ` (${route.note})` : ''}`);
});
_slog('');
_slog('   🔒 PROTECTED ROUTES (JWT required):');
mountResults.protectedRoutes.forEach(route => {
  _slog(`      - ${route.path}`);
});
_slog('');

// Print detailed status route breakdown
_slog('📋 DETAILED STATUS ROUTE AUTH BREAKDOWN:');
_slog('-'.repeat(80));
_slog('   🔓 PUBLIC Status Endpoints (no auth required):');
_slog('      GET    /api/status/health');
_slog('      GET    /api/status/');
_slog('      GET    /api/status/public');
_slog('      GET    /api/status/trending');
_slog('      GET    /api/status/search');
_slog('      GET    /api/status/mood/:moodType');
_slog('      GET    /api/status/:statusId');
_slog('      GET    /api/status/:statusId/comments');
_slog('      GET    /api/status/:statusId/likes');
_slog('      POST   /api/status/view');
_slog('      POST   /api/status/:statusId/view');
_slog('');
_slog('   🔒 PROTECTED Status Endpoints (JWT required):');
_slog('      POST   /api/status/');
_slog('      GET    /api/status/my');
_slog('      GET    /api/status/friends');
_slog('      GET    /api/status/stats');
_slog('      GET    /api/status/user/:userId');
_slog('      PUT    /api/status/:statusId');
_slog('      DELETE /api/status/:statusId');
_slog('      POST   /api/status/:statusId/like');
_slog('      DELETE /api/status/:statusId/like');
_slog('      POST   /api/status/:statusId/comment');
_slog('      DELETE /api/status/:statusId/comment/:commentId');
_slog('='.repeat(80) + '\n');

// ===== STATUS AUTH INFO ENDPOINT =====
router.get('/status/auth-info', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Status API Authentication Information',
    routerAuthMode: 'INTERNAL - Status router handles its own authentication',
    note: 'No auth middleware is applied at the router level in index.js',
    publicEndpoints: [
      { method: 'GET', path: '/api/status/health', description: 'Health check' },
      { method: 'GET', path: '/api/status/', description: 'Get all active public statuses' },
      { method: 'GET', path: '/api/status/public', description: 'Alias for public statuses' },
      { method: 'GET', path: '/api/status/trending', description: 'Get trending statuses (last 24h)' },
      { method: 'GET', path: '/api/status/search', description: 'Search public statuses', queryParams: ['q'] },
      { method: 'GET', path: '/api/status/mood/:moodType', description: 'Filter statuses by mood' },
      { method: 'GET', path: '/api/status/:statusId', description: 'Get single status (public if isPublic=true)' },
      { method: 'GET', path: '/api/status/:statusId/comments', description: 'Get comments on a status' },
      { method: 'GET', path: '/api/status/:statusId/likes', description: 'Get likes on a status' },
      { method: 'POST', path: '/api/status/view', description: 'Record a view (body: { statusId })' },
      { method: 'POST', path: '/api/status/:statusId/view', description: 'Record a view via URL param' }
    ],
    protectedEndpoints: [
      { method: 'POST', path: '/api/status/', description: 'Create a new status', auth: 'JWT Required' },
      { method: 'GET', path: '/api/status/my', description: 'Get current user\'s statuses', auth: 'JWT Required' },
      { method: 'GET', path: '/api/status/friends', description: 'Get friends\' statuses', auth: 'JWT Required' },
      { method: 'GET', path: '/api/status/stats', description: 'Get user status statistics', auth: 'JWT Required' },
      { method: 'GET', path: '/api/status/user/:userId', description: 'Get specific user\'s statuses', auth: 'JWT Required' },
      { method: 'PUT', path: '/api/status/:statusId', description: 'Update a status', auth: 'JWT Required (owner only)' },
      { method: 'DELETE', path: '/api/status/:statusId', description: 'Delete a status', auth: 'JWT Required (owner only)' },
      { method: 'POST', path: '/api/status/:statusId/like', description: 'Like a status', auth: 'JWT Required' },
      { method: 'DELETE', path: '/api/status/:statusId/like', description: 'Unlike a status', auth: 'JWT Required' },
      { method: 'POST', path: '/api/status/:statusId/comment', description: 'Comment on a status', auth: 'JWT Required' },
      { method: 'DELETE', path: '/api/status/:statusId/comment/:commentId', description: 'Delete a comment', auth: 'JWT Required (owner only)' }
    ],
    authenticationMethod: 'JWT Bearer Token in Authorization header',
    headerExample: 'Authorization: Bearer <your_jwt_token>'
  });
});

// ===== TEST ENDPOINT =====
router.get('/test', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'API router is working',
    timestamp: new Date().toISOString(),
    mountedRoutes: mountResults.mountedRoutes.map(r => ({
      path: r.path,
      source: r.filename,
      routes: r.routes,
      authRequired: r.authRequired
    })),
    publicRoutes: mountResults.publicRoutes.map(r => r.path),
    protectedRoutes: mountResults.protectedRoutes.map(r => r.path),
    statusAuthInfo: '/api/status/auth-info',
    note: 'Auth is applied at route level. Protected routes require JWT token. Status router handles its own auth internally.'
  });
});

// ===== ROOT INFO ENDPOINT =====
router.get('/', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'API Server is running',
    version: process.env.npm_package_version || '1.0.0',
    timestamp: new Date().toISOString(),
    mountedRoutesCount: mountResults.mounted,
    routes: mountResults.mountedRoutes.map(r => ({
      path: r.path,
      authRequired: r.authRequired
    })),
    authentication: {
      mode: 'Route-level auth middleware',
      description: 'Auth middleware applied to protected routes in index.js',
      publicPaths: [
        '/api/auth/*',
        '/api/health',
        '/api/status (HYBRID - see /api/status/auth-info)',
        '/api/info',
        '/api/cors-info',
        '/'
      ],
      protectedRoutes: mountResults.protectedRoutes.map(r => r.path),
      statusAuthInfo: '/api/status/auth-info - Detailed breakdown of public/protected status endpoints',
      note: 'Status router handles its own auth internally for public/protected distinction. No auth middleware applied at router level.'
    }
  });
});

// ===== HEALTH CHECK =====
router.get('/health', (req, res) => {
  res.status(200).json({
    success: true,
    status: 'healthy',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    memory: process.memoryUsage(),
    routes: {
      total: mountResults.mounted,
      public: mountResults.publicRoutes.length,
      protected: mountResults.protectedRoutes.length
    }
  });
});

// ===== API INFO =====
router.get('/info', (req, res) => {
  res.status(200).json({
    success: true,
    name: 'Necpra API',
    version: '1.0.0',
    environment: process.env.NODE_ENV || 'development',
    timestamp: new Date().toISOString(),
    endpoints: {
      public: mountResults.publicRoutes.map(r => r.path),
      protected: mountResults.protectedRoutes.map(r => r.path)
    },
    statusEndpoints: {
      info: '/api/status/auth-info',
      note: 'Status API has mixed public/protected endpoints - check the auth-info endpoint for details'
    },
    authentication: {
      type: 'JWT Bearer Token',
      header: 'Authorization: Bearer <token>',
      publicEndpoints: [
        'POST /api/auth/login',
        'POST /api/auth/register',
        'POST /api/auth/refresh',
        'POST /api/auth/forgot-password',
        'POST /api/auth/reset-password',
        'GET /api/health',
        'GET /api/status/* (public endpoints only - see auth-info)',
        'GET /api/info',
        'GET /api/cors-info'
      ]
    }
  });
});

// ===== CORS INFO =====
router.get('/cors-info', (req, res) => {
  const corsManager = req.app.locals.corsManager;
  res.status(200).json({
    success: true,
    environment: process.env.NODE_ENV || 'development',
    allowedOrigins: corsManager ? corsManager.getAllowedOrigins() : [],
    totalOrigins: corsManager ? corsManager.getAllowedOrigins().length : 0,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Idempotency-Key', 'X-Money-Step-Up']
  });
});


// ===== FIX: /api/deletions — early stub, Phase10 populates once ready =====
// Added to prevent 404 storm on Render cold-start. CacheFoundationLayer.js
// polls this endpoint. Without this stub every request during Phase10 init
// returned 404, spamming logs and triggering the circuit-breaker prematurely.
router.get('/deletions', (req, res) => {
  const phase10 = req.app.locals.phase10Registry;
  const deletions = (phase10 && typeof phase10.getDeletions === 'function')
    ? phase10.getDeletions()
    : [];
  res.status(200).json({ ok: true, deletions });
});

// ===== 404 HANDLER FOR UNKNOWN ROUTES =====
router.use('*', (req, res) => {
  const availableRoutes = [
    ...mountResults.publicRoutes.map(r => r.path),
    ...mountResults.protectedRoutes.map(r => r.path),
    '/api/status/auth-info'
  ];
  
  res.status(404).json({
    success: false,
    message: `Route ${req.originalUrl} not found`,
    timestamp: new Date().toISOString(),
    availableRoutes: availableRoutes,
    note: 'All routes are auto-discovered from src/routes directory',
    authInfo: {
      mode: 'Route-level authentication',
      publicPaths: [
        '/api/auth/login',
        '/api/auth/register',
        '/api/health',
        '/api/status (HYBRID)',
        '/api/status/auth-info',
        '/api/info',
        '/'
      ],
      protectedRoutes: mountResults.protectedRoutes.map(r => r.path),
      statusAuthInfo: 'GET /api/status/auth-info for detailed status endpoint breakdown'
    }
  });
});

module.exports = router;