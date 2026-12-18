import crypto from 'crypto';
import { prisma } from '../config/db.js';
import { signToken } from '../utils/jwt.js';
import { env } from '../config/env.js';
import { Role, PaymentStatus, ViolationType, Severity } from '@prisma/client';
import { z } from 'zod';
import {
  registerIndividualSchema,
  loginSchema,
  logoutOtherDeviceSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
} from '../validators/auth.validator.js';
import { invalidateAuthSession, invalidateAuthUser } from '../utils/cache.js';
import { hashPassword, verifyPassword } from '../utils/passwordHash.js';
import { ContestService } from './contest.service.js';
import { FullscreenTimerService } from './fullscreenTimer.service.js';
import { disconnectUserSockets } from '../sockets/index.js';
import { isMailerConfigured, sendPasswordResetEmail } from '../utils/mailer.js';
import { logger } from '../utils/logger.js';

function generateRandomNumber(length = 4): string {
  return Math.floor(Math.pow(10, length - 1) + Math.random() * (Math.pow(10, length) - Math.pow(10, length - 1) - 1)).toString();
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

function hashResetToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export class AuthService {
  static async registerIndividual(input: z.infer<typeof registerIndividualSchema>, meta?: ClientMeta) {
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
    const participantId = `CB-IND-${generateRandomNumber(4)}`;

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

      // Find active contest to get registration fee
      const activeContest = await tx.contest.findFirst({
        where: { status: { in: ['UPCOMING', 'ACTIVE'] } },
      });

      if (input.paymentTransactionId) {
        await tx.payment.create({
          data: {
            userId: newUser.id,
            amount: activeContest?.registrationFee || 150.0,
            transactionId: input.paymentTransactionId,
            status: PaymentStatus.COMPLETED,
            provider: 'MOCK_GATEWAY',
          },
        });
      }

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

  /**
   * Feature 3: Request password reset email with expiring single-use token.
   */
  static async requestPasswordReset(input: z.infer<typeof forgotPasswordSchema>) {
    if (!isMailerConfigured()) {
      const error: any = new Error(
        'Password reset email delivery is currently unavailable on this server. Please contact a contest administrator.'
      );
      error.statusCode = 503;
      error.code = 'EMAIL_SERVICE_UNAVAILABLE';
      throw error;
    }

    const email = input.email.trim().toLowerCase();
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, isActive: true },
    });

    if (user && user.isActive) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashResetToken(rawToken);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 15 * 60 * 1000); // 15 minutes

      const record = await prisma.$transaction(async (tx) => {
        await tx.passwordResetToken.updateMany({
          where: { userId: user.id, usedAt: null },
          data: { usedAt: now },
        });
        return tx.passwordResetToken.create({
          data: {
            userId: user.id,
            tokenHash,
            expiresAt,
          },
          select: { id: true },
        });
      });

      const baseClientUrl = (env.CLIENT_URL || 'http://localhost:5173').replace(/\/+$/, '');
      const resetUrl = `${baseClientUrl}/reset-password?token=${encodeURIComponent(rawToken)}`;

      try {
        await sendPasswordResetEmail(user.email, resetUrl);
      } catch (mailErr) {
        // Roll back token usability if dispatch failed
        await prisma.passwordResetToken
          .update({
            where: { id: record.id },
            data: { usedAt: new Date() },
          })
          .catch(() => {});
        logger.error('Failed to dispatch password reset email', 'AuthService', {
          userId: user.id,
          error: String((mailErr as any)?.message || mailErr),
        });
        const error: any = new Error('Unable to send password reset email right now. Please try again later.');
        error.statusCode = 503;
        error.code = 'EMAIL_DELIVERY_FAILED';
        throw error;
      }

      await prisma.auditLog.create({
        data: {
          actorId: user.id,
          actorEmail: user.email,
          action: 'PASSWORD_RESET_REQUESTED',
          entity: 'User',
          entityId: user.id,
          metadata: JSON.stringify({ tokenId: record.id, expiresAt: expiresAt.toISOString() }),
        },
      });
    }

    return {
      message: 'If an active account is registered with that email address, a password reset link has been sent.',
    };
  }

  /**
   * Feature 3: Verify validity of an unconsumed, unexpired reset token.
   */
  static async verifyPasswordResetToken(rawToken: string) {
    const tokenHash = hashResetToken(rawToken);
    const now = new Date();

    const record = await prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: { select: { id: true, isActive: true } } },
    });

    if (!record || record.usedAt || record.expiresAt <= now || !record.user?.isActive) {
      const error: any = new Error('This password reset link is invalid or has expired.');
      error.statusCode = 400;
      error.code = 'INVALID_OR_EXPIRED_RESET_TOKEN';
      throw error;
    }

    return {
      valid: true,
      expiresAt: record.expiresAt.toISOString(),
    };
  }

  /**
   * Feature 3: Consume single-use reset token, update hashed password, and revoke active sessions.
   */
  static async resetPassword(input: z.infer<typeof resetPasswordSchema>) {
    const tokenHash = hashResetToken(input.token);
    const now = new Date();
    const newPasswordHash = await hashPassword(input.newPassword, 10);

    const updatedUser = await prisma.$transaction(async (tx) => {
      // Atomically claim the single-use token so concurrent submissions cannot reuse it
      const claimed = await tx.passwordResetToken.updateMany({
        where: {
          tokenHash,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });

      if (claimed.count !== 1) {
        const error: any = new Error('This password reset link is invalid or has already been used.');
        error.statusCode = 400;
        error.code = 'INVALID_OR_EXPIRED_RESET_TOKEN';
        throw error;
      }

      const tokenRecord = await tx.passwordResetToken.findUnique({
        where: { tokenHash },
        include: { user: { select: { id: true, email: true, isActive: true } } },
      });

      if (!tokenRecord || !tokenRecord.user?.isActive) {
        const error: any = new Error('Account is inactive or unavailable.');
        error.statusCode = 400;
        error.code = 'INVALID_OR_EXPIRED_RESET_TOKEN';
        throw error;
      }

      await tx.user.update({
        where: { id: tokenRecord.user.id },
        data: { passwordHash: newPasswordHash },
      });

      // Invalidate any other outstanding reset tokens for this user
      await tx.passwordResetToken.updateMany({
        where: { userId: tokenRecord.user.id, usedAt: null },
        data: { usedAt: now },
      });

      // Revoke ALL active sessions for this user
      await tx.userSession.updateMany({
        where: {
          userId: tokenRecord.user.id,
          OR: [{ isActive: true }, { revokedAt: null }],
        },
        data: { isActive: false, revokedAt: now },
      });

      await tx.auditLog.create({
        data: {
          actorId: tokenRecord.user.id,
          actorEmail: tokenRecord.user.email,
          action: 'PASSWORD_RESET_COMPLETED',
          entity: 'User',
          entityId: tokenRecord.user.id,
          metadata: JSON.stringify({ resetAt: now.toISOString() }),
        },
      });

      return tokenRecord.user;
    });

    invalidateAuthUser(updatedUser.id);
    FullscreenTimerService.clearAllUserCountdowns(updatedUser.id);
    await disconnectUserSockets(updatedUser.id, { reason: 'PASSWORD_RESET' });

    logger.security(`Password reset completed for user ${updatedUser.id}`, 'AuthService');

    return {
      message: 'Your password has been reset successfully. Please sign in with your new password.',
    };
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

