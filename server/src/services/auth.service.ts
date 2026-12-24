import crypto from 'crypto';
import { prisma } from '../config/db.js';
import { signToken } from '../utils/jwt.js';
import { Role, ViolationType, Severity } from '@prisma/client';
import { z } from 'zod';
import {
  registerIndividualSchema,
  loginSchema,
  logoutOtherDeviceSchema,
} from '../validators/auth.validator.js';
import { invalidateAuthSession, invalidateAuthUser } from '../utils/cache.js';
import { hashPassword, verifyPassword } from '../utils/passwordHash.js';
import { ContestService } from './contest.service.js';
import { FullscreenTimerService } from './fullscreenTimer.service.js';
import { disconnectUserSockets } from '../sockets/index.js';
import { logger } from '../utils/logger.js';

/** Six random digits, checked against the database so two people never get the same ID */
async function generateParticipantId(): Promise<string> {
  for (;;) {
    const participantId = `CB-IND-${crypto.randomInt(100000, 1000000)}`;
    const taken = await prisma.profile.findUnique({ where: { participantId }, select: { id: true } });
    if (!taken) return participantId;
  }
}

async function assertRegistrationOpen(): Promise<void> {
  const [contest, setting] = await Promise.all([
    prisma.contest.findFirst({
      where: { status: { in: ['UPCOMING', 'ACTIVE'] } },
      select: { registrationOpen: true },
    }),
    prisma.contestSetting.findUnique({ where: { key: 'REGISTRATION_OPEN' } }),
  ]);
  if (contest?.registrationOpen === false || setting?.value === 'false') {
    const error: any = new Error('Registration is closed. Please speak to the organisers.');
    error.statusCode = 403;
    error.code = 'REGISTRATION_CLOSED';
    throw error;
  }
}

export interface ClientMeta {
  ip?: string;
  userAgent?: string;
}

const userAuthLocks = new Map<string, Promise<void>>();

async function withUserAuthLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = userAuthLocks.get(userId) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  userAuthLocks.set(userId, prev.then(() => current, () => current));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (userAuthLocks.get(userId) === current) {
      userAuthLocks.delete(userId);
    }
  }
}

export class AuthService {
  static async registerIndividual(input: z.infer<typeof registerIndividualSchema>, meta?: ClientMeta) {
    await assertRegistrationOpen();

    const existingUser = await prisma.user.findUnique({
      where: { email: input.email.toLowerCase() },
    });

    if (existingUser) {
      const error: any = new Error('An account with this email already exists.');
      error.statusCode = 400;
      error.code = 'EMAIL_ALREADY_EXISTS';
      throw error;
    }

    const passwordHash = await hashPassword(input.password, 10);
    const participantId = await generateParticipantId();

    const { user, session } = await prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({
        data: {
          email: input.email.toLowerCase(),
          passwordHash,
          role: Role.PARTICIPANT,
          profile: {
            create: {
              fullName: input.fullName,
              college: input.college,
              phone: input.phone,
              participantId,
            },
          },
        },
        include: { profile: true },
      });

      // Create initial active session for newly registered participant
      const userSession = await tx.userSession.create({
        data: {
          userId: newUser.id,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          ipAddress: meta?.ip || null,
          userAgent: meta?.userAgent || null,
        },
      });

      return { user: newUser, session: userSession };
    });

    const token = signToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      sessionId: session.id,
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        profile: user.profile,
      },
      token,
      sessionId: session.id,
    };
  }

  static async login(input: z.infer<typeof loginSchema>, meta?: ClientMeta) {
    const user = await prisma.user.findUnique({
      where: { email: input.email.toLowerCase() },
      include: {
        profile: true,
      },
    });

    if (!user || !user.isActive) {
      const error: any = new Error('Invalid email or password.');
      error.statusCode = 401;
      error.code = 'INVALID_CREDENTIALS';
      throw error;
    }

    const isMatch = await verifyPassword(input.password, user.passwordHash);
    if (!isMatch) {
      const error: any = new Error('Invalid email or password.');
      error.statusCode = 401;
      error.code = 'INVALID_CREDENTIALS';
      throw error;
    }

    return withUserAuthLock(user.id, async () => {
      const now = new Date();
      const result = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;

        const openSessions = await tx.userSession.findMany({
          where: {
            userId: user.id,
            isActive: true,
            revokedAt: null,
          },
          select: { id: true, expiresAt: true },
        });

        const expiredIds = openSessions.filter((s) => s.expiresAt <= now).map((s) => s.id);
        if (expiredIds.length > 0) {
          await tx.userSession.updateMany({
            where: { id: { in: expiredIds } },
            data: { isActive: false, revokedAt: now },
          });
        }

        const activeSession = openSessions.find((s) => s.expiresAt > now);
        if (activeSession) {
          return { activeSession, session: null };
        }

        const newSession = await tx.userSession.create({
          data: {
            userId: user.id,
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
            ipAddress: meta?.ip || null,
            userAgent: meta?.userAgent || null,
          },
        });

        return { activeSession: null, session: newSession };
      });

      if (result.activeSession) {
        // Find active contest or recent contest to link security violation
        const contest = (await prisma.contest.findFirst({
          where: { status: 'ACTIVE' },
        })) || (await prisma.contest.findFirst({
          orderBy: { createdAt: 'desc' },
        }));

        await prisma.violation.create({
          data: {
            userId: user.id,
            contestId: contest?.id || null,
            type: ViolationType.MULTIPLE_LOGIN,
            severity: Severity.CRITICAL,
            metadata: JSON.stringify({
              attemptedAt: new Date().toISOString(),
              ipAddress: meta?.ip || null,
              userAgent: meta?.userAgent || null,
              reason: 'Concurrent login attempt detected while active session exists',
              existingSessionId: result.activeSession.id,
            }),
          },
        });

        await prisma.auditLog.create({
          data: {
            actorId: user.id,
            actorEmail: user.email,
            action: 'CONCURRENT_LOGIN_BLOCKED',
            entity: 'UserSession',
            entityId: result.activeSession.id,
            metadata: JSON.stringify({
              attemptedAt: new Date().toISOString(),
              ipAddress: meta?.ip || null,
              userAgent: meta?.userAgent || null,
              reason: 'Concurrent login attempt detected while active session exists',
              severity: 'CRITICAL',
              violationType: 'MULTIPLE_LOGIN',
            }),
          },
        });

        const error: any = new Error('This account is already logged in on another device or browser.');
        error.statusCode = 409;
        error.code = 'ACCOUNT_ALREADY_ACTIVE';
        error.title = 'Account Already Active';
        throw error;
      }

      const session = result.session!;
      const token = signToken({
        userId: user.id,
        email: user.email,
        role: user.role,
        sessionId: session.id,
      });

      return {
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          profile: user.profile,
        },
        token,
        sessionId: session.id,
      };
    });
  }

  /**
   * Feature 1: Authenticate credentials on new device, revoke existing sessions & sockets,
   * auto-finalize and lock any active contest round attempt, and issue a fresh session.
   */
  static async logoutFromOtherDevice(
    input: z.infer<typeof logoutOtherDeviceSchema>,
    meta?: ClientMeta
  ) {
    const user = await prisma.user.findUnique({
      where: { email: input.email.toLowerCase() },
      include: { profile: true },
    });

    if (!user || !user.isActive) {
      const error: any = new Error('Invalid email or password.');
      error.statusCode = 401;
      error.code = 'INVALID_CREDENTIALS';
      throw error;
    }

    const isMatch = await verifyPassword(input.password, user.passwordHash);
    if (!isMatch) {
      const error: any = new Error('Invalid email or password.');
      error.statusCode = 401;
      error.code = 'INVALID_CREDENTIALS';
      throw error;
    }

    return withUserAuthLock(user.id, async () => {
      const now = new Date();

      // 1. Atomically lock User row & revoke all currently active/unrevoked sessions FIRST
      // so the old device immediately loses API write access before finalizing active rounds.
      const revokedSessionIds = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;

        const existingSessions = await tx.userSession.findMany({
          where: {
            userId: user.id,
            OR: [{ isActive: true }, { revokedAt: null }],
          },
          select: { id: true },
        });

        await tx.userSession.updateMany({
          where: {
            userId: user.id,
            OR: [{ isActive: true }, { revokedAt: null }],
          },
          data: { isActive: false, revokedAt: now },
        });

        return existingSessions.map((s) => s.id);
      });

      // 2. Evict auth cache, disconnect old Socket.IO connections, and clear violation timers
      invalidateAuthUser(user.id);
      FullscreenTimerService.clearAllUserCountdowns(user.id);
      const disconnectedSockets = await disconnectUserSockets(user.id, {
        reason: 'LOGOUT_OTHER_DEVICE',
      });

      // 3. Identify and finalize any active (unsubmitted/unlocked) round attempts cleanly
      const candidateRoundMap = new Map<string, string>(); // roundId -> contestId

      const inProgressRecords = await prisma.participantRoundProgress.findMany({
        where: {
          userId: user.id,
          status: 'IN_PROGRESS',
        },
        include: {
          round: { select: { id: true, contestId: true } },
        },
      });
      for (const rec of inProgressRecords) {
        if (rec.round) {
          candidateRoundMap.set(rec.round.id, rec.round.contestId);
        }
      }

      // Also check ACTIVE rounds where participant may have unsaved/unprogress-tracked drafts or submissions
      const activeRounds = await prisma.contestRound.findMany({
        where: { status: 'ACTIVE' },
        select: { id: true, contestId: true },
      });
      if (activeRounds.length > 0) {
        const activeRoundIds = activeRounds.map((r) => r.id);
        const [drafts, subs, finalizedProgress] = await Promise.all([
          prisma.savedCode.findMany({
            where: { userId: user.id, question: { roundId: { in: activeRoundIds } } },
            select: { question: { select: { roundId: true } } },
          }),
          prisma.submission.findMany({
            where: { userId: user.id, roundId: { in: activeRoundIds } },
            select: { roundId: true },
          }),
          prisma.participantRoundProgress.findMany({
            where: {
              userId: user.id,
              roundId: { in: activeRoundIds },
              status: { in: ['SUBMITTED', 'LOCKED'] },
            },
            select: { roundId: true },
          }),
        ]);
        const finalizedSet = new Set(finalizedProgress.map((p) => p.roundId));
        const touchedSet = new Set<string>([
          ...drafts.map((d) => d.question.roundId),
          ...subs.map((s) => s.roundId),
        ]);
        for (const r of activeRounds) {
          if (touchedSet.has(r.id) && !finalizedSet.has(r.id)) {
            candidateRoundMap.set(r.id, r.contestId);
          }
        }
      }

      const finalizedRounds: Array<{ roundId: string; status: string; alreadySubmitted: boolean }> = [];
      for (const [roundId, contestId] of candidateRoundMap.entries()) {
        const finalized = await ContestService.finalizeParticipantRound(
          user.id,
          roundId,
          contestId,
          'AUTOMATIC_DEVICE_TRANSFER',
          user.email
        );
        finalizedRounds.push({
          roundId,
          status: finalized.status,
          alreadySubmitted: Boolean(finalized.alreadySubmitted),
        });
      }

      // 4. Atomically issue the new single session and log security event
      const session = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;

        // Ensure no stray concurrent session slipped in
        await tx.userSession.updateMany({
          where: {
            userId: user.id,
            OR: [{ isActive: true }, { revokedAt: null }],
          },
          data: { isActive: false, revokedAt: now },
        });

        const created = await tx.userSession.create({
          data: {
            userId: user.id,
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
            ipAddress: meta?.ip || null,
            userAgent: meta?.userAgent || null,
          },
        });

        await tx.auditLog.create({
          data: {
            actorId: user.id,
            actorEmail: user.email,
            action: 'LOGOUT_OTHER_DEVICE_TRANSFER',
            entity: 'UserSession',
            entityId: created.id,
            metadata: JSON.stringify({
              revokedSessionIds,
              disconnectedSockets,
              finalizedRounds,
              ipAddress: meta?.ip || null,
              userAgent: meta?.userAgent || null,
              transferredAt: now.toISOString(),
            }),
          },
        });

        return created;
      });

      invalidateAuthUser(user.id);

      logger.security(
        `Session transferred via Logout from Other Device for user ${user.id}`,
        'AuthService',
        {
          userId: user.id,
          newSessionId: session.id,
          revokedSessionsCount: revokedSessionIds.length,
          disconnectedSockets,
          finalizedRoundsCount: finalizedRounds.length,
        }
      );

      const token = signToken({
        userId: user.id,
        email: user.email,
        role: user.role,
        sessionId: session.id,
      });

      return {
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          profile: user.profile,
        },
        token,
        sessionId: session.id,
        finalizedRounds,
      };
    });
  }

  static async invalidateSession(sessionId: string) {
    invalidateAuthSession(sessionId);
    return prisma.userSession.updateMany({
      where: {
        id: sessionId,
        OR: [{ isActive: true }, { revokedAt: null }],
      },
      data: { isActive: false, revokedAt: new Date() },
    });
  }

  static async invalidateUserActiveSessions(userId: string) {
    invalidateAuthUser(userId);
    return prisma.userSession.updateMany({
      where: {
        userId,
        OR: [{ isActive: true }, { revokedAt: null }],
      },
      data: { isActive: false, revokedAt: new Date() },
    });
  }

  static async getCurrentUser(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        profile: true,
      },
    });

    if (!user) {
      const error: any = new Error('User not found.');
      error.statusCode = 404;
      error.code = 'USER_NOT_FOUND';
      throw error;
    }

    return {
      id: user.id,
      email: user.email,
      role: user.role,
      profile: user.profile,
    };
  }
}

