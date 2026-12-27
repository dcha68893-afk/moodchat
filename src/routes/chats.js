const path = require('path');
const asyncHandler = require('express-async-handler');
const express = require('express');
const router = express.Router();
const { Op } = require('sequelize');
const db = require('../models');

// ── CRITICAL: Inject global.__socketIO into req.io so all handlers can emit ──
router.use((req, _, next) => { if (!req.io) req.io = global.__socketIO || null; next(); });

// These will now work correctly with the new getters
const User = db.User;
// Reuse the lastSeen privacy enforcement built in users.js instead of
// duplicating it — see that file for _applyLastSeenPrivacy.
const applyLastSeenPrivacy = require('./users').applyLastSeenPrivacy;
const Chat = db.Chat;
const Message = db.Message;
const ChatParticipant = db.ChatParticipant;
const messageDeliveryService = require('../services/messageDeliveryService');

// Add validation
if (!Chat || !User || !Message || !ChatParticipant) {
    console.error('[Chats] Missing models:', {
        Chat: !!Chat,
        User: !!User,
        Message: !!Message,
        ChatParticipant: !!ChatParticipant
    });
}
// Import middleware
const { apiRateLimiter } = require('../middleware/rateLimiter');
// ✅ FIX 12: Use webSocketService for live socket delivery (it maintains the in-memory onlineUsers map).
// chats.js previously relied on User.socketIds from DB which is never updated by webSocketService.
let _wsService = null;
function getWsService() {
    if (!_wsService) {
        try { _wsService = require('../services/webSocketService'); } catch (_) {}
    }
    return _wsService;
}

// ✅ FIX 12: Universal emit helper — tries wsService rooms first, then socketId loop fallback.
async function emitToUser(io, userId, event, payload) {
    const ws = getWsService();
    if (ws && typeof ws.sendToUser === 'function') {
        const delivered = await ws.sendToUser(userId, event, payload);
        if (delivered) return;
    }
    // Fallback: io rooms (works if socket joined user room via webSocketService.registerUser)
    if (io) {
        io.to([`user:${userId}`, `user_${userId}`]).emit(event, payload);
    }
}

console.log('✅ Chats routes initialized (v2.0.0 - Complete CRUD)');

// Helper function to get user ID with validation
const getUserId = (req) => {
    if (!req.user) {
        console.error('[Chats] req.user is undefined!');
        return null;
    }
    return req.user.userId || req.user.id;
};

// Helper function to check models
const checkModels = (res) => {
    if (!Chat || !User || !Message || !ChatParticipant) {
        console.error('[Chats] Required models not loaded');
        res.status(500).json({
            status: 'error',
            message: 'Chat service temporarily unavailable'
        });
        return false;
    }
    return true;
};

// FIX (deleted-message-reappears-as-chat-preview): GET /:chatId (messages.js)
// already excludes a message from a chat's history once it's globally
// deleted (isDeleted) or deleted just for this user (metadata.deletedFor
// contains their id) — see that route's comment for the full story. This
// list endpoint's "last message" include had neither filter, so a message
// the user deleted for themselves (or that was deleted for everyone) kept
// being picked as the chat's preview/lastMessage here even though it no
// longer appears in the open thread, and could resurface when the chat is
// reopened from Friends/Calls. Mirrors messages.js's `isDeleted = false AND
// NOT (metadata->'deletedFor' ? userId)` filter, translated to the ORM
// include used by this route (and by /archived/list below).
const buildVisibleLastMessageInclude = (userId) => ({
    model: Message,
    as: 'chatMessages',
    required: false,
    where: {
        isDeleted: false,
        [Op.and]: [
            db.sequelize.literal(
                `NOT (COALESCE("chatMessages"."metadata" -> 'deletedFor', '[]'::jsonb) ? ${db.sequelize.escape(String(userId))} OR COALESCE("chatMessages"."metadata" -> 'deletedFor', '[]'::jsonb) @> to_jsonb(${Number.isFinite(Number(userId)) ? Number(userId) : -1}::int))`
            )
        ]
    },
    limit: 1,
    order: [['createdAt', 'DESC']],
    attributes: ['id', 'content', 'type', 'createdAt', 'senderId']
});

// Helper function to get participant user IDs for a chat
const getChatParticipantIds = async (chatId) => {
    const participants = await ChatParticipant.findAll({
        where: { chatId: chatId },
        attributes: ['userId']
    });
    return participants.map(p => p.userId);
};

// Helper function to broadcast to chat participants
const broadcastToChat = async (req, chatId, event, data) => {
    if (!req.io) return;
    
    try {
        const participantIds = await getChatParticipantIds(chatId);
        // ✅ FIX 12d: Use for...of (not forEach) so await works correctly
        await Promise.allSettled(
            participantIds.map(uid => emitToUser(req.io, uid, event, data))
        );
    } catch (error) {
        console.error(`[Chats] Error broadcasting ${event}:`, error.message);
    }
};

// ============================================================================
// GET ALL CHATS FOR CURRENT USER
// ============================================================================
router.get(
    '/',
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
            
            if (!checkModels(res)) return;
            
            console.log('[Chats] Fetching chats for user:', userId);

            const { page = 1, limit = 50, includeArchived = false } = req.query;
            const offset = (parseInt(page) - 1) * parseInt(limit);
            
            // FIX (deleted-chat-resurrects-on-refresh): DELETE /:chatId marks a
            // chat with isActive:false, but this list query previously only
            // filtered on isArchived — so a deleted chat kept coming back on
            // every refresh because the server itself never stopped returning
            // it. isActive must always be excluded here regardless of the
            // includeArchived flag (that flag only controls archived chats,
            // which are a separate, intentionally-hidden state).
            const whereCondition = includeArchived === 'true'
                ? { isActive: { [Op.ne]: false } }
                : { isArchived: false, isActive: { [Op.ne]: false } };
            
            // DELTA SYNC: ?updatedSince=<ISO> returns only chats that changed (new message,
            // rename, etc.) after that moment, so reopening the app downloads changes
            // instead of the whole list again. Omit it for a full list.
            const _since = req.query.updatedSince ? new Date(req.query.updatedSince) : null;
            if (_since && !isNaN(_since.getTime())) {
                whereCondition[Op.or] = [
                    { updatedAt: { [Op.gt]: _since } },
                    { lastMessageAt: { [Op.gt]: _since } }
                ];
            }
            const { count, rows: chats } = await Chat.findAndCountAll({
                where: whereCondition,
                include: [
                    {
                        model: ChatParticipant,
                        as: 'chatParticipants',
                        where: { userId: userId },
                        required: true,
                        attributes: ['userId', 'joinedAt', 'hiddenAt']
                    },
                    {
                        model: User,
                        as: 'chatCreator',
                        attributes: ['id', 'username', 'avatar', 'firstName', 'lastName']
                    },
                    buildVisibleLastMessageInclude(userId)
                ],
                order: [['updatedAt', 'DESC']],
                offset,
                limit: parseInt(limit),
                distinct: true,
                subQuery: false
            });
            
            // ROOT-CAUSE FIX (DELETED CHAT STAYS IN THE LIST): "Delete chat" on a direct chat only sets chat_participants.hiddenAt for this
            // user (chatService.deleteChat). This route - the one the app really calls - never looked at hiddenAt, so the chat came back
            // from the server on every refresh (the phone only hid it while its own local note of the deletion survived). Leave out a chat
            // this user hid, until a newer message arrives (same rule chatService.getUserChats uses).
            const _hiddenOut = new Set();
            (chats || []).forEach((chat) => {
                const mine = (chat.chatParticipants || [])[0];
                const hiddenAt = mine && mine.hiddenAt ? new Date(mine.hiddenAt).getTime() : null;
                if (hiddenAt === null) return;
                const lastAt = chat.lastMessageAt ? new Date(chat.lastMessageAt).getTime() : 0;
                if (!(lastAt > hiddenAt)) _hiddenOut.add(chat.id);
            });
            const visibleChats = (chats || []).filter((chat) => !_hiddenOut.has(chat.id));

            // Format chats for response
            const formattedChats = await Promise.all(visibleChats.map(async (chat) => {
                const chatObj = chat.toJSON ? chat.toJSON() : chat;
                
                // FIXED: Use correct alias 'chatParticipantUser' instead of 'user'
                const participants = await ChatParticipant.findAll({
                    where: { chatId: chat.id },
                    include: [{
                        model: User,
                        as: 'chatParticipantUser',
                        attributes: ['id', 'username', 'avatar', 'firstName', 'lastName', 'status', 'lastSeen', 'email', 'settings']
                    }]
                });

                // FIX: lastSeen privacy was never checked here — enforce it
                // before it reaches otherParticipant below.
                const participantUsers = participants.map(p => p.chatParticipantUser).filter(Boolean);
                if (participantUsers.length > 0) {
                    await applyLastSeenPrivacy(participantUsers, userId);
                }

                // FIXED: Use the correct alias 'chatParticipantUser'
                chatObj.participants = participantUsers.map(p => {
                    const j = p.toJSON ? p.toJSON() : p;
                    delete j.settings;
                    return j;
                });
                
                // Calculate unread count for this user
                // FIX (UNREAD-COUNT-DUAL-SYSTEM): was Message.count({isRead:false}),
                // a column the live mark-as-read flow never updates — see
                // messageDeliveryService.getUnreadCountForChat's doc comment.
                const unreadCount = await messageDeliveryService.getUnreadCountForChat(chat.id, userId);
                chatObj.unreadCount = unreadCount || 0;
                
                // For direct chats, get the other participant
                if (chatObj.type === 'direct') {
                    const otherParticipant = chatObj.participants?.find(p => p && p.id !== userId);
                    if (otherParticipant) {
                        const displayName = [otherParticipant.firstName, otherParticipant.lastName].filter(Boolean).join(' ').trim() || otherParticipant.username;
                        chatObj.otherParticipant = {
                            id: otherParticipant.id,
                            username: otherParticipant.username,
                            avatar: otherParticipant.avatar,
                            displayName: displayName,
                            status: otherParticipant.status || 'offline',
                            lastSeen: otherParticipant.lastSeen
                        };
                        chatObj.chatName = displayName;
                        chatObj.avatar = otherParticipant.avatar;
                        // FIX: Add friendId/friendName/friendAvatar so messages-core can match
                        // existing conversations without scanning participants array
                        chatObj.friendId     = otherParticipant.id;
                        chatObj.friendName   = displayName;
                        chatObj.friendAvatar = otherParticipant.avatar || null;
                    }
                } else if (chatObj.type === 'group') {
                    chatObj.chatName = chatObj.name;
                    chatObj.participantCount = chatObj.participants?.length || 0;
                }
                
                return chatObj;
            }));
            
            res.status(200).json({
                status: 'success',
                data: {
                    chats: formattedChats,
                    pagination: {
                        total: Math.max(0, count - _hiddenOut.size),
                        page: parseInt(page),
                        limit: parseInt(limit),
                        pages: Math.ceil(Math.max(0, count - _hiddenOut.size) / parseInt(limit))
                    }
                }
            });
        } catch (error) {
            console.error('[Chats] Error fetching chats:', error.message);
            console.error('[Chats] Stack:', error.stack);
            res.status(500).json({
                status: 'error',
                message: 'Failed to fetch chats',
                error: process.env.NODE_ENV === 'development' ? error.message : undefined
            });
        }
    })
);

// ============================================================================
// GET SINGLE CHAT BY ID
// ============================================================================
router.get(
    '/:chatId',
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
            
            if (!checkModels(res)) return;
            
            const { chatId } = req.params;
            
            if (!chatId) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Chat ID is required'
                });
            }
            
            // Check if user is participant
            const isParticipant = await ChatParticipant.findOne({
                where: {
                    chatId: chatId,
                    userId: userId
                }
            });
            
            if (!isParticipant) {
                return res.status(403).json({
                    status: 'error',
                    message: 'Access denied to this chat'
                });
            }
            
            const chat = await Chat.findByPk(chatId, {
                include: [
                    {
                        model: User,
                        as: 'chatCreator',
                        attributes: ['id', 'username', 'avatar', 'firstName', 'lastName']
                    }
                ]
            });
            
            if (!chat) {
                return res.status(404).json({
                    status: 'error',
                    message: 'Chat not found'
                });
            }
            
            const chatObj = chat.toJSON ? chat.toJSON() : chat;
            
            // FIXED: Use correct alias 'chatParticipantUser'
            const participants = await ChatParticipant.findAll({
                where: { chatId: chat.id },
                include: [{
                    model: User,
                    as: 'chatParticipantUser',
                    attributes: ['id', 'username', 'avatar', 'firstName', 'lastName', 'status', 'lastSeen', 'email', 'settings']
                }]
            });

            // FIX: enforce lastSeen privacy before it reaches otherParticipant below.
            const participantUsers2 = participants.map(p => p.chatParticipantUser).filter(Boolean);
            if (participantUsers2.length > 0) {
                await applyLastSeenPrivacy(participantUsers2, userId);
            }

            // FIXED: Use the correct alias 'chatParticipantUser'
            chatObj.participants = participantUsers2.map(p => {
                const j = p.toJSON ? p.toJSON() : p;
                delete j.settings;
                return j;
            });
            
            // Calculate unread count
            // FIX (UNREAD-COUNT-DUAL-SYSTEM): see doc comment on
            // messageDeliveryService.getUnreadCountForChat.
            const unreadCount = await messageDeliveryService.getUnreadCountForChat(chat.id, userId);
            chatObj.unreadCount = unreadCount || 0;
            
            // For direct chats, get the other participant
            if (chatObj.type === 'direct') {
                const otherParticipant = chatObj.participants?.find(p => p && p.id !== userId);
                if (otherParticipant) {
                    const displayName = [otherParticipant.firstName, otherParticipant.lastName].filter(Boolean).join(' ').trim() || otherParticipant.username;
                    chatObj.otherParticipant = {
                        id: otherParticipant.id,
                        username: otherParticipant.username,
                        avatar: otherParticipant.avatar,
                        displayName: displayName,
                        status: otherParticipant.status || 'offline',
                        lastSeen: otherParticipant.lastSeen,
                        email: otherParticipant.email
                    };
                    chatObj.chatName    = displayName;
                    chatObj.avatar      = otherParticipant.avatar;
                    // FIX: expose top-level friendId/friendName/friendAvatar
                    chatObj.friendId     = otherParticipant.id;
                    chatObj.friendName   = displayName;
                    chatObj.friendAvatar = otherParticipant.avatar || null;
                }
            } else if (chatObj.type === 'group') {
                chatObj.chatName = chatObj.name;
                chatObj.participantCount = chatObj.participants?.length || 0;
                chatObj.isCreator = chatObj.createdBy === userId;
            }
            
            res.status(200).json({
                status: 'success',
                data: { chat: chatObj }
            });
        } catch (error) {
            console.error('[Chats] Error fetching chat:', error.message);
            res.status(500).json({
                status: 'error',
                message: 'Failed to fetch chat'
            });
        }
    })
);

// ============================================================================
// PHASE 23 — SHARED DIRECT-CHAT RESOLUTION (single implementation)
// ============================================================================
// FIX (CONSOLIDATE-DIRECT-CHAT-RESOLUTION, corrected): the comment above this
// function claimed it was "extracted into one function both routes call" —
// but tracing the actual code (not the comment) showed this was still a
// full, independent reimplementation of the same advisory-lock find-or-
// create logic already living in src/services/directChatResolver.js, which
// messageDeliveryService.js genuinely does delegate to. Two hand-maintained
// copies of identical lock/lookup/create logic is exactly the drift risk
// directChatResolver.js's own header warns about — and concretely, it meant
// this copy never got the isBlocked() check added to the shared resolver
// (see ENFORCE-BLOCK-ON-CONVERSATION-CREATION), so a blocked user could
// still open a chat via POST /start or /bootstrap (Profile, Marketplace,
// Search, Friends, Notifications, etc.) even though the REST/socket send
// paths now correctly reject it. This function now delegates to the one
// real shared implementation and keeps only the caller-specific side effect
// (emitting 'chat:created' with this route's request-scoped display data),
// which is exactly what the shared resolver was designed to leave to its
// callers. Return shape and behavior for existing callers are unchanged.
async function resolveOrCreateDirectChat(userId, otherUser, req) {
    const { resolveOrCreateDirectChat: _sharedResolve } = require('../services/directChatResolver');
    const { chat: newChatOrExisting, isNew } = await _sharedResolve({
        userId,
        otherUserId: otherUser.id,
        otherUser,
    });

    if (isNew && req.io) {
        const displayName = [otherUser.firstName, otherUser.lastName].filter(Boolean).join(' ').trim() || otherUser.username;
        const chatData = {
            id: newChatOrExisting.id,
            type: 'direct',
            otherParticipant: {
                id: otherUser.id,
                username: otherUser.username,
                avatar: otherUser.avatar,
                displayName: displayName,
                status: otherUser.status || 'offline'
            },
            chatName: displayName,
            createdAt: newChatOrExisting.createdAt,
            updatedAt: newChatOrExisting.updatedAt
        };
        await emitToUser(req.io, userId, 'chat:created', chatData);
        const otherUserChatData = {
            ...chatData,
            otherParticipant: {
                id: userId,
                username: req.user?.username || 'User',
                avatar: req.user?.avatar || null,
                displayName: req.user?.username || 'User'
            }
        };
        await emitToUser(req.io, otherUser.id, 'chat:created', otherUserChatData);
    }

    return { chat: newChatOrExisting, isNew };
}

function _formatDirectChatPayload(chat, otherUser) {
    const displayName = [otherUser.firstName, otherUser.lastName].filter(Boolean).join(' ').trim() || otherUser.username;
    return {
        id: chat.id,
        chatId: chat.id,
        type: 'direct',
        otherParticipant: {
            id: otherUser.id,
            username: otherUser.username,
            avatar: otherUser.avatar,
            displayName: displayName,
            status: otherUser.status || 'offline',
            lastSeen: otherUser.lastSeen
        },
        chatName:    displayName,
        friendId:     otherUser.id,
        friendName:   displayName,
        friendAvatar: otherUser.avatar || null,
        avatar:       otherUser.avatar,
        createdAt:    chat.createdAt,
        updatedAt:    chat.updatedAt,
        unreadCount: 0
    };
}

// ============================================================================
// START DIRECT MESSAGE CHAT (FIND-OR-CREATE) - NO DUPLICATES
// ============================================================================
router.post(
    '/start',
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
            
            if (!checkModels(res)) return;
            
            const { userId: otherUserId } = req.body;
            
            if (!otherUserId) {
                return res.status(400).json({
                    status: 'error',
                    message: 'User ID is required'
                });
            }
            
            if (otherUserId === userId) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Cannot start a chat with yourself'
                });
            }
            
            // Verify other user exists
            const otherUser = await User.findByPk(otherUserId, {
                attributes: ['id', 'username', 'avatar', 'firstName', 'lastName', 'status', 'lastSeen', 'settings']
            });
            
            if (!otherUser) {
                return res.status(404).json({
                    status: 'error',
                    message: 'User not found'
                });
            }

            // FIX: enforce lastSeen privacy — otherUser.lastSeen is read below
            // in two places without ever checking this user's privacy setting.
            await applyLastSeenPrivacy(otherUser, userId);

            // FIX (BOOTSTRAP-CONSOLIDATION): delegate to the single shared
            // resolveOrCreateDirectChat() implementation (see above) instead
            // of duplicating the advisory-lock find-or-create logic here.
            // Response shape below is unchanged from before this refactor.
            const { chat: resultChat, isNew } = await resolveOrCreateDirectChat(userId, otherUser, req);
            const payload = _formatDirectChatPayload(resultChat, otherUser);

            res.status(isNew ? 201 : 200).json({
                status: 'success',
                success: true,
                message: isNew ? 'Direct chat created successfully' : 'Existing direct chat found',
                data: { chat: payload }
            });
        } catch (error) {
            // FIX (Privacy architecture audit, item #7): this used to hard-code
            // a 500 "Failed to start direct chat" for every failure, including
            // the block check and (now) the "Who can message me" privacy
            // checks in resolveOrCreateDirectChat — masking a legitimate 403
            // as a generic server error and hiding the real reason from the
            // frontend. Surface those specific, expected cases as 403s with
            // their real message; anything else keeps the original 500.
            if (error.code === 'USER_BLOCKED' || error.code === 'MESSAGING_DISABLED' || error.code === 'MESSAGING_FRIENDS_ONLY') {
                return res.status(403).json({ status: 'error', message: error.message, code: error.code });
            }
            console.error('[Chats] Error starting direct chat:', error.message);
            console.error('[Chats] Stack:', error.stack);
            res.status(500).json({
                status: 'error',
                message: 'Failed to start direct chat',
                error: process.env.NODE_ENV === 'development' ? error.message : undefined
            });
        }
    })
);

// ============================================================================
// PHASE 23 — CONVERSATION BOOTSTRAP (single gateway into messaging)
// ============================================================================
// FIX (BOOTSTRAP-CONSOLIDATION): Friend, Status, Calls, Marketplace, Search,
// Notifications, Profile, and Recent Contacts each used to resolve a
// conversation, the receiver, and the E2E key independently (or relied on
// Chat History's already-populated in-memory cache), which is the root
// cause documented across this app's history: "message delivered but not
// displayed unless opened via Chat History", "receiverId = ?", "public key
// missing". This endpoint returns everything a chat panel needs in one
// round trip, in a fixed order, so no caller can end up with a half-built
// conversation. It reuses the exact same conversation-resolution function
// /start uses (resolveOrCreateDirectChat) — never a second implementation —
// and fetches the recipient's key directly once the chat exists, with no
// friend-status gate (messaging/calling is allowed friend or non-friend —
// see _canSeeEncryptionKey in encryption.js for the one remaining
// restriction, an explicit block).
router.post(
    '/bootstrap',
    apiRateLimiter,
    asyncHandler(async (req, res) => {
        const stage = { current: 'AUTHENTICATING' };
        try {
            const userId = getUserId(req);
            if (!userId) {
                return res.status(401).json({ status: 'error', stage: stage.current, message: 'Authentication required' });
            }
            if (!checkModels(res)) return;

            stage.current = 'RESOLVING_USER';
            const { targetUserId, conversationId: optionalConversationId, sourceModule } = req.body || {};

            if (!targetUserId && !optionalConversationId) {
                return res.status(400).json({ status: 'error', stage: stage.current, message: 'targetUserId or conversationId is required' });
            }

            let otherUser = null;
            let resultChat = null;

            if (optionalConversationId) {
                // Caller already knows the conversation (e.g. reopening a pinned
                // or archived chat) — verify membership and derive the receiver
                // from participants instead of re-resolving by targetUserId.
                stage.current = 'RESOLVING_CONVERSATION';
                const chat = await Chat.findByPk(optionalConversationId);
                if (!chat) {
                    return res.status(404).json({ status: 'error', stage: stage.current, message: 'Conversation not found' });
                }
                const membership = await ChatParticipant.findOne({ where: { chatId: chat.id, userId } });
                if (!membership) {
                    return res.status(403).json({ status: 'error', stage: stage.current, message: 'Not a participant of this conversation' });
                }
                resultChat = chat;
                if (chat.type === 'direct') {
                    const otherParticipant = await ChatParticipant.findOne({ where: { chatId: chat.id, userId: { [Op.ne]: userId } } });
                    if (otherParticipant) {
                        otherUser = await User.findByPk(otherParticipant.userId, {
                            attributes: ['id', 'username', 'avatar', 'firstName', 'lastName', 'status', 'lastSeen', 'settings']
                        });
                    }
                }
            } else {
                stage.current = 'RESOLVING_USER';
                if (String(targetUserId) === String(userId)) {
                    return res.status(400).json({ status: 'error', stage: stage.current, message: 'Cannot start a chat with yourself' });
                }
                otherUser = await User.findByPk(targetUserId, {
                    attributes: ['id', 'username', 'avatar', 'firstName', 'lastName', 'status', 'lastSeen', 'settings']
                });
                if (!otherUser) {
                    return res.status(404).json({ status: 'error', stage: stage.current, message: 'User not found' });
                }
                await applyLastSeenPrivacy(otherUser, userId);

                stage.current = 'RESOLVING_CONVERSATION';
                const resolved = await resolveOrCreateDirectChat(userId, otherUser, req);
                resultChat = resolved.chat;
            }

            if (!otherUser) {
                // Group chat via conversationId, or a direct chat whose other
                // participant row is somehow missing — never leave receiverId
                // unresolved, abort loudly per the "never receiverId = ?" rule.
                if (resultChat && resultChat.type !== 'direct') {
                    // group path: receiver concept doesn't apply the same way —
                    // fall through with otherUser left null, participants list
                    // covers this below.
                } else {
                    return res.status(422).json({ status: 'error', stage: 'RESOLVING_CONVERSATION', message: 'Could not resolve receiver' });
                }
            }

            // Full participant list (id/name/avatar) for the group case and
            // for completeness on the direct case.
            stage.current = 'RESOLVING_CONVERSATION';
            const participantRows = await ChatParticipant.findAll({
                where: { chatId: resultChat.id },
                include: [{ model: User, as: 'chatParticipantUser', attributes: ['id', 'username', 'avatar', 'firstName', 'lastName'] }]
            });
            const participantProfiles = participantRows
                .map(p => p.chatParticipantUser)
                .filter(Boolean)
                .map(u => ({
                    id: u.id,
                    username: u.username,
                    avatar: u.avatar,
                    displayName: [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.username
                }));

            // Public keys — sender's own key plus the receiver's, resolved
            // together so the frontend never has to make a second round trip
            // before Send can be enabled. Uses the same authorization rule as
            // GET /api/encryption/keys/:userId (shared chat now exists, so
            // this always passes for a chat that was just resolved above).
            stage.current = 'LOADING_KEYS';
            const sequelize = db.sequelize;
            const [myKeyRows, theirKeyRows] = await Promise.all([
                sequelize.query(
                    `SELECT "keyId","publicKey" FROM user_encryption_keys WHERE "userId"=:uid AND "isActive"=true ORDER BY "createdAt" DESC LIMIT 1`,
                    { replacements: { uid: userId }, type: sequelize.QueryTypes.SELECT }
                ).catch(() => []),
                otherUser ? sequelize.query(
                    `SELECT "keyId","publicKey" FROM user_encryption_keys WHERE "userId"=:uid AND "isActive"=true ORDER BY "createdAt" DESC LIMIT 1`,
                    { replacements: { uid: otherUser.id }, type: sequelize.QueryTypes.SELECT }
                ).catch(() => []) : Promise.resolve([])
            ]);

            stage.current = 'LOADING_MESSAGES';
            const recentMessages = await Message.findAll({
                where: { chatId: resultChat.id, isDeleted: false },
                order: [['createdAt', 'DESC']],
                limit: 30,
                attributes: ['id', 'chatId', 'senderId', 'content', 'type', 'isEdited', 'editedAt', 'createdAt', 'updatedAt', 'replyToId']
            });
            // FIX (UNREAD-COUNT-DUAL-SYSTEM): see doc comment on
            // messageDeliveryService.getUnreadCountForChat.
            const unreadCount = await messageDeliveryService.getUnreadCountForChat(resultChat.id, userId);

            stage.current = 'READY';
            const chatObj = resultChat.toJSON ? resultChat.toJSON() : resultChat;

            res.status(200).json({
                status: 'success',
                success: true,
                data: {
                    conversationId: resultChat.id,
                    conversationType: chatObj.type,
                    senderId: userId,
                    receiverId: otherUser ? otherUser.id : null,
                    participantIds: participantProfiles.map(p => p.id),
                    participantProfiles,
                    otherParticipant: otherUser ? _formatDirectChatPayload(resultChat, otherUser).otherParticipant : null,
                    chatName: otherUser
                        ? _formatDirectChatPayload(resultChat, otherUser).chatName
                        : chatObj.name,
                    publicKeys: {
                        mine: myKeyRows && myKeyRows[0] ? myKeyRows[0] : null,
                        theirs: theirKeyRows && theirKeyRows[0] ? theirKeyRows[0] : null
                    },
                    permissions: { canSend: true, canCall: true, canReact: true },
                    socketRoom: `user:${userId}`,
                    lastSequence: recentMessages.length > 0 ? recentMessages[0].id : null,
                    latestMessages: recentMessages.reverse(),
                    unreadCount: unreadCount || 0,
                    sourceModule: sourceModule || null,
                    conversationState: 'READY'
                }
            });
        } catch (error) {
            console.error('[Chats] Error in /bootstrap at stage', stage.current, ':', error.message);
            res.status(500).json({
                status: 'error',
                stage: stage.current,
                message: 'Failed to bootstrap conversation',
                error: process.env.NODE_ENV === 'development' ? error.message : undefined
            });
        }
    })
);

// ============================================================================
// CREATE GROUP CHAT
// ============================================================================
router.post(
    '/',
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
            
            if (!checkModels(res)) return;
            
            const { name, participantIds, description, avatar } = req.body;
            
            if (!name || !name.trim()) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Group name is required'
                });
            }
            
            if (name.length > 100) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Group name must be less than 100 characters'
                });
            }
            
            if (!Array.isArray(participantIds) || participantIds.length === 0) {
                return res.status(400).json({
                    status: 'error',
                    message: 'At least one participant is required'
                });
            }
            
            // Ensure unique participants and include creator
            const { canAddToGroup } = require('../utils/groupAddPolicy');
            const requested = [...new Set(participantIds.map(Number).filter(id => id && id !== Number(userId)))];
            const allowed = [];
            for (const id of requested) if (await canAddToGroup(User.sequelize, id, userId)) allowed.push(id);
            if (!allowed.length) {
                return res.status(403).json({ status: 'error', message: 'None of the selected people allow being added to groups by you' });
            }
            const allParticipants = [...new Set([userId, ...allowed])];
            
            // Verify all participants exist
            const participants = await User.findAll({
                where: { id: allParticipants },
                attributes: ['id', 'username', 'avatar', 'firstName', 'lastName']
            });
            
            if (participants.length !== allParticipants.length) {
                const foundIds = participants.map(p => p.id);
                const missingIds = allParticipants.filter(id => !foundIds.includes(id));
                return res.status(404).json({
                    status: 'error',
                    message: `Users not found: ${missingIds.join(', ')}`
                });
            }
            
            const currentUser = participants.find(p => p.id === userId);
            
            // Create group chat
            const chat = await Chat.create({
                type: 'group',
                name: name.trim(),
                description: description?.trim() || null,
                avatar: avatar || null,
                createdBy: userId,
                isActive: true,
                createdAt: new Date(),
                updatedAt: new Date()
            });
            
            if (!chat) {
                return res.status(500).json({
                    status: 'error',
                    message: 'Failed to create group chat'
                });
            }
            
            // Add participants
            const participantRecords = allParticipants.map(participantId => ({
                chatId: chat.id,
                userId: participantId,
                // The creator administers the group; without this the server's role checks
                // (announcements, disappearing messages, communities) refused them.
                role: participantId === userId ? 'admin' : 'member',
                joinedAt: new Date(),
                createdAt: new Date(),
                updatedAt: new Date()
            }));
            
            await ChatParticipant.bulkCreate(participantRecords);
            
            // Fetch created chat with details
            const createdChat = await Chat.findByPk(chat.id, {
                include: [
                    {
                        model: User,
                        as: 'chatCreator',
                        attributes: ['id', 'username', 'avatar', 'firstName', 'lastName']
                    }
                ]
            });
            
            const chatObj = createdChat.toJSON ? createdChat.toJSON() : createdChat;
            
            // Add participants to response
            chatObj.participants = participants.map(p => ({
                id: p.id,
                username: p.username,
                avatar: p.avatar,
                firstName: p.firstName,
                lastName: p.lastName
            }));
            chatObj.participantCount = participants.length;
            chatObj.isCreator = true;
            
            // Broadcast to all participants
            if (req.io) {
                const notificationData = {
                    chat: chatObj,
                    addedBy: {
                        id: userId,
                        username: currentUser?.username || req.user?.username,
                        avatar: currentUser?.avatar || req.user?.avatar
                    }
                };
                
                // ✅ FIX 12c: emit group:created to all participants via live wsService rooms
                await Promise.allSettled(
                    participants.map(participant =>
                        emitToUser(req.io, participant.id, 'group:created', notificationData)
                            .then(() => console.log(`[Chats] 📡 FIX12 group:created → uid=${participant.id}`))
                    )
                );
            }
            
            res.status(201).json({
                status: 'success',
                message: 'Group chat created successfully',
                data: { chat: chatObj }
            });
        } catch (error) {
            console.error('[Chats] Error creating group chat:', error.message);
            console.error('[Chats] Stack:', error.stack);
            res.status(500).json({
                status: 'error',
                message: 'Failed to create group chat',
                error: process.env.NODE_ENV === 'development' ? error.message : undefined
            });
        }
    })
);

// ============================================================================
// UPDATE CHAT (GROUP ONLY - NAME, DESCRIPTION, AVATAR)
// ============================================================================
router.patch(
    '/:chatId',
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
            
            if (!checkModels(res)) return;
            
            const { chatId } = req.params;
            const { name, description, avatar } = req.body;
            
            if (!chatId) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Chat ID is required'
                });
            }
            
            const chat = await Chat.findByPk(chatId);
            
            if (!chat) {
                return res.status(404).json({
                    status: 'error',
                    message: 'Chat not found'
                });
            }
            
            // Only group chats can be updated
            if (chat.type !== 'group') {
                return res.status(400).json({
                    status: 'error',
                    message: 'Only group chats can be updated'
                });
            }
            
            // Check if user is creator
            if (chat.createdBy !== userId) {
                return res.status(403).json({
                    status: 'error',
                    message: 'Only group creator can update chat settings'
                });
            }
            
            const updates = {};
            if (name && name.trim()) updates.name = name.trim();
            if (description !== undefined) updates.description = description?.trim() || null;
            if (avatar !== undefined) updates.avatar = avatar;
            updates.updatedAt = new Date();
            
            await chat.update(updates);
            
            const updatedChat = await Chat.findByPk(chatId, {
                include: [
                    {
                        model: User,
                        as: 'chatCreator',
                        attributes: ['id', 'username', 'avatar', 'firstName', 'lastName']
                    }
                ]
            });
            
            // Broadcast updates to all participants
            if (req.io) {
                await broadcastToChat(req, chatId, 'group:updated', {
                    chatId: chat.id,
                    updates: updates,
                    updatedBy: {
                        id: userId,
                        username: req.user?.username
                    },
                    timestamp: new Date().toISOString()
                });
            }
            
            res.status(200).json({
                status: 'success',
                message: 'Chat updated successfully',
                data: { chat: updatedChat }
            });
        } catch (error) {
            console.error('[Chats] Error updating chat:', error.message);
            res.status(500).json({
                status: 'error',
                message: 'Failed to update chat'
            });
        }
    })
);

// ============================================================================
// ADD PARTICIPANTS TO GROUP CHAT
// ============================================================================
router.post(
    '/:chatId/participants',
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
            
            if (!checkModels(res)) return;
            
            const { chatId } = req.params;
            const { participantIds } = req.body;
            
            if (!chatId) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Chat ID is required'
                });
            }
            
            if (!Array.isArray(participantIds) || participantIds.length === 0) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Participant IDs are required'
                });
            }
            
            const chat = await Chat.findByPk(chatId);
            
            if (!chat) {
                return res.status(404).json({
                    status: 'error',
                    message: 'Chat not found'
                });
            }
            
            // Only group chats can have participants added
            if (chat.type !== 'group') {
                return res.status(400).json({
                    status: 'error',
                    message: 'Only group chats support adding participants'
                });
            }
            
            // Check if user is creator
            if (chat.createdBy !== userId) {
                return res.status(403).json({
                    status: 'error',
                    message: 'Only group creator can add participants'
                });
            }
            
            // Get existing participants
            const existingParticipants = await ChatParticipant.findAll({
                where: { chatId: chat.id },
                attributes: ['userId']
            });
            const existingParticipantIds = new Set(existingParticipants.map(p => p.userId));
            
            // Filter out users already in chat
            const newParticipantIds = participantIds.filter(id => !existingParticipantIds.has(id));
            
            if (newParticipantIds.length === 0) {
                return res.status(400).json({
                    status: 'error',
                    message: 'All specified users are already in the chat'
                });
            }
            
            // Verify new participants exist
            const newParticipants = await User.findAll({
                where: { id: newParticipantIds },
                attributes: ['id', 'username', 'avatar', 'firstName', 'lastName']
            });
            
            if (newParticipants.length !== newParticipantIds.length) {
                const foundIds = newParticipants.map(p => p.id);
                const missingIds = newParticipantIds.filter(id => !foundIds.includes(id));
                return res.status(404).json({
                    status: 'error',
                    message: `Users not found: ${missingIds.join(', ')}`
                });
            }
            
            // Add new participants
            const participantRecords = newParticipants.map(participant => ({
                chatId: chat.id,
                userId: participant.id,
                joinedAt: new Date(),
                createdAt: new Date(),
                updatedAt: new Date()
            }));
            
            await ChatParticipant.bulkCreate(participantRecords);
            
            const currentUser = await User.findByPk(userId, {
                attributes: ['id', 'username', 'avatar']
            });
            
            // Broadcast to all participants
            if (req.io) {
                // ✅ FIX: Notify new participants (Promise.allSettled is await-safe)
                await Promise.allSettled(
                    newParticipants.map(p => emitToUser(req.io, p.id, 'group:joined', {
                        chat: { id: chat.id, name: chat.name, type: chat.type, avatar: chat.avatar },
                        addedBy: {
                            id: userId,
                            username: currentUser?.username || req.user?.username,
                            avatar: currentUser?.avatar || req.user?.avatar
                        }
                    }))
                );
                
                // Notify existing participants
                const existingUserIds = Array.from(existingParticipantIds);
                const existingUsers = await User.findAll({
                    where: { id: existingUserIds },
                    attributes: ['id']
                });
                
                // ✅ FIX: emit group:participants-added to existing members
                await Promise.allSettled(
                    existingUserIds.map(uid => emitToUser(req.io, uid, 'group:participants-added', {
                        chatId: chat.id,
                        addedParticipants: newParticipants.map(p => ({
                            id: p.id, username: p.username, avatar: p.avatar,
                            firstName: p.firstName, lastName: p.lastName
                        })),
                        addedBy: { id: userId, username: currentUser?.username || req.user?.username },
                        timestamp: new Date().toISOString()
                    }))
                );
            }
            
            res.status(200).json({
                status: 'success',
                message: 'Participants added successfully',
                data: {
                    addedCount: newParticipants.length,
                    addedParticipants: newParticipants.map(p => ({
                        id: p.id,
                        username: p.username,
                        avatar: p.avatar,
                        firstName: p.firstName,
                        lastName: p.lastName
                    }))
                }
            });
        } catch (error) {
            console.error('[Chats] Error adding participants:', error.message);
            res.status(500).json({
                status: 'error',
                message: 'Failed to add participants'
            });
        }
    })
);

// ============================================================================
// REMOVE PARTICIPANT FROM GROUP CHAT
// ============================================================================
router.delete(
    '/:chatId/participants/:userId',
    apiRateLimiter,
    asyncHandler(async (req, res) => {
        try {
            const currentUserId = getUserId(req);
            
            if (!currentUserId) {
                return res.status(401).json({
                    status: 'error',
                    message: 'Authentication required'
                });
            }
            
            if (!checkModels(res)) return;
            
            const { chatId, userId: targetUserId } = req.params;
            
            if (!chatId || !targetUserId) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Chat ID and User ID are required'
                });
            }
            
            const chat = await Chat.findByPk(chatId);
            
            if (!chat) {
                return res.status(404).json({
                    status: 'error',
                    message: 'Chat not found'
                });
            }
            
            // Only group chats support participant removal
            if (chat.type !== 'group') {
                return res.status(400).json({
                    status: 'error',
                    message: 'Only group chats support participant removal'
                });
            }
            
            const isSelfRemoval = parseInt(targetUserId) === parseInt(currentUserId);
            const isCreator = chat.createdBy === currentUserId;
            
            if (!isCreator && !isSelfRemoval) {
                return res.status(403).json({
                    status: 'error',
                    message: 'Only group creator can remove other participants'
                });
            }
            
            // Cannot remove creator
            if (parseInt(targetUserId) === chat.createdBy && !isSelfRemoval) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Cannot remove group creator'
                });
            }
            
            // Check if user is in chat
            const participant = await ChatParticipant.findOne({
                where: {
                    chatId: chat.id,
                    userId: targetUserId
                }
            });
            
            if (!participant) {
                return res.status(400).json({
                    status: 'error',
                    message: 'User is not a member of this chat'
                });
            }
            
            await participant.destroy();
            
            const removedUser = await User.findByPk(targetUserId, {
                attributes: ['id', 'username', 'avatar']
            });
            const currentUser = await User.findByPk(currentUserId, {
                attributes: ['id', 'username', 'avatar']
            });
            
            // Broadcast to remaining participants
            if (req.io && removedUser && currentUser) {
                // Notify removed user
                // FIX: this guard used to gate on removedUser.socketIds, which was never
                // populated (User model has no such field — see the attributes-array fix
                // above) so the notification silently never fired. emitToUser() resolves
                // delivery itself via wsService rooms; it doesn't need socketIds at all.
                {
                // ✅ FIX 12e: emitToUser replaces stale socketIds loop
                await emitToUser(req.io, removedUser.id || removedUser.userId, 'group:removed', {
                            chatId: chat.id,
                            chatName: chat.name,
                            removedBy: isSelfRemoval ? 'self' : {
                                id: currentUserId,
                                username: currentUser.username
                            },
                            timestamp: new Date().toISOString()
                        });
                }
                
                // Notify remaining participants
                const remainingParticipants = await ChatParticipant.findAll({
                    where: { chatId: chat.id },
                    attributes: ['userId']
                });
                
                const remainingUserIds = remainingParticipants.map(p => p.userId);
                const remainingUsers = await User.findAll({
                    where: { id: remainingUserIds },
                    attributes: ['id']
                });
                
                // ✅ FIX: emit group:participant-removed via Promise.allSettled
                await Promise.allSettled(
                    remainingUsers.map(u => emitToUser(req.io, u.id || u.userId, 'group:participant-removed', {
                        chatId: chat.id,
                        removedUserId: parseInt(targetUserId),
                        removedUsername: removedUser.username,
                        removedBy: { id: currentUserId, username: currentUser.username },
                        timestamp: new Date().toISOString()
                    }))
                );
            }
            
            res.status(200).json({
                status: 'success',
                message: isSelfRemoval ? 'Left group chat successfully' : 'Participant removed successfully'
            });
        } catch (error) {
            console.error('[Chats] Error removing participant:', error.message);
            res.status(500).json({
                status: 'error',
                message: 'Failed to remove participant'
            });
        }
    })
);

// ============================================================================
// LEAVE GROUP CHAT (Alias for DELETE /:chatId/participants/:userId with self)
// ============================================================================
router.post(
    '/:chatId/leave',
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
            
            if (!checkModels(res)) return;
            
            const { chatId } = req.params;
            
            if (!chatId) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Chat ID is required'
                });
            }
            
            const chat = await Chat.findByPk(chatId);
            
            if (!chat) {
                return res.status(404).json({
                    status: 'error',
                    message: 'Chat not found'
                });
            }
            
            // Only group chats support leaving
            if (chat.type !== 'group') {
                return res.status(400).json({
                    status: 'error',
                    message: 'Only group chats can be left'
                });
            }
            
            // Creator cannot leave
            if (chat.createdBy === userId) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Group creator cannot leave. Delete the group instead.'
                });
            }
            
            // Check if user is in chat
            const participant = await ChatParticipant.findOne({
                where: {
                    chatId: chat.id,
                    userId: userId
                }
            });
            
            if (!participant) {
                return res.status(400).json({
                    status: 'error',
                    message: 'You are not a member of this group'
                });
            }
            
            await participant.destroy();
            
            const currentUser = await User.findByPk(userId, {
                attributes: ['id', 'username', 'avatar']
            });
            
            // Broadcast to remaining participants
            if (req.io && currentUser) {
                const remainingParticipants = await ChatParticipant.findAll({
                    where: { chatId: chat.id },
                    attributes: ['userId']
                });
                
                const remainingUserIds = remainingParticipants.map(p => p.userId);
                const remainingUsers = await User.findAll({
                    where: { id: remainingUserIds },
                    attributes: ['id']
                });
                
                // ✅ FIX: emit group:left via Promise.allSettled
                await Promise.allSettled(
                    remainingUsers.map(u => emitToUser(req.io, u.id || u.userId, 'group:left', {
                        chatId: chat.id,
                        userId: userId,
                        username: currentUser.username,
                        timestamp: new Date().toISOString()
                    }))
                );
            }
            
            res.status(200).json({
                status: 'success',
                message: 'Left group chat successfully'
            });
        } catch (error) {
            console.error('[Chats] Error leaving group chat:', error.message);
            res.status(500).json({
                status: 'error',
                message: 'Failed to leave group chat'
            });
        }
    })
);

// ============================================================================
// DELETE CHAT
// -----------------------------------------------------------------------------
// FIX (DELETE-CHAT-WAS-GLOBAL): this used to flip chats.isActive = false —
// a column on the SHARED conversation row — so one participant deleting a
// direct chat silently deleted it for the other participant too, and even
// broadcast 'chat:deleted' to them. Delegated to chatService.deleteChat now,
// which (for direct chats) only ever touches this user's own
// chat_participants row (hiddenAt) — see that method and migration
// 2026999990019 for the full explanation. Group-delete-by-creator is still a
// real, shared deletion (unchanged behavior) since that's a distinct,
// intentional "tear down the group for everyone" action, not "remove this
// conversation from my list".
// ============================================================================
router.delete(
    '/:chatId',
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

            if (!checkModels(res)) return;

            const { chatId } = req.params;

            if (!chatId) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Chat ID is required'
                });
            }

            const chat = await Chat.findByPk(chatId);
            if (!chat) {
                return res.status(404).json({
                    status: 'error',
                    message: 'Chat not found'
                });
            }

            const wasGroup = chat.type === 'group';
            const chatService = require('../services/chatService');
            await chatService.deleteChat(parseInt(chatId, 10), userId);

            // Only broadcast when the whole group was actually torn down —
            // never for a direct-chat "delete chat", which must stay
            // invisible to the other participant.
            if (wasGroup && req.io) {
                await broadcastToChat(req, chat.id, 'chat:deleted', {
                    chatId: chat.id,
                    deletedBy: userId,
                    timestamp: new Date().toISOString()
                });
            }

            res.status(200).json({
                status: 'success',
                message: 'Chat deleted successfully'
            });
        } catch (error) {
            console.error('[Chats] Error deleting chat:', error.message);
            const status = error.name === 'NotFoundError' ? 404
                : error.name === 'AuthorizationError' ? 403
                : 500;
            res.status(status).json({
                status: 'error',
                message: status === 500 ? 'Failed to delete chat' : error.message
            });
        }
    })
);

// ============================================================================
// CLEAR CHAT — wipe MY OWN message history in this conversation only.
// The conversation stays in my chat list; the other participant's copy of
// every message is untouched. See chatService.clearChatForUser and
// migration 2026999990019 (chat_participants.clearedAt).
// FIX (CLEAR-CHAT-DID-NOT-EXIST): the frontend (js/api.core.js
// clearChatHistory()) already calls DELETE /:chatId/history — that route
// simply never existed server-side and 404'd silently. This adds it.
// ============================================================================
router.delete(
    '/:chatId/history',
    apiRateLimiter,
    asyncHandler(async (req, res) => {
        try {
            const userId = getUserId(req);
            if (!userId) {
                return res.status(401).json({ status: 'error', message: 'Authentication required' });
            }
            if (!checkModels(res)) return;

            const { chatId } = req.params;
            if (!chatId) {
                return res.status(400).json({ status: 'error', message: 'Chat ID is required' });
            }

            const chatService = require('../services/chatService');
            await chatService.clearChatForUser(parseInt(chatId, 10), userId);

            res.status(200).json({ status: 'success', message: 'Chat history cleared' });
        } catch (error) {
            console.error('[Chats] Error clearing chat history:', error.message);
            const status = error.name === 'NotFoundError' ? 404
                : error.name === 'AuthorizationError' ? 403
                : 500;
            res.status(status).json({
                status: 'error',
                message: status === 500 ? 'Failed to clear chat history' : error.message
            });
        }
    })
);
// Same-behavior POST alias — this app consistently offers a POST alias
// alongside DELETE/PATCH for endpoints the frontend's REST wrapper (only
// .get/.post/.put/.delete — see the archive-route comments above) might call
// under a different verb.
router.post('/:chatId/clear', apiRateLimiter, asyncHandler(async (req, res) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ status: 'error', message: 'Authentication required' });
        if (!checkModels(res)) return;
        const { chatId } = req.params;
        if (!chatId) return res.status(400).json({ status: 'error', message: 'Chat ID is required' });
        const chatService = require('../services/chatService');
        await chatService.clearChatForUser(parseInt(chatId, 10), userId);
        res.status(200).json({ status: 'success', message: 'Chat history cleared' });
    } catch (error) {
        console.error('[Chats] Error clearing chat history (POST):', error.message);
        const status = error.name === 'NotFoundError' ? 404 : error.name === 'AuthorizationError' ? 403 : 500;
        res.status(status).json({ status: 'error', message: status === 500 ? 'Failed to clear chat history' : error.message });
    }
}));

// ============================================================================
// ARCHIVE CHAT
// FIX: Added PATCH alias alongside POST so frontend PATCH /chats/:id/archive works
// ============================================================================
router.post(
    '/:chatId/archive',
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
            
            if (!checkModels(res)) return;
            
            const { chatId } = req.params;
            
            if (!chatId) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Chat ID is required'
                });
            }
            
            // Check if user is participant
            const isParticipant = await ChatParticipant.findOne({
                where: {
                    chatId: chatId,
                    userId: userId
                }
            });
            
            if (!isParticipant) {
                return res.status(403).json({
                    status: 'error',
                    message: 'You are not a participant of this chat'
                });
            }
            
            const chat = await Chat.findByPk(chatId);
            
            if (!chat) {
                return res.status(404).json({
                    status: 'error',
                    message: 'Chat not found'
                });
            }
            
            await chat.update({
                isArchived: true,
                archivedBy: userId,
                archivedAt: new Date(),
                updatedAt: new Date()
            });
            
            res.status(200).json({
                status: 'success',
                message: 'Chat archived successfully'
            });
        } catch (error) {
            console.error('[Chats] Error archiving chat:', error.message);
            res.status(500).json({
                status: 'error',
                message: 'Failed to archive chat'
            });
        }
    })
);

// FIX: PATCH alias — frontend api_core.js may use PATCH /chats/:id/archive
// PUT alias — window.api.request (the frontend's REST wrapper) has no
// .patch() method, only .get/.post/.put/.delete. Same convention already
// used in routes/messages.js's edit endpoint for this exact reason.
router.put('/:chatId/archive', apiRateLimiter, asyncHandler(async (req, res) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ status: 'error', message: 'Authentication required' });
        if (!checkModels(res)) return;
        const { chatId } = req.params;
        if (!chatId) return res.status(400).json({ status: 'error', message: 'Chat ID is required' });
        const isParticipant = await ChatParticipant.findOne({ where: { chatId, userId } });
        if (!isParticipant) return res.status(403).json({ status: 'error', message: 'You are not a participant of this chat' });
        const chat = await Chat.findByPk(chatId);
        if (!chat) return res.status(404).json({ status: 'error', message: 'Chat not found' });
        await chat.update({ isArchived: true, archivedBy: userId, archivedAt: new Date(), updatedAt: new Date() });
        res.status(200).json({ status: 'success', message: 'Chat archived successfully' });
    } catch (error) {
        console.error('[Chats] Error archiving chat (PUT):', error.message);
        res.status(500).json({ status: 'error', message: 'Failed to archive chat' });
    }
}));

router.patch('/:chatId/archive', apiRateLimiter, asyncHandler(async (req, res) => {
    req.method = 'POST';
    // Re-use same handler by delegating to the archive logic inline
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ status: 'error', message: 'Authentication required' });
        if (!checkModels(res)) return;
        const { chatId } = req.params;
        if (!chatId) return res.status(400).json({ status: 'error', message: 'Chat ID is required' });
        const isParticipant = await ChatParticipant.findOne({ where: { chatId, userId } });
        if (!isParticipant) return res.status(403).json({ status: 'error', message: 'You are not a participant of this chat' });
        const chat = await Chat.findByPk(chatId);
        if (!chat) return res.status(404).json({ status: 'error', message: 'Chat not found' });
        await chat.update({ isArchived: true, archivedBy: userId, archivedAt: new Date(), updatedAt: new Date() });
        res.status(200).json({ status: 'success', message: 'Chat archived successfully' });
    } catch (error) {
        console.error('[Chats] Error archiving chat (PATCH):', error.message);
        res.status(500).json({ status: 'error', message: 'Failed to archive chat' });
    }
}));

// ============================================================================
// UNARCHIVE CHAT
// ============================================================================
router.post(
    '/:chatId/unarchive',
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
            
            if (!checkModels(res)) return;
            
            const { chatId } = req.params;
            
            if (!chatId) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Chat ID is required'
                });
            }
            
            // Check if user is participant
            const isParticipant = await ChatParticipant.findOne({
                where: {
                    chatId: chatId,
                    userId: userId
                }
            });
            
            if (!isParticipant) {
                return res.status(403).json({
                    status: 'error',
                    message: 'You are not a participant of this chat'
                });
            }
            
            const chat = await Chat.findByPk(chatId);
            
            if (!chat) {
                return res.status(404).json({
                    status: 'error',
                    message: 'Chat not found'
                });
            }
            
            await chat.update({
                isArchived: false,
                archivedBy: null,
                archivedAt: null,
                updatedAt: new Date()
            });
            
            res.status(200).json({
                status: 'success',
                message: 'Chat unarchived successfully'
            });
        } catch (error) {
            console.error('[Chats] Error unarchiving chat:', error.message);
            res.status(500).json({
                status: 'error',
                message: 'Failed to unarchive chat'
            });
        }
    })
);

// ============================================================================
// MARK CHAT AS READ
// ============================================================================
router.post(
    '/:chatId/read',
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
            
            if (!checkModels(res)) return;
            
            const { chatId } = req.params;
            
            if (!chatId) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Chat ID is required'
                });
            }
            
            // Check if user is participant
            const isParticipant = await ChatParticipant.findOne({
                where: {
                    chatId: chatId,
                    userId: userId
                }
            });
            
            if (!isParticipant) {
                return res.status(403).json({
                    status: 'error',
                    message: 'You are not a participant of this chat'
                });
            }
            
            // Mark all unread messages as read
            await Message.update(
                { 
                    isRead: true, 
                    readAt: new Date(),
                    updatedAt: new Date()
                },
                {
                    where: {
                        chatId: chatId,
                        isRead: false,
                        senderId: { [Op.ne]: userId }
                    }
                }
            );
            
            // Update chat's updatedAt
            await Chat.update(
                { updatedAt: new Date() },
                { where: { id: chatId } }
            );

            // FIX: Emit read receipt to all chat participants so sender's tick turns blue
            try {
                const ws = require('../services/webSocketService');
                const io = ws.getIO ? ws.getIO() : global.__socketIO;
                if (io) {
                    io.to(`chat:${chatId}`).emit('message:read', {
                        chatId,
                        readerId: userId,
                        readAt: new Date().toISOString(),
                    });
                }
            } catch(_) {}
            
            res.status(200).json({
                status: 'success',
                message: 'Chat marked as read'
            });
        } catch (error) {
            console.error('[Chats] Error marking chat as read:', error.message);
            res.status(500).json({
                status: 'error',
                message: 'Failed to mark chat as read'
            });
        }
    })
);

// ============================================================================
// GET ARCHIVED CHATS
// ============================================================================
router.get(
    '/archived/list',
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
            
            if (!checkModels(res)) return;
            
            const { page = 1, limit = 20 } = req.query;
            const offset = (parseInt(page) - 1) * parseInt(limit);
            
            const { count, rows: chats } = await Chat.findAndCountAll({
                where: {
                    isArchived: true
                },
                include: [
                    {
                        model: ChatParticipant,
                        as: 'chatParticipants',
                        where: { userId: userId },
                        required: true,
                        attributes: ['userId']
                    },
                    buildVisibleLastMessageInclude(userId),
                    {
                        model: User,
                        as: 'chatCreator',
                        attributes: ['id', 'username', 'avatar', 'firstName', 'lastName']
                    }
                ],
                order: [['archivedAt', 'DESC']],
                offset,
                limit: parseInt(limit),
                distinct: true
            });
            
            const formattedChats = await Promise.all((chats || []).map(async (chat) => {
                const chatObj = chat.toJSON ? chat.toJSON() : chat;
                
                // FIXED: Use correct alias for archived chats too
                const participants = await ChatParticipant.findAll({
                    where: { chatId: chat.id },
                    include: [{
                        model: User,
                        as: 'chatParticipantUser',
                        attributes: ['id', 'username', 'avatar', 'firstName', 'lastName']
                    }]
                });
                chatObj.participants = participants.map(p => p.chatParticipantUser).filter(p => p !== null);
                chatObj.unreadCount = 0;
                
                if (chatObj.type === 'direct') {
                    const otherParticipant = chatObj.participants?.find(p => p && p.id !== userId);
                    if (otherParticipant) {
                        const displayName = [otherParticipant.firstName, otherParticipant.lastName].filter(Boolean).join(' ').trim() || otherParticipant.username;
                        chatObj.otherParticipant = {
                            id: otherParticipant.id,
                            username: otherParticipant.username,
                            avatar: otherParticipant.avatar,
                            displayName: displayName
                        };
                        chatObj.chatName = displayName;
                    }
                } else if (chatObj.type === 'group') {
                    chatObj.chatName = chatObj.name;
                }
                
                return chatObj;
            }));
            
            res.status(200).json({
                status: 'success',
                data: {
                    chats: formattedChats,
                    pagination: {
                        total: count,
                        page: parseInt(page),
                        limit: parseInt(limit),
                        pages: Math.ceil(count / parseInt(limit))
                    }
                }
            });
        } catch (error) {
            console.error('[Chats] Error fetching archived chats:', error.message);
            res.status(500).json({
                status: 'error',
                message: 'Failed to fetch archived chats'
            });
        }
    })
);

module.exports = router;