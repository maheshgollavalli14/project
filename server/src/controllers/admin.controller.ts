import { Response, NextFunction } from 'express';
import { prisma } from '../config/db.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { QualificationService } from '../services/qualification.service.js';
import { TimerService } from '../services/timer.service.js';
import { RoundStatus } from '@prisma/client';
import { logger } from '../utils/logger.js';
import { z } from 'zod';
import { getRoundTemplates, questionCreateData, ROUND_CONFIGS } from '../utils/questionPack.js';
import { FROZEN_KEY, LeaderboardFreezeService, SNAPSHOT_KEY } from '../services/leaderboardFreeze.service.js';
import { RoundCloserService } from '../services/roundCloser.service.js';
import { ScoringService } from '../services/scoring.service.js';
import { FullscreenTimerService } from '../services/fullscreenTimer.service.js';
import { disconnectUserSockets } from '../sockets/index.js';
import { invalidateAuthUser, invalidateContestCache } from '../utils/cache.js';
import { parseAllowedLanguages, parseHintsConfig } from '../utils/optimizationLanguages.js';

/** Test cases above this size are shown as a note in the editor instead of megabytes of text */
const LARGE_TEST_CHARS = 20_000;

export class AdminController {
  /**
   * Admin dashboard metrics
   */
  static async getDashboardMetrics(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      // Synchronize all round statuses with server clock
      await TimerService.syncRoundStatuses();

      const [
        totalUsers,
        totalSubmissions,
        totalViolations,
        totalPayments,
        activeContest,
      ] = await Promise.all([
        prisma.user.count({ where: { role: { not: 'ADMIN' } } }),
        prisma.submission.count(),
        prisma.violation.count(),
        prisma.payment.aggregate({ _sum: { amount: true }, where: { status: 'COMPLETED' } }),
        prisma.contest.findFirst({
          where: { status: { in: ['ACTIVE', 'UPCOMING', 'COMPLETED'] } },
          include: {
            rounds: {
              orderBy: { roundNumber: 'asc' },
            },
          },
        }),
      ]);

      const solvedSubmissionsCount = await prisma.submission.count({
        where: { status: 'ACCEPTED' },
      });

      res.status(200).json({
        success: true,
        data: {
          metrics: {
            totalUsers,
            totalSubmissions,
            solvedSubmissionsCount,
            totalViolations,
            revenue: totalPayments._sum.amount || 0,
            activeRound: activeContest?.rounds.find((r) => r.status === 'ACTIVE') || null,
            contest: activeContest,
            serverTime: new Date().toISOString(),
          },
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Participants list with search and filter
   */
  static async getParticipants(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { search, page = '1', limit = '20' } = req.query;
      const skip = (parseInt(page as string) - 1) * parseInt(limit as string);

      const where: any = {
        role: { not: 'ADMIN' },
      };

      if (search) {
        where.OR = [
          { email: { contains: search as string, mode: 'insensitive' } },
          { profile: { fullName: { contains: search as string, mode: 'insensitive' } } },
          { profile: { college: { contains: search as string, mode: 'insensitive' } } },
          { profile: { participantId: { contains: search as string, mode: 'insensitive' } } },
        ];
      }

      const [users, total] = await Promise.all([
        prisma.user.findMany({
          where,
          include: {
            profile: true,
            _count: {
              select: { submissions: true, violations: true },
            },
            roundProgress: {
              select: {
                roundId: true,
                status: true,
                lockedAt: true,
                round: { select: { roundNumber: true, status: true } },
              },
              orderBy: { round: { roundNumber: 'asc' } },
            },
          },
          skip,
          take: parseInt(limit as string),
          orderBy: { createdAt: 'desc' },
        }),
        prisma.user.count({ where }),
      ]);

      res.status(200).json({
        success: true,
        data: {
          participants: users.map(({ passwordHash: _hidden, ...u }) => u),
          pagination: {
            total,
            page: parseInt(page as string),
            limit: parseInt(limit as string),
            totalPages: Math.ceil(total / parseInt(limit as string)),
          },
        },
      });
    } catch (err) {
      next(err);
    }
  }


  /**
   * Reopens a round for one participant after an unfair lock, and clears their warnings
   */
  static async unlockRound(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.params.id as string;
      const roundId = req.params.roundId as string;

      const progress = await prisma.participantRoundProgress.findUnique({
        where: { userId_roundId: { userId, roundId } },
        include: { round: true },
      });
      if (!progress || !['SUBMITTED', 'LOCKED'].includes(progress.status)) {
        res.status(409).json({ success: false, code: 'NOT_LOCKED', message: 'This round is not locked for this participant.' });
        return;
      }
      await TimerService.syncRoundStatuses({ force: true });
      const round = await prisma.contestRound.findUnique({ where: { id: roundId } });
      if (round?.status !== RoundStatus.ACTIVE) {
        res.status(409).json({
          success: false,
          code: 'ROUND_CLOSED',
          message: 'The round is not running. Extend its end time first, then unlock.',
        });
        return;
      }

      FullscreenTimerService.clearCountdown(userId, roundId);
      const now = new Date();
      // Optimization answers are one-shot. Drop the ones the system submitted, keep the participant's own.
      const optimization = await prisma.submission.findMany({
        where: { userId, roundId, question: { type: 'OPTIMIZATION' } },
        select: { id: true, evaluationMetadata: true },
      });
      const autoIds = optimization.filter((s) => (s.evaluationMetadata as any)?.autoSubmitted).map((s) => s.id);

      await prisma.$transaction([
        prisma.submission.deleteMany({ where: { id: { in: autoIds } } }),
        prisma.participantRoundProgress.update({
          where: { userId_roundId: { userId, roundId } },
          data: { status: 'IN_PROGRESS', submittedAt: null, lockedAt: null, strikesResetAt: now },
        }),
        prisma.auditLog.create({
          data: {
            actorId: req.user!.userId,
            actorEmail: req.user!.email,
            action: 'UNLOCK_ROUND',
            entity: 'ParticipantRoundProgress',
            entityId: progress.id,
            metadata: JSON.stringify({ userId, roundId, removedAutoSubmissions: autoIds.length }),
          },
        }),
      ]);
      await ScoringService.updateRoundScore(progress.round.contestId, roundId, userId);

      res.status(200).json({
        success: true,
        message: `Round ${progress.round.roundNumber} unlocked. Ask the participant to open the round again.`,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Disqualifies a participant (signs them out, hides them from every ranking) or reinstates them
   */
  static async setDisqualified(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.params.id as string;
      const { disqualified, reason } = z
        .object({ disqualified: z.boolean(), reason: z.string().trim().max(500).optional() })
        .parse(req.body);

      const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
      if (!user || user.role === 'ADMIN') {
        res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Participant not found.' });
        return;
      }

      await prisma.$transaction([
        prisma.user.update({ where: { id: userId }, data: { isActive: !disqualified } }),
        ...(disqualified
          ? [
              prisma.userSession.updateMany({
                where: { userId, isActive: true },
                data: { isActive: false, revokedAt: new Date() },
              }),
            ]
          : []),
        prisma.auditLog.create({
          data: {
            actorId: req.user!.userId,
            actorEmail: req.user!.email,
            action: disqualified ? 'DISQUALIFY_PARTICIPANT' : 'REINSTATE_PARTICIPANT',
            entity: 'User',
            entityId: userId,
            metadata: JSON.stringify({ reason: reason || null }),
          },
        }),
      ]);
      invalidateAuthUser(userId);
      if (disqualified) {
        FullscreenTimerService.clearAllUserCountdowns(userId);
        await disconnectUserSockets(userId, { reason: 'DISQUALIFIED' });
      }

      res.status(200).json({
        success: true,
        message: disqualified ? 'Participant disqualified.' : 'Participant reinstated. They can sign in again.',
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Full questions list for admin (including hidden test cases & correct answers)
   */
  static async getQuestions(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { roundId } = req.query;

      const questions = await prisma.question.findMany({
        where: roundId ? { roundId: roundId as string } : {},
        include: {
          round: { select: { id: true, roundNumber: true, title: true } },
          options: { orderBy: { orderNumber: 'asc' } },
          testCases: { orderBy: { createdAt: 'asc' } },
          _count: { select: { submissions: true } },
        },
        orderBy: [{ round: { roundNumber: 'asc' } }, { orderNumber: 'asc' }],
      });

      res.status(200).json({
        success: true,
        data: {
          questions: questions.map((q) => ({
            ...q,
            testCases: q.testCases.map((tc) =>
              tc.input.length + tc.expectedOutput.length > LARGE_TEST_CHARS
                ? {
                    ...tc,
                    isLarge: true,
                    input: `[Large generated test: ${tc.input.length.toLocaleString('en-IN')} characters]`,
                    expectedOutput: `[${tc.expectedOutput.length.toLocaleString('en-IN')} characters]`,
                  }
                : tc
            ),
          })),
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Create question with options or test cases
   */
  static async createQuestion(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const {
        roundId,
        title,
        description,
        type,
        difficulty,
        points,
        timeLimitMs,
        memoryLimitMb,
        initialCode,
        expectedOutput,
        constraints,
        inputFormat,
        outputFormat,
        initialTimeComplexity,
        targetTimeComplexity,
        initialSpaceComplexity,
        targetSpaceComplexity,
        starterCodes,
        hints,
        optimizationConfig,
        allowedLanguages,
        options,
        testCases,
      } = req.body;

      // Clean options if provided
      const cleanOptions = Array.isArray(options)
        ? options
            .filter((opt: any) => opt && typeof opt.text === 'string' && opt.text.trim().length > 0)
            .map((opt: any, idx: number) => ({
              text: opt.text.trim(),
              isCorrect: Boolean(opt.isCorrect),
              orderNumber: opt.orderNumber || idx + 1,
              explanation: opt.explanation || null,
            }))
        : [];

      // Clean test cases if provided
      const cleanTestCases = Array.isArray(testCases)
        ? testCases
            .filter((tc: any) => tc && typeof tc.input === 'string' && typeof tc.expectedOutput === 'string')
            .map((tc: any) => ({
              input: tc.input,
              expectedOutput: tc.expectedOutput,
              isPublic: tc.isPublic ?? true,
              weight: Number(tc.weight) || 1,
              inputSize: tc.inputSize != null && tc.inputSize !== '' ? Number(tc.inputSize) : null,
              isPerformance: Boolean(tc.isPerformance),
            }))
        : [];

      const normalizedAllowedList = parseAllowedLanguages(allowedLanguages);
      const normalizedAllowedCsv = normalizedAllowedList.join(',');
      const cleanedHints = parseHintsConfig(hints);
      const cleanStarterCodes =
        starterCodes && typeof starterCodes === 'object' && !Array.isArray(starterCodes)
          ? starterCodes
          : null;

      const currentCount = await prisma.question.count({ where: { roundId } });

      const question = await prisma.question.create({
        data: {
          roundId,
          orderNumber: currentCount + 1,
          title,
          description,
          type,
          difficulty: difficulty || 'EASY',
          points: Number(points) || 10,
          timeLimitMs: Number(timeLimitMs) || 2000,
          memoryLimitMb: Number(memoryLimitMb) || 128,
          initialCode: initialCode || (cleanStarterCodes ? cleanStarterCodes[normalizedAllowedList[0]] || null : null),
          expectedOutput: expectedOutput || null,
          constraints: constraints || null,
          inputFormat: inputFormat || null,
          outputFormat: outputFormat || null,
          initialTimeComplexity: initialTimeComplexity || null,
          targetTimeComplexity: targetTimeComplexity || null,
          initialSpaceComplexity: initialSpaceComplexity || null,
          targetSpaceComplexity: targetSpaceComplexity || null,
          ...(cleanStarterCodes !== null ? { starterCodes: cleanStarterCodes } : {}),
          ...(cleanedHints.length > 0 ? { hints: cleanedHints as any } : {}),
          ...(optimizationConfig && typeof optimizationConfig === 'object'
            ? { optimizationConfig }
            : {}),
          allowedLanguages: normalizedAllowedCsv,
          options: cleanOptions.length > 0 ? { create: cleanOptions } : undefined,
          testCases: cleanTestCases.length > 0 ? { create: cleanTestCases } : undefined,
        },
        include: { options: true, testCases: true },
      });

      await prisma.auditLog.create({
        data: {
          actorId: req.user!.userId,
          actorEmail: req.user!.email,
          action: 'CREATE_QUESTION',
          entity: 'Question',
          entityId: question.id,
        },
      });

      invalidateContestCache();

      res.status(201).json({
        success: true,
        message: 'Question created successfully',
        data: { question },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Update question
   */
  static async updateQuestion(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const id = req.params.id as string;
      const data = req.body;

      const updatePayload: any = {
        title: data.title,
        description: data.description,
        difficulty: data.difficulty,
        points: data.points != null ? Number(data.points) : undefined,
        timeLimitMs: data.timeLimitMs != null ? Number(data.timeLimitMs) : undefined,
        memoryLimitMb: data.memoryLimitMb != null ? Number(data.memoryLimitMb) : undefined,
        initialCode: data.initialCode,
        expectedOutput: data.expectedOutput,
        constraints: data.constraints,
        inputFormat: data.inputFormat,
        outputFormat: data.outputFormat,
        initialTimeComplexity: data.initialTimeComplexity,
        targetTimeComplexity: data.targetTimeComplexity,
        initialSpaceComplexity: data.initialSpaceComplexity,
        targetSpaceComplexity: data.targetSpaceComplexity,
        isPublished: data.isPublished,
      };

      if (data.allowedLanguages !== undefined) {
        updatePayload.allowedLanguages = parseAllowedLanguages(data.allowedLanguages).join(',');
      }
      if (data.starterCodes !== undefined) {
        updatePayload.starterCodes = data.starterCodes;
      }
      if (data.hints !== undefined) {
        updatePayload.hints = parseHintsConfig(data.hints);
      }
      if (data.optimizationConfig !== undefined) {
        updatePayload.optimizationConfig = data.optimizationConfig;
      }

      const updated = await prisma.$transaction(async (tx) => {
        if (Array.isArray(data.testCases)) {
          // Large tests were shown as a note, so restore their real content by ID
          const originals = new Map(
            (await tx.testCase.findMany({ where: { questionId: id } })).map((tc) => [tc.id, tc])
          );
          await tx.testCase.deleteMany({ where: { questionId: id } });
          const cleanCases = data.testCases
            .filter((tc: any) => tc && typeof tc.input === 'string' && typeof tc.expectedOutput === 'string')
            .map((tc: any) => ({
              questionId: id,
              input: tc.isLarge ? originals.get(tc.id)?.input ?? tc.input : tc.input,
              expectedOutput: tc.isLarge ? originals.get(tc.id)?.expectedOutput ?? tc.expectedOutput : tc.expectedOutput,
              isPublic: tc.isPublic ?? true,
              weight: Number(tc.weight) || 1,
              inputSize: tc.inputSize != null && tc.inputSize !== '' ? Number(tc.inputSize) : null,
              isPerformance: Boolean(tc.isPerformance),
            }));
          if (cleanCases.length > 0) {
            await tx.testCase.createMany({ data: cleanCases });
          }
        }

        return tx.question.update({
          where: { id },
          data: updatePayload,
          include: { options: true, testCases: true },
        });
      });

      invalidateContestCache();

      res.status(200).json({
        success: true,
        message: 'Question updated successfully',
        data: { question: updated },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Delete question
   */
  static async deleteQuestion(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const id = req.params.id as string;
      await prisma.question.delete({ where: { id } });
      invalidateContestCache();

      res.status(200).json({
        success: true,
        message: 'Question deleted successfully',
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Seed round questions from predefined templates (Round 1: 4 jumbled/debugging; Round 2: 3 optimization; Round 3: 3 scenarios)
   */
  static async seedRoundTemplate(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { roundNumber, clearExisting } = req.body;
      const num = parseInt(roundNumber as string);
      if (![1, 2, 3].includes(num)) {
        res.status(400).json({ success: false, message: 'Invalid round number. Must be 1, 2, or 3.' });
        return;
      }

      const round = await prisma.contestRound.findFirst({
        where: { roundNumber: num },
      });

      if (!round) {
        res.status(404).json({ success: false, message: `Round ${num} not found in database.` });
        return;
      }

      if (clearExisting) {
        // Delete existing questions for this round
        await prisma.question.deleteMany({
          where: { roundId: round.id },
        });
      }

      const { title, description, type } = ROUND_CONFIGS[num - 1];
      await prisma.contestRound.update({ where: { id: round.id }, data: { title, description, type } });

      const templates = getRoundTemplates(num);
      for (const [i, t] of templates.entries()) {
        await prisma.question.create({ data: questionCreateData(t, round.id, i + 1) });
      }
      const createdCount = templates.length;

      await prisma.auditLog.create({
        data: {
          actorId: req.user!.userId,
          actorEmail: req.user!.email,
          action: 'SEED_ROUND_TEMPLATE',
          entity: 'Round',
          entityId: round.id,
          metadata: JSON.stringify({ roundNumber: num, questionsCount: createdCount }),
        },
      });

      invalidateContestCache();

      res.status(200).json({
        success: true,
        message: `Successfully seeded ${createdCount} questions for Round ${num}.`,
        data: { roundId: round.id, roundNumber: num, createdCount },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Contest round start control
   */
  static async startRound(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { roundId, durationMinutes } = req.body;
      const now = new Date();
      const duration = durationMinutes || 45;
      const endTime = new Date(now.getTime() + duration * 60 * 1000);

      const round = await prisma.contestRound.update({
        where: { id: roundId },
        data: {
          status: RoundStatus.ACTIVE,
          startTime: now,
          endTime,
          durationMinutes: duration,
        },
      });

      await prisma.auditLog.create({
        data: {
          actorId: req.user!.userId,
          actorEmail: req.user!.email,
          action: 'START_ROUND',
          entity: 'ContestRound',
          entityId: round.id,
          metadata: JSON.stringify({ durationMinutes: duration, endTime }),
        },
      });

      invalidateContestCache();
      await TimerService.syncRoundStatuses({ force: true });

      logger.contest(`Admin started round ${round.roundNumber}`, 'AdminController', {
        roundId: round.id,
        duration,
        endTime,
      });

      res.status(200).json({
        success: true,
        message: `Round ${round.roundNumber} started successfully!`,
        data: { round },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Contest round end control
   */
  static async endRound(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { roundId } = req.body;

      const round = await prisma.$transaction(async (tx) => {
        const r = await tx.contestRound.update({
          where: { id: roundId },
          data: {
            status: RoundStatus.COMPLETED,
            endTime: new Date(),
          },
        });

        await tx.auditLog.create({
          data: {
            actorId: req.user!.userId,
            actorEmail: req.user!.email,
            action: 'MANUAL_END_ROUND',
            entity: 'ContestRound',
            entityId: roundId,
          },
        });

        return r;
      });

      invalidateContestCache();
      TimerService.announceRoundEnded(round);

      res.status(200).json({
        success: true,
        message: `Round ${round.roundNumber} closed. Submissions are now locked.`,
        data: { round },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Schedule start and end time for a specific round
   */
  static async scheduleRound(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { roundId, startTime, endTime } = req.body;
      if (!roundId || !startTime || !endTime) {
        res.status(400).json({
          success: false,
          message: 'roundId, startTime, and endTime are required',
          code: 'MISSING_FIELDS',
        });
        return;
      }

      const start = new Date(startTime);
      const end = new Date(endTime);

      if (isNaN(start.getTime()) || isNaN(end.getTime())) {
        res.status(400).json({
          success: false,
          message: 'Invalid start or end date/time format',
          code: 'INVALID_DATE',
        });
        return;
      }

      if (end.getTime() <= start.getTime()) {
        res.status(400).json({
          success: false,
          message: 'End time must be after start time',
          code: 'INVALID_DURATION',
        });
        return;
      }

      const durationMinutes = Math.max(1, Math.round((end.getTime() - start.getTime()) / (60 * 1000)));
      const now = Date.now();

      let status: RoundStatus = RoundStatus.UPCOMING;
      if (now >= start.getTime() && now <= end.getTime()) {
        status = RoundStatus.ACTIVE;
      } else if (now > end.getTime()) {
        status = RoundStatus.COMPLETED;
      }

      const round = await prisma.contestRound.update({
        where: { id: roundId },
        data: {
          startTime: start,
          endTime: end,
          durationMinutes,
          status,
        },
      });

      await prisma.auditLog.create({
        data: {
          actorId: req.user!.userId,
          actorEmail: req.user!.email,
          action: 'SCHEDULE_ROUND',
          entity: 'ContestRound',
          entityId: round.id,
          metadata: JSON.stringify({
            roundNumber: round.roundNumber,
            startTime: start,
            endTime: end,
            durationMinutes,
            status,
          }),
        },
      });

      // Synchronize all round statuses authoritatively across server
      invalidateContestCache();
      await TimerService.syncRoundStatuses({ force: true });

      const updatedRound = await prisma.contestRound.findUnique({ where: { id: roundId } });

      logger.contest(`Admin scheduled round ${round.roundNumber}`, 'AdminController', {
        roundId,
        start,
        end,
        durationMinutes,
        status: updatedRound?.status,
      });

      res.status(200).json({
        success: true,
        message: `Round ${round.roundNumber} scheduled (${durationMinutes} mins) - Status: ${updatedRound?.status}`,
        data: { round: updatedRound },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Schedule all rounds in sequence
   */
  static async scheduleAllRounds(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { rounds } = req.body;
      if (!Array.isArray(rounds) || rounds.length === 0) {
        res.status(400).json({
          success: false,
          message: 'rounds array is required',
          code: 'MISSING_FIELDS',
        });
        return;
      }

      const now = Date.now();
      const updatedRounds = [];

      for (const item of rounds) {
        const { roundId, startTime, endTime } = item;
        const start = new Date(startTime);
        const end = new Date(endTime);

        if (isNaN(start.getTime()) || isNaN(end.getTime()) || end.getTime() <= start.getTime()) {
          res.status(400).json({
            success: false,
            message: `Invalid schedule for round ${roundId}: end time must be after start time`,
            code: 'INVALID_SCHEDULE',
          });
          return;
        }

        const durationMinutes = Math.max(1, Math.round((end.getTime() - start.getTime()) / (60 * 1000)));
        let status: RoundStatus = RoundStatus.UPCOMING;
        if (now >= start.getTime() && now <= end.getTime()) {
          status = RoundStatus.ACTIVE;
        } else if (now > end.getTime()) {
          status = RoundStatus.COMPLETED;
        }

        const r = await prisma.contestRound.update({
          where: { id: roundId },
          data: {
            startTime: start,
            endTime: end,
            durationMinutes,
            status,
          },
        });
        updatedRounds.push(r);
      }

      invalidateContestCache();
      await TimerService.syncRoundStatuses({ force: true });

      res.status(200).json({
        success: true,
        message: `All ${updatedRounds.length} rounds scheduled successfully!`,
        data: { rounds: updatedRounds },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Run qualification engine
   */
  static async calculateQualification(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { contestId, cutoffCount, force } = req.body;
      const count = Number(cutoffCount) || 20;

      const rounds = await prisma.contestRound.findMany({
        where: { contestId, roundNumber: { in: [1, 2] } },
        select: { id: true },
      });
      const ungraded = await RoundCloserService.countUngraded(rounds.map((r) => r.id));
      if (ungraded > 0 && !force) {
        res.status(409).json({
          success: false,
          code: 'GRADING_IN_PROGRESS',
          message: `${ungraded} answer(s) from Rounds 1 and 2 are still being graded. Wait a little and try again.`,
        });
        return;
      }

      const result = await QualificationService.calculateQualification(
        contestId,
        count,
        req.user!.email
      );
      invalidateContestCache();

      res.status(200).json({
        success: true,
        message: `Qualification successfully computed for Top ${count}!`,
        data: result,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Anti-cheating violation logs
   */
  static async getViolations(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { type, severity, reviewed, contestId, roundId, search } = req.query;

      const where: any = {};
      if (type) where.type = type;
      if (severity) where.severity = severity;
      if (reviewed !== undefined && reviewed !== '') {
        where.reviewed = reviewed === 'true';
      }
      if (contestId) where.contestId = contestId;
      if (roundId) where.roundId = roundId;
      if (search) {
        where.OR = [
          { user: { email: { contains: search as string, mode: 'insensitive' } } },
          { user: { profile: { fullName: { contains: search as string, mode: 'insensitive' } } } },
          { user: { profile: { participantId: { contains: search as string, mode: 'insensitive' } } } },
        ];
      }

      const violations = await prisma.violation.findMany({
        where,
        include: {
          user: {
            select: {
              email: true,
              profile: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
      });

      res.status(200).json({
        success: true,
        data: { violations },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Review violation
   */
  static async reviewViolation(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const id = req.params.id as string;
      const { adminNote, reviewed } = req.body;

      const violation = await prisma.violation.update({
        where: { id },
        data: {
          reviewed: reviewed ?? true,
          adminNote,
        },
      });

      res.status(200).json({
        success: true,
        message: 'Violation status updated',
        data: { violation },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Contest settings management
   */
  static async getSettings(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const settings = await prisma.contestSetting.findMany({ where: { key: { not: SNAPSHOT_KEY } } });
      res.status(200).json({
        success: true,
        data: { settings },
      });
    } catch (err) {
      next(err);
    }
  }

  static async updateSettings(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { settings } = req.body; // Array of { key, value }

      const freeze = settings.find((item: any) => item.key === FROZEN_KEY);
      if (freeze) {
        const wasFrozen = await LeaderboardFreezeService.isFrozen();
        if (freeze.value === 'true' && !wasFrozen) {
          const contest = await prisma.contest.findFirst({
            where: { status: { in: ['ACTIVE', 'COMPLETED', 'UPCOMING'] } },
            select: { id: true },
          });
          if (contest) await LeaderboardFreezeService.capture(contest.id);
        } else if (freeze.value !== 'true') {
          await LeaderboardFreezeService.clear();
        }
      }

      for (const item of settings) {
        if (item.key === SNAPSHOT_KEY) continue;
        await prisma.contestSetting.upsert({
          where: { key: item.key },
          update: { value: item.value },
          create: { key: item.key, value: item.value },
        });
      }

      res.status(200).json({
        success: true,
        message: 'Settings updated successfully',
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Admin submissions list with filters
   */
  static async getSubmissions(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { status, questionId, roundId, search, page = '1', limit = '25' } = req.query;
      const skip = (parseInt(page as string) - 1) * parseInt(limit as string);

      const where: any = {};
      if (status) where.status = status as any;
      if (questionId) where.questionId = questionId as string;
      if (roundId) where.question = { roundId: roundId as string };
      if (search) {
        where.OR = [
          { user: { email: { contains: search as string, mode: 'insensitive' } } },
          { user: { profile: { fullName: { contains: search as string, mode: 'insensitive' } } } },
          { question: { title: { contains: search as string, mode: 'insensitive' } } },
        ];
      }

      const [submissions, total] = await Promise.all([
        prisma.submission.findMany({
          where,
          include: {
            user: {
              select: {
                id: true,
                email: true,
                profile: { select: { fullName: true, participantId: true } },
              },
            },
            question: {
              select: {
                id: true,
                title: true,
                points: true,
                type: true,
                round: { select: { roundNumber: true, title: true } },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          skip,
          take: parseInt(limit as string),
        }),
        prisma.submission.count({ where }),
      ]);

      res.status(200).json({
        success: true,
        data: {
          submissions,
          pagination: {
            total,
            page: parseInt(page as string),
            limit: parseInt(limit as string),
            totalPages: Math.ceil(total / parseInt(limit as string)),
          },
        },
      });
    } catch (err) {
      next(err);
    }
  }
}

