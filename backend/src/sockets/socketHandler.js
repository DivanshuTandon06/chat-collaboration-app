import { socketAuthMiddleware } from '../middleware/socketAuthMiddleware.js';
import { conversationRepository } from '../repositories/conversationRepository.js';
import { messageRepository } from '../repositories/messageRepository.js';
import { userRepository } from '../repositories/userRepository.js';

// In-memory real-time tracking (presence stays in memory — not persisted)
const onlineUserSockets = new Map(); // userId -> Set of socketIds
const lastSeenMap = new Map(); // userId -> Date

export const registerSocketHandlers = (io) => {
  io.use(socketAuthMiddleware);

  io.on('connection', async (socket) => {
    const user = socket.user;
    const userId = user.id;

    socket.join(`user:${userId}`);

    if (!onlineUserSockets.has(userId)) {
      onlineUserSockets.set(userId, new Set());
    }
    const userSockets = onlineUserSockets.get(userId);
    const wasOffline = userSockets.size === 0;
    userSockets.add(socket.id);

    if (wasOffline) {
      io.emit('presence:update', {
        userId,
        isOnline: true,
      });
    }

    const onlineUserIds = Array.from(onlineUserSockets.entries())
      .filter(([_, sockets]) => sockets && sockets.size > 0)
      .map(([uid]) => uid);

    socket.emit('presence:initial', { onlineUserIds });

    try {
      const userConversations =
        await conversationRepository.findByUserId(userId);
      for (const conv of userConversations) {
        socket.join(`conversation:${conv.id}`);
      }
    } catch (err) {
      console.error(`Error joining initial rooms for user ${userId}:`, err);
    }

    socket.on('conversation:join', async ({ conversationId }, callback) => {
      try {
        const isMember = await conversationRepository.isMember(
          conversationId,
          userId,
        );
        if (isMember) {
          socket.join(`conversation:${conversationId}`);
          if (typeof callback === 'function') callback({ success: true });
        } else {
          if (typeof callback === 'function')
            callback({ success: false, error: 'Not a member' });
        }
      } catch (err) {
        if (typeof callback === 'function')
          callback({ success: false, error: err.message });
      }
    });

    socket.on('conversation:leave', ({ conversationId }) => {
      socket.leave(`conversation:${conversationId}`);
    });

    socket.on('typing:start', async ({ conversationId }) => {
      if (!conversationId) return;
      const isMember = await conversationRepository.isMember(
        conversationId,
        userId,
      );
      if (isMember) {
        socket.to(`conversation:${conversationId}`).emit('typing:start', {
          conversationId,
          user: {
            id: user.id,
            username: user.username,
            fullName: user.fullName,
          },
        });
      }
    });

    socket.on('typing:stop', async ({ conversationId }) => {
      if (!conversationId) return;
      socket.to(`conversation:${conversationId}`).emit('typing:stop', {
        conversationId,
        userId: user.id,
      });
    });

    socket.on('message:send', async ({ conversationId, text }, callback) => {
      try {
        if (!conversationId || !text || !text.trim()) {
          if (typeof callback === 'function')
            callback({ error: 'Conversation and text are required' });
          return;
        }

        const isMember = await conversationRepository.isMember(
          conversationId,
          userId,
        );
        if (!isMember) {
          if (typeof callback === 'function')
            callback({ error: 'You are not a member of this conversation' });
          return;
        }

        const message = await messageRepository.create({
          conversationId,
          senderId: userId,
          text: text.trim(),
        });

        await conversationRepository.setLastMessage(conversationId, {
          id: message.id,
          text: message.text,
          senderId: userId,
          senderName: user.fullName || user.username,
          createdAt: message.createdAt,
        });

        await conversationRepository.incrementUnread(conversationId, userId);

        io.to(`conversation:${conversationId}`).emit('message:new', {
          message,
        });

        const conv = await conversationRepository.findById(conversationId);
        if (conv) {
          for (const p of conv.participants) {
            const enriched = await conversationRepository.enrichConversation(
              conv,
              p.userId,
            );
            io.to(`user:${p.userId}`).emit('conversation:updated', {
              conversation: enriched,
            });
          }
        }

        if (typeof callback === 'function')
          callback({ success: true, message });
      } catch (err) {
        console.error('Socket message:send error:', err);
        if (typeof callback === 'function')
          callback({ error: 'Failed to send message' });
      }
    });

    socket.on('message:edit', async ({ messageId, text }, callback) => {
      try {
        if (!messageId || !text || !text.trim()) {
          if (typeof callback === 'function')
            callback({ error: 'Invalid message edit payload' });
          return;
        }

        const existing = await messageRepository.findById(messageId);
        if (!existing) {
          if (typeof callback === 'function')
            callback({ error: 'Message not found' });
          return;
        }

        if (existing.senderId !== userId) {
          if (typeof callback === 'function')
            callback({ error: 'You can only edit your own messages' });
          return;
        }

        if (existing.isDeleted) {
          if (typeof callback === 'function')
            callback({ error: 'Cannot edit deleted message' });
          return;
        }

        const updated = await messageRepository.update(messageId, { text });
        io.to(`conversation:${existing.conversationId}`).emit(
          'message:updated',
          { message: updated },
        );

        if (typeof callback === 'function')
          callback({ success: true, message: updated });
      } catch (err) {
        if (typeof callback === 'function') callback({ error: err.message });
      }
    });

    socket.on('message:delete', async ({ messageId }, callback) => {
      try {
        if (!messageId) {
          if (typeof callback === 'function')
            callback({ error: 'Message ID is required' });
          return;
        }

        const existing = await messageRepository.findById(messageId);
        if (!existing) {
          if (typeof callback === 'function')
            callback({ error: 'Message not found' });
          return;
        }

        if (existing.senderId !== userId) {
          if (typeof callback === 'function')
            callback({ error: 'You can only delete your own messages' });
          return;
        }

        const deleted = await messageRepository.delete(messageId);
        io.to(`conversation:${existing.conversationId}`).emit(
          'message:deleted',
          { message: deleted },
        );

        if (typeof callback === 'function')
          callback({ success: true, message: deleted });
      } catch (err) {
        if (typeof callback === 'function') callback({ error: err.message });
      }
    });

    socket.on('conversation:mark_read', async ({ conversationId }) => {
      try {
        if (!conversationId) return;
        const isMember = await conversationRepository.isMember(
          conversationId,
          userId,
        );
        if (isMember) {
          await conversationRepository.resetUnread(conversationId, userId);
          const updatedMessageIds =
            await messageRepository.markConversationMessagesRead(
              conversationId,
              userId,
            );

          socket.emit('conversation:read', { conversationId, unreadCount: 0 });
          io.to(`conversation:${conversationId}`).emit('messages:read', {
            conversationId,
            readerId: userId,
            readAt: new Date(),
            updatedMessageIds,
          });
        }
      } catch (err) {
        console.error('Socket mark_read error:', err);
      }
    });

    socket.on('message:react', async ({ messageId, emoji }, callback) => {
      try {
        if (!messageId || !emoji) return;
        const existing = await messageRepository.findById(messageId);
        if (!existing) return;

        const isMember = await conversationRepository.isMember(
          existing.conversationId,
          userId,
        );
        if (!isMember) return;

        const updated = await messageRepository.toggleReaction(messageId, {
          userId,
          username: user.fullName || user.username,
          emoji,
        });

        io.to(`conversation:${existing.conversationId}`).emit(
          'message:reaction',
          {
            messageId,
            conversationId: existing.conversationId,
            reactions: updated.reactions,
          },
        );

        if (typeof callback === 'function')
          callback({ success: true, reactions: updated.reactions });
      } catch (err) {
        if (typeof callback === 'function') callback({ error: err.message });
      }
    });

    socket.on('user:status_update', async ({ statusMessage }, callback) => {
      try {
        const updated = await userRepository.update(userId, {
          statusMessage: statusMessage?.trim() || 'Available to collaborate',
        });
        io.emit('user:profile_updated', { user: updated });
        if (typeof callback === 'function')
          callback({ success: true, user: updated });
      } catch (err) {
        if (typeof callback === 'function') callback({ error: err.message });
      }
    });

    socket.on('disconnect', () => {
      const currentSockets = onlineUserSockets.get(userId);
      if (currentSockets) {
        currentSockets.delete(socket.id);
        if (currentSockets.size === 0) {
          onlineUserSockets.delete(userId);
          const lastSeen = new Date();
          lastSeenMap.set(userId, lastSeen);

          io.emit('presence:update', {
            userId,
            isOnline: false,
            lastSeen,
          });
        }
      }
    });
  });
};
