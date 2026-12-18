import { Server, Socket } from 'socket.io';
import { verifyToken, TokenPayload } from '../utils/jwt.js';
import { prisma } from '../config/db.js';
import { logger } from '../utils/logger.js';
import { authSessionCache, getAuthCacheTtlMs, contestMetaCache, getContestCacheTtlMs } from '../utils/cache.js';
import { TimerService } from '../services/timer.service.js';

interface AuthenticatedSocket extends Socket {
  user?: TokenPayload;
}

let activeIoServer: Server | null = null;

/**
 * Forcefully disconnect active Socket.IO connections for a user whose session was revoked
 * (e.g., on password reset or Logout from Other Device transfer).
 */
export async function disconnectUserSockets(
  userId: string,
  options?: { exceptSessionId?: string; reason?: string }
): Promise<number> {
  if (!activeIoServer || !userId) return 0;

  let disconnectedCount = 0;
  try {
    const sockets = await activeIoServer.in(`user:${userId}`).fetchSockets();
    for (const remoteSocket of sockets) {
      const socketSessionId = (remoteSocket as any).user?.sessionId || remoteSocket.data?.sessionId;
      if (options?.exceptSessionId && socketSessionId === options.exceptSessionId) {
        continue;
      }
      remoteSocket.emit('session:revoked', {
        reason: options?.reason || 'SESSION_REVOKED',
        message: 'Your session was signed out from another device or credential update.',
      });
      remoteSocket.disconnect(true);
      disconnectedCount++;
    }
  } catch (err) {
    logger.warn('Failed to disconnect user sockets cleanly', 'SocketIO', { userId, error: String(err) });
  }
  return disconnectedCount;
}

async function getActiveContestIds(): Promise<string[]> {
  const cacheKey = 'active_contest_ids';
  const ttl = getContestCacheTtlMs();
  if (ttl > 0) {
    const cached = contestMetaCache.get(cacheKey);
    if (cached) return cached;
  }

  const contests = await prisma.contest.findMany({
    where: { status: { in: ['UPCOMING', 'ACTIVE'] } },
    select: { id: true },
  });
  const ids = contests.map((c) => c.id);
  contestMetaCache.set(cacheKey, ids, ttl);
  return ids;
}

export function registerSocketHandlers(io: Server) {
  activeIoServer = io;
  // Authentication middleware for socket connections
  // Authentication middleware for socket connections
  io.use(async (socket: AuthenticatedSocket, next) => {
    const token =
      socket.handshake.auth?.token ||
      socket.handshake.headers?.cookie
        ?.split('; ')
        .find((row) => row.startsWith('cb_access_token='))
        ?.split('=')[1];

    if (!token) {
      // Allow unauthenticated socket for public countdown / leaderboard updates
      return next();
    }

    const payload = verifyToken(token);
    if (!payload) {
      return next(new Error('INVALID_TOKEN'));
    }

    if (payload.sessionId) {
      try {
        const ttl = getAuthCacheTtlMs();
        const cached = ttl > 0 ? authSessionCache.get(payload.sessionId) : undefined;
        if (cached) {
          if (!cached.isActive || cached.revokedAt || cached.expiresAt < Date.now() || !cached.userActive) {
            return next(new Error('SESSION_INVALID'));
          }
        } else {
          const session = await prisma.userSession.findUnique({
            where: { id: payload.sessionId },
            include: { user: { select: { id: true, email: true, role: true, isActive: true, profile: true } } },
          });
          if (!session || !session.isActive || session.revokedAt || session.expiresAt < new Date() || !session.user?.isActive) {
            return next(new Error('SESSION_INVALID'));
          }
          if (ttl > 0) {
            authSessionCache.set(
              session.id,
              {
                sessionId: session.id,
                userId: session.user.id,
                email: session.user.email,
                role: session.user.role,
                isActive: session.isActive,
                expiresAt: session.expiresAt.getTime(),
                revokedAt: null,
                userActive: session.user.isActive,
                fullName: session.user.profile?.fullName,
                participantId: session.user.profile?.participantId,
                college: session.user.profile?.college,
              },
              ttl
            );
          }
        }
      } catch {
        return next(new Error('SESSION_CHECK_FAILED'));
      }
    } else if (
      payload.role === 'PARTICIPANT' ||
      (payload.email !== (process.env.ADMIN_EMAIL || 'admin@codebreak.dev') &&
        payload.email !== 'single_session_admin@codebreak.dev')
    ) {
      return next(new Error('SESSION_INVALID'));
    }

    socket.user = payload;
    socket.data.sessionId = payload.sessionId;
    next();
  });

  io.on('connection', async (socket: AuthenticatedSocket) => {
    const userId = socket.user?.userId;
    const role = socket.user?.role;

    logger.info('Socket client connected', 'SocketIO', { socketId: socket.id, userId, role });

    // Join user room for targeted notifications
    if (userId) {
      socket.join(`user:${userId}`);
    }

    // Join admin monitoring room if user is admin
    if (role === 'ADMIN') {
      socket.join('admin:monitoring');
    }

    // Auto-join active contest rooms so room-scoped timer updates work even without explicit contest:join
    try {
      const contestIds = await getActiveContestIds();
      for (const cid of contestIds) {
        socket.join(`contest:${cid}`);
      }

      // Immediately sync active round timers on connect/reconnect
      const snapshots = await TimerService.getActiveTimeSnapshots();
      for (const snap of snapshots) {
        socket.emit('contest:time-update', {
          roundId: snap.roundId,
          roundNumber: snap.roundNumber,
          remainingSeconds: snap.remainingSeconds,
          status: snap.status,
        });
      }
    } catch {
      // Non-fatal if DB unavailable during startup/test
    }

    // Contest room for targeted contest updates & reconnection timer sync
    socket.on('contest:join', async ({ contestId }: { contestId: string }) => {
      if (contestId) {
        socket.join(`contest:${contestId}`);
        try {
          const snapshots = await TimerService.getActiveTimeSnapshots();
          for (const snap of snapshots) {
            if (snap.contestId === contestId) {
              socket.emit('contest:time-update', {
                roundId: snap.roundId,
                roundNumber: snap.roundNumber,
                remainingSeconds: snap.remainingSeconds,
                status: snap.status,
              });
            }
          }
        } catch {}
      }
    });

    socket.on('contest:sync-timer', async () => {
      try {
        const snapshots = await TimerService.getActiveTimeSnapshots();
        for (const snap of snapshots) {
          socket.emit('contest:time-update', {
            roundId: snap.roundId,
            roundNumber: snap.roundNumber,
            remainingSeconds: snap.remainingSeconds,
            status: snap.status,
          });
        }
      } catch {}
    });

    // Handle Disconnect
    socket.on('disconnect', () => {
      logger.info('Socket client disconnected', 'SocketIO', { socketId: socket.id, userId });
    });
  });
}
