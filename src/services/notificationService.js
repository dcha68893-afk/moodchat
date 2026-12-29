const { Notification, User } = require('../models');
const redisClient = require('../utils/redisClient');
const logger = require('../utils/logger');

class NotificationService {
  async createNotification(userId, notificationData) {
    try {
      const notification = await Notification.create({
        userId,
        ...notificationData,
      });

      // Clear unread count cache
      await redisClient.del(`user:${userId}:notifications:unread`);

      // Send real-time notification via WebSocket
      const webSocketService = require('./webSocketService');
      webSocketService.sendNotification(userId, notification);

      // FIX (NO-OS-NOTIFICATION-FOR-NON-MESSAGE-EVENTS): this was the only
      // place every feature's notification (friend requests, status likes /
      // comments, group invites, mentions, ...) passes through, yet it only
      // wrote a DB row + a socket event - and sendPushNotification() below was
      // a log-only mock. So anyone not looking at the app got nothing.
      // 'new_message' is skipped on purpose: messageDeliveryService already
      // sends its own push with chatId/messageId routing data (and respects
      // per-chat mute), so pushing here too would show every message twice.
      if (String(notification.type) !== 'new_message') {
        require('./pushService').pushForNotification(userId, notification)
          .catch(e => logger.warn('OS push for notification failed: ' + e.message));
      }

      // Chama notices (reminders, payments, votes, meetings, group-buy steps) are also emailed.
      const info = notification.data || {};
      if (info.circleId && /^(money_circle_|ecosystem_)/.test(String(info.kind || ''))) {
        // At most one email per chama, subject and day: overdue reminders repeat three times a day.
        const day = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
        const subjectKey = /_due$/.test(info.kind) ? 'due' : `${notification.title}|${notification.body}`;
        const hash = require('crypto').createHash('sha1').update(subjectKey).digest('hex').slice(0, 20);
        require('./emailService').chamaNotice(userId, {
          title: notification.title, body: notification.body,
          dedupeKey: `chama:${userId}:${info.circleId}:${day}:${hash}`,
        });
      }

      return notification;
    } catch (error) {
      logger.error('Create notification error:', error);
      throw error;
    }
  }

  async createFromTemplate(userId, template, data = {}) {
    try {
      // Get user's notification preferences
      const user = await User.findByPk(userId, {
        attributes: ['settings'],
      });

      if (!user) {
        throw new Error('User not found');
      }

      // Check if user wants this type of notification
      const notificationSettings = user.settings?.notifications || {};
      const notificationType = this.getNotificationTypeFromTemplate(template);

      if (notificationSettings[notificationType] === false) {
        return null;
      }

      const templateData = this.getNotificationTemplate(template, data);

      if (!templateData) {
        throw new Error(`Unknown notification template: ${template}`);
      }

      return await this.createNotification(userId, templateData);
    } catch (error) {
      logger.error('Create notification from template error:', error);
      throw error;
    }
  }

  async getUserNotifications(userId, options = {}) {
    try {
      const cacheKey = `user:${userId}:notifications:${JSON.stringify(options)}`;
      const cached = await redisClient.get(cacheKey);

      if (cached) {
        return JSON.parse(cached);
      }

      const notifications = await Notification.getUserNotifications(userId, options);

      // Format response
      const formattedNotifications = notifications.map(notification => ({
        id: notification.id,
        type: notification.type,
        title: notification.title,
        body: notification.body,
        data: notification.data,
        isRead: notification.isRead,
        readAt: notification.readAt,
        isDelivered: notification.isDelivered,
        deliveredAt: notification.deliveredAt,
        priority: notification.priority,
        channel: notification.channel,
        actionUrl: notification.actionUrl,
        createdAt: notification.createdAt,
        expiresAt: notification.expiresAt,
        actionData: notification.getActionData(),
      }));

      // Cache for 30 seconds
      await redisClient.setex(cacheKey, 30, JSON.stringify(formattedNotifications));

      return formattedNotifications;
    } catch (error) {
      logger.error('Get user notifications error:', error);
      throw error;
    }
  }

  async getUnreadCount(userId) {
    try {
      const cacheKey = `user:${userId}:notifications:unread`;
      const cached = await redisClient.get(cacheKey);

      if (cached) {
        return parseInt(cached);
      }

      const count = await Notification.getUnreadCount(userId);

      // Cache for 30 seconds
      await redisClient.setex(cacheKey, 30, count.toString());

      return count;
    } catch (error) {
      logger.error('Get unread count error:', error);
      throw error;
    }
  }

  async markAsRead(notificationId, userId) {
    try {
      const notification = await Notification.findByPk(notificationId);
      if (!notification) {
        throw new Error('Notification not found');
      }

      // Check authorization
      if (notification.userId !== userId) {
        throw new Error('Not authorized to mark this notification as read');
      }

      // Mark as read
      await notification.markAsRead();

      // Clear cache
      await redisClient.del(`user:${userId}:notifications:*`);
      await redisClient.del(`user:${userId}:notifications:unread`);

      return notification;
    } catch (error) {
      logger.error('Mark as read error:', error);
      throw error;
    }
  }

  async markAllAsRead(userId) {
    try {
      await Notification.markAllAsRead(userId);

      // Clear cache
      await redisClient.del(`user:${userId}:notifications:*`);
      await redisClient.del(`user:${userId}:notifications:unread`);

      return true;
    } catch (error) {
      logger.error('Mark all as read error:', error);
      throw error;
    }
  }

  async markAsDelivered(notificationId, userId) {
    try {
      const notification = await Notification.findByPk(notificationId);
      if (!notification) {
        throw new Error('Notification not found');
      }

      // Check authorization
      if (notification.userId !== userId) {
        throw new Error('Not authorized to mark this notification as delivered');
      }

      // Mark as delivered
      await notification.markAsDelivered();

      // Clear cache
      await redisClient.del(`user:${userId}:notifications:*`);

      return notification;
    } catch (error) {
      logger.error('Mark as delivered error:', error);
      throw error;
    }
  }

  async deleteNotification(notificationId, userId) {
    try {
      const notification = await Notification.findByPk(notificationId);
      if (!notification) {
        throw new Error('Notification not found');
      }

      // Check authorization
      if (notification.userId !== userId) {
        throw new Error('Not authorized to delete this notification');
      }

      // Delete notification
      await notification.destroy();

      // Clear cache
      await redisClient.del(`user:${userId}:notifications:*`);
      await redisClient.del(`user:${userId}:notifications:unread`);

      return true;
    } catch (error) {
      logger.error('Delete notification error:', error);
      throw error;
    }
  }

  async deleteAllNotifications(userId, options = {}) {
    try {
      const where = { userId };

      if (options.readOnly) {
        where.isRead = true;
      }

      await Notification.destroy({ where });

      // Clear cache
      await redisClient.del(`user:${userId}:notifications:*`);
      await redisClient.del(`user:${userId}:notifications:unread`);

      return true;
    } catch (error) {
      logger.error('Delete all notifications error:', error);
      throw error;
    }
  }

  async updateNotificationPreferences(userId, preferences) {
    try {
      const user = await User.findByPk(userId);
      if (!user) {
        throw new Error('User not found');
      }

      // Update notification settings
      user.settings = {
        ...user.settings,
        notifications: {
          ...user.settings?.notifications,
          ...preferences,
        },
      };

      await user.save();

      return user.settings.notifications;
    } catch (error) {
      logger.error('Update notification preferences error:', error);
      throw error;
    }
  }

  async sendPushNotification(userId, notificationData) {
    try {
      const r = await require('./pushService').sendToUsers(
        [Number(userId)],
        { title: notificationData.title || 'Necpra', body: notificationData.body || '' },
        { type: String(notificationData.type || 'notification'), channelId: 'general' },
        { category: 'other' }
      );
      return { success: !!r.successCount, ...r };
    } catch (error) {
      logger.error('Send push notification error:', error);
      throw error;
    }
  }

  async sendEmailNotification(userId, notificationData) {
    try {
      const subject = notificationData.subject || notificationData.title || 'NECPRA notification';
      const text = String(notificationData.body || notificationData.message || '')
        .replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
      const r = await require('./emailService').sendToUser(userId, subject, subject, `<p>${text}</p>`, { category: 'general' });
      return { success: !!r.queued, ...r };
    } catch (error) {
      logger.error('Send email notification error:', error);
      throw error;
    }
  }

  async cleanupExpiredNotifications() {
    try {
      const count = await Notification.cleanupExpired();
      logger.info(`Cleaned up ${count} expired notifications`);
      return count;
    } catch (error) {
      logger.error('Cleanup expired notifications error:', error);
      throw error;
    }
  }

  getNotificationTypeFromTemplate(template) {
    const typeMap = {
      friend_request: 'friendRequests',
      friend_request_accepted: 'friendRequests',
      new_message: 'messages',
      message_reaction: 'mentions',
      message_reply: 'mentions',
      group_invite: 'mentions',
      group_mention: 'mentions',
      call_incoming: 'calls',
      call_missed: 'calls',
      mood_shared: 'mentions',
      status_mention: 'mentions',
      status_like: 'reactions',
      status_comment: 'mentions',
      status_question_answer: 'mentions',
      follow_received: 'mentions',
      on_this_day: 'mentions',
    };

    return typeMap[template] || 'other';
  }

  getNotificationTemplate(template, data) {
    const templates = {
      friend_request: {
        type: 'friend_request',
        title: 'New Friend Request',
        body: `${data.requesterName} sent you a friend request`,
        data: data,
        priority: 'medium',
        actionUrl: `/friends/requests`,
      },
      friend_request_accepted: {
        type: 'friend_request_accepted',
        title: 'Friend Request Accepted',
        body: `${data.acceptorName} accepted your friend request`,
        data: data,
        priority: 'medium',
        actionUrl: `/friends`,
      },
      new_message: {
        type: 'new_message',
        title: 'New Message',
        body: (() => {
          const pref = data.notifPreviewPref || 'full';
          if (pref === 'none') return 'New Message';
          if (pref === 'sender_only') return data.senderName || 'New Message';
          const preview = String(data.messagePreview || '').slice(0, 40);
          return data.senderName + ': ' + preview + ((data.messagePreview||'').length > 40 ? '…' : '');
        })(),
        data: data,
        priority: 'high',
        actionUrl: `/chats/${data.chatId}`,
      },
      message_reaction: {
        type: 'message_reaction',
        title: 'Message Reaction',
        body: `${data.reactorName} reacted ${data.reaction} to your message`,
        data: data,
        priority: 'low',
        actionUrl: `/chats/${data.chatId}?message=${data.messageId}`,
      },
      message_reply: {
        type: 'message_reply',
        title: 'Message Reply',
        body: `${data.replierName} replied to your message`,
        data: data,
        priority: 'medium',
        actionUrl: `/chats/${data.chatId}?message=${data.messageId}`,
      },
      group_invite: {
        type: 'group_invite',
        title: 'Group Invitation',
        body: `${data.inviterName} invited you to join "${data.groupName}"`,
        data: data,
        priority: 'medium',
        actionUrl: `/groups/${data.groupId}`,
      },
      group_mention: {
        type: 'group_mention',
        title: 'You were mentioned',
        body: `${data.mentionerName} mentioned you in "${data.groupName}"`,
        data: data,
        priority: 'high',
        actionUrl: `/chats/${data.chatId}?message=${data.messageId}`,
      },
      mood_shared: {
        type: 'mood_shared',
        title: 'Mood Shared',
        body: `${data.sharedByName} shared their ${data.moodType} mood with you`,
        data: data,
        priority: 'low',
        actionUrl: `/moods/shared/${data.moodId}`,
      },
      // P2 FIX: Status mention notification
      status_mention: {
        type: 'status_mention',
        title: 'You were mentioned',
        body: `${data.mentionerName} mentioned you in their status`,
        data: data,
        priority: 'high',
        actionUrl: `/status?view=${data.statusId}`,
      },
      // P2 FIX: Status like notification
      status_like: {
        type: 'status_like',
        title: 'Status Liked',
        body: `${data.likerName} liked your status`,
        data: data,
        priority: 'low',
        actionUrl: `/status?view=${data.statusId}`,
      },
      // P2 FIX: Status comment notification
      status_comment: {
        type: 'status_comment',
        title: 'New Comment',
        body: `${data.commenterName} commented on your status`,
        data: data,
        priority: 'medium',
        actionUrl: `/status?view=${data.statusId}`,
      },
      // P2 FIX: Status question answer notification
      status_question_answer: {
        type: 'status_question_answer',
        title: 'New Answer',
        body: `${data.answererName} answered your question sticker`,
        data: data,
        priority: 'medium',
        actionUrl: `/status?view=${data.statusId}`,
      },
      // P3 FIX: On This Day memory notification
      follow_received: {
        type: 'follow_received',
        title: 'New follower',
        body: `${data.followerName || 'Someone'} followed you`,
        data: { ...data, actions: Array.isArray(data.actions) ? data.actions : ['follow_back','dismiss'] },
        priority: 'medium',
        actionUrl: `/profile/${data.followerId}`,
      },
      on_this_day: {
        type: 'on_this_day',
        title: 'Memory from ${data.yearsAgo} year${data.yearsAgo > 1 ? "s" : ""} ago',
        body: `You posted a status on this day in ${data.year}`,
        data: data,
        priority: 'low',
        actionUrl: `/status?view=${data.statusId}`,
      },
    };

    return templates[template];
  }
}

module.exports = new NotificationService();
