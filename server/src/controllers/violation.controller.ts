import { Response, NextFunction } from 'express';
import { prisma } from '../config/db.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { ViolationType, Severity } from '@prisma/client';
import { z } from 'zod';
import { logger } from '../utils/logger.js';
import { io } from '../app.js';
import { ContestService } from '../services/contest.service.js';
import { FullscreenTimerService, ViolationTimerKind } from '../services/fullscreenTimer.service.js';

const TIMED_VIOLATION_SPEC: Record<
  ViolationTimerKind,
  {
    dedupMs: number;
    defaultSeconds: number;
    reason: 'AUTOMATIC_FULLSCREEN_VIOLATION' | 'AUTOMATIC_TAB_SWITCH_VIOLATION';
    startFn: (
      userId: string,
      roundId: string,
      contestId: string,
      userEmail: string,
      count: number
    ) => { deadline: string; countdownSeconds: number };
    returnMsg: (count: number) => string;
  }
> = {
  FULLSCREEN_EXIT: {
    dedupMs: 3000,
    defaultSeconds: 5,
    reason: 'AUTOMATIC_FULLSCREEN_VIOLATION',
    startFn: (userId, roundId, contestId, userEmail, count) =>
      FullscreenTimerService.startCountdown(userId, roundId, contestId, userEmail, count),
    returnMsg: (count) => `Fullscreen violation ${count} recorded. Return to fullscreen within 5 seconds.`,
  },
  TAB_SWITCH: {
    dedupMs: 1500,
    defaultSeconds: 5,
    reason: 'AUTOMATIC_TAB_SWITCH_VIOLATION',
    startFn: (userId, roundId, contestId, userEmail, count) =>
      FullscreenTimerService.startTabCountdown(userId, roundId, contestId, userEmail, count),
    returnMsg: (count) => `Tab switch warning ${count} recorded. Return to contest tab within 5 seconds.`,
  },
};

const violationSchema = z.object({
  contestId: z.string(),
  roundId: z.string().optional(),
  questionId: z.string().optional(),
  type: z.enum([
    'FULLSCREEN_EXIT',
    'TAB_SWITCH',
    'WINDOW_BLUR',
    'COPY',
    'PASTE',
    'CUT',
    'CONTEXT_MENU',
    'SUSPICIOUS_KEYBOARD_SHORTCUT',
    'NAVIGATION_ATTEMPT',
    'MULTIPLE_LOGIN',
    'INVALID_SUBMISSION_ATTEMPT',
    'OTHER_SUSPICIOUS_ACTIVITY',
    'SUSPICIOUS_ACTIVITY',
  ]),
  metadata: z.record(z.any()).optional(),
});

export class ViolationController {
  private static isTimedViolation(type: string): type is ViolationTimerKind {
    return type === 'FULLSCREEN_EXIT' || type === 'TAB_SWITCH';
  }

  static async logViolation(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.userId;
      const validated = violationSchema.parse(req.body);

      // Deduplication and lock check for round-timed violations (FULLSCREEN_EXIT & TAB_SWITCH)
      if (ViolationController.isTimedViolation(validated.type) && validated.roundId && req.user?.role !== 'ADMIN') {
        const timedKind = validated.type;
        const spec = TIMED_VIOLATION_SPEC[timedKind];

        const progress = await prisma.participantRoundProgress.findUnique({
          where: {
            userId_roundId: {
              userId,
              roundId: validated.roundId,
            },
          },
        });

        if (progress?.status === 'SUBMITTED' || progress?.status === 'LOCKED') {
          const strikeCount = await prisma.violation.count({
            where: {
              userId,
              roundId: validated.roundId,
              type: timedKind,
            },
          });

          res.status(200).json({
            success: true,
            message: 'Your round has been automatically submitted and locked.',
            data: {
              type: timedKind,
              fullscreenExitCount: timedKind === 'FULLSCREEN_EXIT' ? Math.max(3, strikeCount) : undefined,
              tabSwitchCount: timedKind === 'TAB_SWITCH' ? Math.max(3, strikeCount) : undefined,
              warningNumber: 3,
              maxWarnings: 2,
              isAutoSubmitted: true,
              isLocked: true,
              countdownSeconds: 0,
              deadline: null,
            },
          });
          return;
        }

        // Ignore rapid duplicate browser events within dedupMs
        const recentEvent = await prisma.violation.findFirst({
          where: {
            userId,
            roundId: validated.roundId,
            type: timedKind,
            createdAt: { gte: new Date(Date.now() - spec.dedupMs) },
          },
          orderBy: { createdAt: 'desc' },
        });

        if (recentEvent) {
          const strikeCount = await prisma.violation.count({
            where: {
              userId,
              roundId: validated.roundId,
              type: timedKind,
            },
          });

          let timerInfo: { deadline?: string; remainingSeconds?: number } = {};
          if (strikeCount < 3) {
            const active = FullscreenTimerService.getActiveCountdown(userId, validated.roundId, timedKind);
            if (active.active) {
              timerInfo = { deadline: active.deadline, remainingSeconds: active.remainingSeconds };
            } else {
              const started = spec.startFn(
                userId,
                validated.roundId,
                validated.contestId,
                req.user?.email || 'system@codebreak.dev',
                strikeCount
              );
              timerInfo = { deadline: started.deadline, remainingSeconds: started.countdownSeconds };
            }
          }

          res.status(200).json({
            success: true,
            message:
              strikeCount >= 3
                ? 'Your round has been automatically submitted and locked.'
                : spec.returnMsg(strikeCount),
            data: {
              violationId: recentEvent.id,
              type: timedKind,
              fullscreenExitCount: timedKind === 'FULLSCREEN_EXIT' ? strikeCount : undefined,
              tabSwitchCount: timedKind === 'TAB_SWITCH' ? strikeCount : undefined,
              warningNumber: Math.min(strikeCount, 3),
              maxWarnings: 2,
              isAutoSubmitted: strikeCount >= 3,
              isLocked: strikeCount >= 3,
              countdownSeconds: strikeCount >= 3 ? 0 : timerInfo.remainingSeconds ?? spec.defaultSeconds,
              deadline: strikeCount >= 3 ? null : timerInfo.deadline,
            },
          });
          return;
        }
      }

      // Determine severity based on violation type and occurrence
      let severity: Severity = 'LOW';
      switch (validated.type) {
        case 'WINDOW_BLUR':
        case 'CONTEXT_MENU':
        case 'COPY':
          severity = 'LOW';
          break;
        case 'FULLSCREEN_EXIT':
        case 'TAB_SWITCH': {
          const previousStrikes = validated.roundId
            ? await prisma.violation.count({
                where: {
                  userId,
                  roundId: validated.roundId,
                  type: validated.type,
                },
              })
            : 0;
          severity = previousStrikes >= 2 ? 'CRITICAL' : previousStrikes === 1 ? 'HIGH' : 'MEDIUM';
          break;
        }
        case 'PASTE':
        case 'CUT':
        case 'NAVIGATION_ATTEMPT':
          severity = 'MEDIUM';
          break;
        case 'SUSPICIOUS_KEYBOARD_SHORTCUT':
        case 'INVALID_SUBMISSION_ATTEMPT':
        case 'SUSPICIOUS_ACTIVITY':
        case 'OTHER_SUSPICIOUS_ACTIVITY':
          severity = 'HIGH';
          break;
        case 'MULTIPLE_LOGIN':
          severity = 'CRITICAL';
          break;
        default:
          severity = 'MEDIUM';
      }

      const violation = await prisma.violation.create({
        data: {
          userId,
          contestId: validated.contestId,
          roundId: validated.roundId || null,
          questionId: validated.questionId || null,
          type: validated.type as ViolationType,
          severity,
          metadata: validated.metadata ? JSON.stringify(validated.metadata) : null,
        },
      });

      // Count total violations for user in this contest
      const count = await prisma.violation.count({
        where: { userId, contestId: validated.contestId },
      });

      // Special handling for FULLSCREEN_EXIT (5s) and TAB_SWITCH (5s) per round
      let fullscreenExitCount = 0;
      let tabSwitchCount = 0;
      let timedStrikeCount = 0;
      let isAutoSubmitted = false;
      let isLocked = false;
      let timerInfo: { deadline?: string; countdownSeconds?: number } = {};

      if (ViolationController.isTimedViolation(validated.type) && validated.roundId) {
        const timedKind = validated.type;
        const spec = TIMED_VIOLATION_SPEC[timedKind];

        timedStrikeCount = await prisma.violation.count({
          where: {
            userId,
            roundId: validated.roundId,
            type: timedKind,
          },
        });

        if (timedKind === 'FULLSCREEN_EXIT') {
          fullscreenExitCount = timedStrikeCount;
        } else {
          tabSwitchCount = timedStrikeCount;
        }

        // 3rd violation -> Automatically submit and permanently lock round immediately
        if (timedStrikeCount >= 3 && req.user?.role !== 'ADMIN') {
          FullscreenTimerService.clearCountdown(userId, validated.roundId, timedKind);
          await ContestService.finalizeParticipantRound(
            userId,
            validated.roundId,
            validated.contestId,
            spec.reason,
            req.user!.email
          );
          isAutoSubmitted = true;
          isLocked = true;
        } else if (req.user?.role !== 'ADMIN') {
          // Strikes 1 and 2 -> Start authoritative return timer (5s for FULLSCREEN_EXIT, 5s for TAB_SWITCH)
          timerInfo = spec.startFn(
            userId,
            validated.roundId,
            validated.contestId,
            req.user!.email,
            timedStrikeCount
          );
        }
      }

      // Fetch configurable settings
      const settings = await prisma.contestSetting.findMany({
        where: {
          key: {
            in: ['MAX_VIOLATIONS_BEFORE_WARNING', 'MAX_VIOLATIONS_BEFORE_DISQUALIFICATION_REVIEW'],
          },
        },
      });

      const maxWarning = parseInt(
        settings.find((s) => s.key === 'MAX_VIOLATIONS_BEFORE_WARNING')?.value || '1',
        10
      );
      const maxReview = parseInt(
        settings.find((s) => s.key === 'MAX_VIOLATIONS_BEFORE_DISQUALIFICATION_REVIEW')?.value || '5',
        10
      );

      const policy = {
        warning: count >= maxWarning,
        reviewRequired: count >= maxReview,
        maxWarning,
        maxReview,
      };

      // Broadcast to admin monitoring via Socket.IO
      try {
        io.to('admin:monitoring').emit('violation:created', {
          violationId: violation.id,
          userId,
          contestId: validated.contestId,
          roundId: validated.roundId,
          questionId: validated.questionId,
          type: validated.type,
          severity,
          totalViolations: count,
          fullscreenExitCount: validated.type === 'FULLSCREEN_EXIT' ? fullscreenExitCount : undefined,
          tabSwitchCount: validated.type === 'TAB_SWITCH' ? tabSwitchCount : undefined,
          isAutoSubmitted,
          isLocked,
          timestamp: new Date().toISOString(),
          metadata: validated.metadata,
        });

        if (isAutoSubmitted && ViolationController.isTimedViolation(validated.type)) {
          io.to(`user:${userId}`).emit('round:auto_submitted', {
            roundId: validated.roundId,
            reason: TIMED_VIOLATION_SPEC[validated.type].reason,
          });
        }
      } catch (socketErr) {
        // Non-blocking socket error
      }

      logger.security('Anti-cheating violation logged', 'ViolationController', {
        violationId: violation.id,
        userId,
        type: validated.type,
        severity,
        totalViolations: count,
        fullscreenExitCount: validated.type === 'FULLSCREEN_EXIT' ? fullscreenExitCount : undefined,
        tabSwitchCount: validated.type === 'TAB_SWITCH' ? tabSwitchCount : undefined,
        isAutoSubmitted,
        policy,
      });

      const isTimed = ViolationController.isTimedViolation(validated.type);
      const timedSpec = isTimed ? TIMED_VIOLATION_SPEC[validated.type as ViolationTimerKind] : null;

      res.status(201).json({
        success: true,
        message: isAutoSubmitted
          ? 'Your round has been automatically submitted and locked.'
          : timedSpec && timedStrikeCount > 0
          ? timedSpec.returnMsg(timedStrikeCount)
          : 'Violation recorded',
        data: {
          violationId: violation.id,
          type: validated.type,
          totalViolations: count,
          fullscreenExitCount: validated.type === 'FULLSCREEN_EXIT' ? fullscreenExitCount : undefined,
          tabSwitchCount: validated.type === 'TAB_SWITCH' ? tabSwitchCount : undefined,
          warningNumber: isTimed ? Math.min(timedStrikeCount, 3) : undefined,
          maxWarnings: 2,
          isAutoSubmitted,
          isLocked,
          countdownSeconds: timedSpec
            ? isAutoSubmitted
              ? 0
              : timerInfo?.countdownSeconds ?? timedSpec.defaultSeconds
            : undefined,
          deadline: timedSpec
            ? isAutoSubmitted
              ? null
              : timerInfo?.deadline
            : undefined,
          severity,
          policy,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  static async resolveFullscreen(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.userId;
      const { roundId } = req.body;
      if (!roundId) {
        res.status(400).json({ success: false, message: 'roundId is required' });
        return;
      }

      const result = await FullscreenTimerService.resolveFullscreen(userId, roundId);

      const fullscreenExitCount = await prisma.violation.count({
        where: {
          userId,
          roundId,
          type: 'FULLSCREEN_EXIT',
        },
      });

      res.status(result.resumed ? 200 : 403).json({
        success: result.resumed,
        message: result.message,
        data: {
          resumed: result.resumed,
          isAutoSubmitted: result.isAutoSubmitted,
          isLocked: result.isLocked,
          fullscreenExitCount,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  static async timeoutFullscreen(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.userId;
      const { roundId, contestId } = req.body;
      if (!roundId) {
        res.status(400).json({ success: false, message: 'roundId is required' });
        return;
      }

      const result = await FullscreenTimerService.handleTimeout(
        userId,
        roundId,
        contestId,
        req.user?.email || 'system@codebreak.dev'
      );

      res.status(200).json({
        success: true,
        message: result.message,
        data: {
          isAutoSubmitted: true,
          isLocked: true,
          reason: 'AUTOMATIC_FULLSCREEN_VIOLATION',
        },
      });
    } catch (err) {
      next(err);
    }
  }

  static async resolveTabReturn(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.userId;
      const { roundId } = req.body;
      if (!roundId) {
        res.status(400).json({ success: false, message: 'roundId is required' });
        return;
      }

      const result = await FullscreenTimerService.resolveTabReturn(userId, roundId);
      const tabSwitchCount = await prisma.violation.count({
        where: { userId, roundId, type: 'TAB_SWITCH' },
      });

      res.status(result.resumed ? 200 : 403).json({
        success: result.resumed,
        message: result.message,
        data: {
          resumed: result.resumed,
          isAutoSubmitted: result.isAutoSubmitted,
          isLocked: result.isLocked,
          tabSwitchCount,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  static async timeoutTabSwitch(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.userId;
      const { roundId, contestId } = req.body;
      if (!roundId) {
        res.status(400).json({ success: false, message: 'roundId is required' });
        return;
      }

      const result = await FullscreenTimerService.handleTabTimeout(
        userId,
        roundId,
        contestId,
        req.user?.email || 'system@codebreak.dev'
      );

      res.status(200).json({
        success: true,
        message: result.message,
        data: {
          isAutoSubmitted: true,
          isLocked: true,
          reason: 'AUTOMATIC_TAB_SWITCH_VIOLATION',
        },
      });
    } catch (err) {
      next(err);
    }
  }

  static async getActiveCountdown(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.userId;
      const roundId = String(req.query.roundId || '');
      if (!roundId) {
        res.status(400).json({ success: false, message: 'roundId is required' });
        return;
      }

      const [progress, fullscreenExitCount, tabSwitchCount] = await Promise.all([
        prisma.participantRoundProgress.findUnique({
          where: { userId_roundId: { userId, roundId } },
          select: { status: true },
        }),
        prisma.violation.count({ where: { userId, roundId, type: 'FULLSCREEN_EXIT' } }),
        prisma.violation.count({ where: { userId, roundId, type: 'TAB_SWITCH' } }),
      ]);

      const isLocked = progress?.status === 'SUBMITTED' || progress?.status === 'LOCKED';
      if (isLocked) {
        res.status(200).json({
          success: true,
          data: {
            active: false,
            isLocked: true,
            isAutoSubmitted: true,
            fullscreenExitCount,
            tabSwitchCount,
          },
        });
        return;
      }

      const active = FullscreenTimerService.getAnyActiveCountdown(userId, roundId);
      res.status(200).json({
        success: true,
        data: {
          ...active,
          isLocked: false,
          isAutoSubmitted: false,
          fullscreenExitCount,
          tabSwitchCount,
          serverTime: new Date().toISOString(),
        },
      });
    } catch (err) {
      next(err);
    }
  }

  static async clearCountdown(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.userId;
      const { roundId, kind } = req.body;
      if (roundId) {
        FullscreenTimerService.clearCountdown(userId, roundId, kind);
      }
      res.status(200).json({ success: true, message: 'Countdown cleared' });
    } catch (err) {
      next(err);
    }
  }
}
