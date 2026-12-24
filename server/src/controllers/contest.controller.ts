import { Response, NextFunction } from 'express';
import { prisma } from '../config/db.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { TimerService } from '../services/timer.service.js';
import { QualificationService } from '../services/qualification.service.js';
import { ContestService } from '../services/contest.service.js';
import { FullscreenTimerService } from '../services/fullscreenTimer.service.js';
import { orderQuestionsByIds } from '../utils/questionOrder.js';
import { contestMetaCache, getContestCacheTtlMs } from '../utils/cache.js';
import {
  extractStarterCodes,
  normalizeLanguage,
  parseAllowedLanguages,
  parseHintsConfig,
} from '../utils/optimizationLanguages.js';
import { z } from 'zod';

const saveCodeSchema = z.object({
  code: z.string().nullable().optional(),
  language: z.string().nullable().optional(),
  selectedOptionId: z.string().nullable().optional(),
  markedForReview: z.boolean().nullable().optional(),
});

export class ContestController {
  /**
   * Get currently active or upcoming contest
   */
  static async getCurrentContest(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      // 1. Authoritatively synchronize round statuses with server clock (throttled, non-broadcasting)
      await TimerService.syncRoundStatuses();

      const cacheTtl = getContestCacheTtlMs();
      let contest: any = cacheTtl > 0 ? contestMetaCache.get('active_contest_meta') : undefined;
      if (!contest) {
        contest = await prisma.contest.findFirst({
          where: {
            status: { in: ['UPCOMING', 'ACTIVE', 'COMPLETED'] },
          },
          include: {
            rounds: {
              orderBy: { roundNumber: 'asc' },
              select: {
                id: true,
                roundNumber: true,
                title: true,
                description: true,
                type: true,
                durationMinutes: true,
                status: true,
                startTime: true,
                endTime: true,
              },
            },
          },
        });
        if (contest && cacheTtl > 0) {
          contestMetaCache.set('active_contest_meta', contest, cacheTtl);
        }
      }

      if (!contest) {
        res.status(404).json({ success: false, message: 'No contest found', code: 'NOT_FOUND' });
        return;
      }

      // Check participant qualification status and round progress in parallel
      let userQualification: any = null;
      const participantProgressMap = new Map<string, any>();
      if (req.user) {
        const [access, userScore, progressList] = await Promise.all([
          QualificationService.canUserAccessRound(
            3,
            contest.id,
            req.user.userId,
            req.user.role
          ),
          prisma.score.findFirst({
            where: {
              contestId: contest.id,
              userId: req.user.userId,
            },
          }),
          prisma.participantRoundProgress.findMany({
            where: { userId: req.user.userId },
            select: { roundId: true, status: true },
          }),
        ]);

        userQualification = {
          isQualified: userScore?.isQualified ?? false,
          canAccessRound3: access.allowed,
          reason: access.reason || null,
          cutoff: access.cutoff || contest.qualificationCutoff || 20,
        };

        for (const p of progressList) {
          participantProgressMap.set(p.roundId, p);
        }
      }

      // Compute server remaining seconds and arena status for each round
      const roundsWithTime = contest.rounds.map((r: any) => {
        const prog = participantProgressMap.get(r.id);
        const isLocked = prog?.status === 'SUBMITTED' || prog?.status === 'LOCKED';
        const isArenaOpen = r.status === 'ACTIVE' && !isLocked && (
          r.roundNumber !== 3 || req.user?.role === 'ADMIN' || userQualification?.canAccessRound3
        );

        return {
          ...r,
          remainingSeconds: TimerService.getRemainingSeconds(r.endTime),
          isArenaOpen: Boolean(isArenaOpen),
          isFinalized: Boolean(isLocked),
          isLocked: Boolean(isLocked),
          participantStatus: prog?.status || 'NOT_STARTED',
        };
      });

      res.status(200).json({
        success: true,
        data: {
          contest: {
            ...contest,
            rounds: roundsWithTime,
          },
          userQualification,
          serverTime: new Date().toISOString(),
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Get round details and questions list (public view for participants)
   */
  static async getRound(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const id = req.params.id as string;
      const userId = req.user?.userId;

      // 1. Authoritatively synchronize round statuses with server clock (throttled, non-broadcasting)
      await TimerService.syncRoundStatuses();

      const cacheTtl = getContestCacheTtlMs();
      const roundCacheKey = `round_meta:${id}`;
      let round = cacheTtl > 0 ? contestMetaCache.get(roundCacheKey) : undefined;
      if (!round) {
        round = await prisma.contestRound.findUnique({
          where: { id },
          include: {
            questions: {
              where: { isPublished: true },
              orderBy: { orderNumber: 'asc' },
              select: {
                id: true,
                roundId: true,
                orderNumber: true,
                title: true,
                description: true,
                type: true,
                difficulty: true,
                points: true,
                timeLimitMs: true,
                memoryLimitMb: true,
                initialCode: true,
                expectedOutput: true,
                constraints: true,
                inputFormat: true,
                outputFormat: true,
                initialTimeComplexity: true,
                targetTimeComplexity: true,
                initialSpaceComplexity: true,
                targetSpaceComplexity: true,
                starterCodes: true,
                hints: true,
                optimizationConfig: true,
                allowedLanguages: true,
                options: {
                  orderBy: { orderNumber: 'asc' },
                  select: {
                    id: true,
                    text: true,
                    orderNumber: true,
                    // Do NOT expose isCorrect or explanation to participants!
                  },
                },
                testCases: {
                  where: { isPublic: true }, // Only sample test cases!
                  select: {
                    id: true,
                    input: true,
                    expectedOutput: true,
                    isPublic: true,
                    weight: true,
                  },
                },
              },
            },
          },
        });
        if (round && cacheTtl > 0) {
          contestMetaCache.set(roundCacheKey, round, cacheTtl);
        }
      }

      if (!round) {
        res.status(404).json({ success: false, message: 'Round not found', code: 'NOT_FOUND' });
        return;
      }

      // 2. Strict status check and per-user randomized question ordering for non-admin participants
      let participantQuestionOrder: string[] | null = null;
      let strikesSince: { createdAt?: { gt: Date } } = {};
      if (req.user?.role !== 'ADMIN') {
        if (round.status === 'UPCOMING') {
          res.status(403).json({
            success: false,
            code: 'ROUND_NOT_STARTED',
            message: `Round ${round.roundNumber} has not started yet. Scheduled to begin at ${round.startTime ? new Date(round.startTime).toLocaleTimeString() : 'scheduled time'}.`,
            startTime: round.startTime,
          });
          return;
        }

        if (round.status === 'COMPLETED') {
          res.status(403).json({
            success: false,
            code: 'ROUND_COMPLETED',
            message: `Round ${round.roundNumber} has concluded. Submissions and arena access are now closed.`,
            endTime: round.endTime,
          });
          return;
        }

        // PERMANENT SUBMISSION LOCK: Check if participant already submitted this round
        const progress = await prisma.participantRoundProgress.findUnique({
          where: {
            userId_roundId: {
              userId: userId!,
              roundId: round.id,
            },
          },
        });

        if (progress?.strikesResetAt) strikesSince = { createdAt: { gt: progress.strikesResetAt } };

        if (progress?.status === 'SUBMITTED' || progress?.status === 'LOCKED') {
          const fullscreenExitCount = await prisma.violation.count({
            where: {
              userId: userId!,
              roundId: round.id,
              type: 'FULLSCREEN_EXIT',
            },
          });

          res.status(403).json({
            success: false,
            code: 'ROUND_LOCKED',
            message:
              fullscreenExitCount >= 3
                ? 'Your round has been automatically submitted and locked.'
                : 'This round has already been submitted and is locked.',
            isLocked: true,
            isFinalized: true,
            status: 'SUBMITTED',
            fullscreenExitCount,
          });
          return;
        }

        // 3. Strict Round 3 Qualification Check
        if (round.roundNumber === 3) {
          const access = await QualificationService.canUserAccessRound(
            3,
            round.contestId,
            userId!,
            req.user?.role
          );

          if (!access.allowed) {
            res.status(403).json({
              success: false,
              code: 'NOT_QUALIFIED',
              message: access.reason || 'Access Denied: You did not qualify for Round 3 (Grand Finale).',
              cutoff: access.cutoff,
            });
            return;
          }
        }

        // Assign or restore stable per-participant, per-round randomized question order
        const eligibleQuestionIds = (round.questions as any[]).map((q) => q.id);
        participantQuestionOrder = await ContestService.getOrAssignParticipantQuestionOrder(
          userId!,
          round.id,
          eligibleQuestionIds,
          progress
        );
      }

      // Fetch saved codes/answers, multi-language drafts, hint usages, question submissions, and violation counts in parallel
      const [savedCodes, languageDrafts, hintUsages, roundSubmissions, fullscreenExitCount, tabSwitchCount] = await Promise.all([
        prisma.savedCode.findMany({
          where: {
            question: { roundId: round.id },
            userId: userId!,
          },
          orderBy: { updatedAt: 'desc' },
        }),
        userId
          ? prisma.questionLanguageDraft.findMany({
              where: {
                userId,
                question: { roundId: round.id },
              },
            })
          : Promise.resolve([]),
        userId
          ? prisma.questionHintUsage.findMany({
              where: {
                userId,
                question: { roundId: round.id },
              },
              orderBy: { hintOrder: 'asc' },
            })
          : Promise.resolve([]),
        userId
          ? prisma.submission.findMany({
              where: {
                userId,
                roundId: round.id,
              },
              select: { questionId: true, language: true, createdAt: true },
              orderBy: { createdAt: 'desc' },
            })
          : Promise.resolve([]),
        userId
          ? prisma.violation.count({
              where: {
                userId,
                roundId: round.id,
                type: 'FULLSCREEN_EXIT',
                ...strikesSince,
              },
            })
          : Promise.resolve(0),
        userId
          ? prisma.violation.count({
              where: {
                userId,
                roundId: round.id,
                type: 'TAB_SWITCH',
                ...strikesSince,
              },
            })
          : Promise.resolve(0),
      ]);

      const savedMap = new Map();
      for (const s of savedCodes) {
        if (!savedMap.has(s.questionId)) {
          savedMap.set(s.questionId, s);
        }
      }

      const draftsByQuestion = new Map<string, Record<string, string>>();
      for (const d of languageDrafts) {
        const existing = draftsByQuestion.get(d.questionId) || {};
        existing[d.language] = d.code;
        draftsByQuestion.set(d.questionId, existing);
      }

      const hintsByQuestion = new Map<string, Map<number, number>>();
      for (const h of hintUsages) {
        const map = hintsByQuestion.get(h.questionId) || new Map<number, number>();
        map.set(h.hintOrder, h.penaltyApplied);
        hintsByQuestion.set(h.questionId, map);
      }

      const submittedByQuestion = new Map<string, { language: string }>();
      for (const sub of roundSubmissions) {
        if (!submittedByQuestion.has(sub.questionId)) {
          submittedByQuestion.set(sub.questionId, { language: sub.language });
        }
      }

      const isAdmin = req.user?.role === 'ADMIN';

      // Attach saved states
      const rawQuestionsWithState = (round.questions as any[]).map((q: any) => {
        const saved = savedMap.get(q.id);
        const allowedLanguageList = parseAllowedLanguages(q.allowedLanguages);
        const scopedStarterCodes = extractStarterCodes(q.starterCodes, q.initialCode, allowedLanguageList);
        const qDrafts = draftsByQuestion.get(q.id) || {};
        const qHintMap = hintsByQuestion.get(q.id) || new Map<number, number>();
        const parsedHints = parseHintsConfig(q.hints);
        const qSubmission = submittedByQuestion.get(q.id);
        const isOptimization = q.type === 'OPTIMIZATION';
        const isQuestionSubmitted = Boolean(isOptimization && qSubmission);

        const participantHints = parsedHints.map((h) => {
          const unlocked = isAdmin || qHintMap.has(h.order);
          return {
            order: h.order,
            penalty: h.penalty,
            unlocked,
            text: unlocked ? h.text : null,
          };
        });

        let totalHintPenalty = 0;
        for (const penaltyApplied of qHintMap.values()) {
          totalHintPenalty += penaltyApplied;
        }

        // For non-admin participants, NEVER expose expectedOutput on coding/debugging/jumbled/optimization questions or Rounds 1 & 2
        const isSolutionExposedType =
          round.roundNumber === 1 ||
          round.roundNumber === 2 ||
          q.type === 'DEBUGGING' ||
          q.type === 'JUMBLED' ||
          q.type === 'CODING' ||
          q.type === 'OPTIMIZATION';
        const expectedOutput = (!isAdmin && isSolutionExposedType) ? undefined : q.expectedOutput;

        return {
          ...q,
          expectedOutput,
          allowedLanguageList,
          starterCodes: scopedStarterCodes,
          languageDrafts: qDrafts,
          hints: participantHints,
          totalHintPenalty,
          isQuestionSubmitted,
          submittedLanguage: isQuestionSubmitted ? qSubmission?.language || null : null,
          currentLock: null,
          savedState: saved || null,
        };
      });

      const questionsWithState = participantQuestionOrder
        ? orderQuestionsByIds(rawQuestionsWithState, participantQuestionOrder)
        : rawQuestionsWithState;

      const activeCountdown = userId
        ? FullscreenTimerService.getActiveCountdown(userId, round.id)
        : null;
      const activeTimedCountdown = userId
        ? FullscreenTimerService.getAnyActiveCountdown(userId, round.id)
        : null;

      res.status(200).json({
        success: true,
        data: {
          round: {
            ...round,
            isFinalized: false,
            isLocked: false,
            remainingSeconds: TimerService.getRemainingSeconds(round.endTime),
            fullscreenExitCount,
            tabSwitchCount,
            activeFullscreenCountdown: activeCountdown?.active ? activeCountdown : null,
            activeTimedCountdown: activeTimedCountdown?.active ? activeTimedCountdown : null,
            questions: questionsWithState,
          },
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Autosave code, selected option, or marked for review state
   */
  static async saveState(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const questionId = req.params.id as string;
      const userId = req.user!.userId;

      const cacheTtl = getContestCacheTtlMs();
      const qCacheKey = `q_meta:${questionId}`;
      let question = cacheTtl > 0 ? contestMetaCache.get(qCacheKey) : undefined;
      if (!question) {
        question = await prisma.question.findUnique({
          where: { id: questionId },
          select: { id: true, roundId: true, type: true, allowedLanguages: true },
        });
        if (question && cacheTtl > 0) {
          contestMetaCache.set(qCacheKey, question, cacheTtl);
        }
      }

      if (!question) {
        res.status(404).json({ success: false, message: 'Question not found', code: 'NOT_FOUND' });
        return;
      }

      // Block draft saving if round or optimization question has already been submitted
      if (req.user?.role !== 'ADMIN') {
        const [progress, existingOptSubmission] = await Promise.all([
          prisma.participantRoundProgress.findUnique({
            where: {
              userId_roundId: {
                userId,
                roundId: question.roundId,
              },
            },
          }),
          question.type === 'OPTIMIZATION'
            ? prisma.submission.findFirst({
                where: { userId, questionId },
                select: { id: true },
              })
            : Promise.resolve(null),
        ]);

        if (progress?.status === 'SUBMITTED' || progress?.status === 'LOCKED') {
          res.status(403).json({
            success: false,
            code: 'ROUND_LOCKED',
            message: 'This round has already been submitted and is locked.',
          });
          return;
        }

        if (existingOptSubmission) {
          res.status(403).json({
            success: false,
            code: 'QUESTION_LOCKED',
            message: 'This question has already been submitted and is locked.',
          });
          return;
        }
      }

      if (req.user?.role !== 'ADMIN') {
        await TimerService.assertDraftsOpen(question.roundId);
      }

      const validated = saveCodeSchema.parse(req.body);
      const markedForReview = validated.markedForReview != null ? Boolean(validated.markedForReview) : undefined;

      let persistedLanguage = validated.language ?? undefined;
      if (question.type === 'OPTIMIZATION' && validated.language) {
        const allowed = parseAllowedLanguages(question.allowedLanguages);
        const normLang = normalizeLanguage(validated.language);
        if (!normLang || !allowed.includes(normLang)) {
          res.status(400).json({
            success: false,
            code: 'LANGUAGE_NOT_ALLOWED',
            message: `Language "${validated.language}" is not enabled for this optimization question.`,
          });
          return;
        }
        persistedLanguage = normLang;
      } else if (validated.language) {
        persistedLanguage = normalizeLanguage(validated.language) || validated.language;
      }

      const [saved] = await Promise.all([
        prisma.savedCode.upsert({
          where: {
            userId_questionId: {
              userId,
              questionId,
            },
          },
          update: {
            code: validated.code,
            language: persistedLanguage,
            selectedOptionId: validated.selectedOptionId,
            markedForReview,
          },
          create: {
            questionId,
            userId,
            code: validated.code,
            language: persistedLanguage,
            selectedOptionId: validated.selectedOptionId,
            markedForReview: markedForReview ?? false,
          },
        }),
        persistedLanguage && typeof validated.code === 'string'
          ? prisma.questionLanguageDraft.upsert({
              where: {
                userId_questionId_language: {
                  userId,
                  questionId,
                  language: persistedLanguage,
                },
              },
              update: { code: validated.code },
              create: {
                userId,
                questionId,
                language: persistedLanguage,
                code: validated.code,
              },
            })
          : Promise.resolve(null),
      ]);

      res.status(200).json({
        success: true,
        message: 'Saved successfully',
        data: { saved },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Sequentially unlock a hint for a Round 2 optimization question (idempotent, language-independent)
   */
  static async unlockHint(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const questionId = req.params.id as string;
      const orderNum = parseInt(req.params.order as string, 10);
      const userId = req.user!.userId;

      if (!Number.isInteger(orderNum) || orderNum < 1 || orderNum > 3) {
        res.status(400).json({
          success: false,
          code: 'INVALID_HINT_ORDER',
          message: 'Hint order must be 1, 2, or 3.',
        });
        return;
      }

      const question = await prisma.question.findUnique({
        where: { id: questionId },
        select: { id: true, roundId: true, type: true, hints: true },
      });

      if (!question) {
        res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Question not found' });
        return;
      }

      const parsedHints = parseHintsConfig(question.hints);
      const targetHint = parsedHints.find((h) => h.order === orderNum);
      if (!targetHint) {
        res.status(404).json({
          success: false,
          code: 'HINT_NOT_FOUND',
          message: `Hint ${orderNum} is not configured for this question.`,
        });
        return;
      }

      if (req.user?.role !== 'ADMIN') {
        const [progress, existingSub] = await Promise.all([
          prisma.participantRoundProgress.findUnique({
            where: { userId_roundId: { userId, roundId: question.roundId } },
          }),
          question.type === 'OPTIMIZATION'
            ? prisma.submission.findFirst({ where: { userId, questionId }, select: { id: true } })
            : Promise.resolve(null),
        ]);

        if (progress?.status === 'SUBMITTED' || progress?.status === 'LOCKED') {
          res.status(403).json({
            success: false,
            code: 'ROUND_LOCKED',
            message: 'This round has already been submitted and is locked.',
          });
          return;
        }

        if (existingSub) {
          res.status(403).json({
            success: false,
            code: 'QUESTION_LOCKED',
            message: 'This question has already been submitted and is locked.',
          });
          return;
        }

        await TimerService.assertRoundActive(question.roundId);
      }

      const existingUsages = await prisma.questionHintUsage.findMany({
        where: { userId, questionId },
        orderBy: { hintOrder: 'asc' },
      });

      const alreadyUnlocked = existingUsages.find((u) => u.hintOrder === orderNum);
      if (!alreadyUnlocked) {
        // Verify all configured prior hints are already unlocked sequentially
        const requiredPriorOrders = parsedHints
          .filter((h) => h.order < orderNum)
          .map((h) => h.order);
        const unlockedOrders = new Set(existingUsages.map((u) => u.hintOrder));
        const missingPrior = requiredPriorOrders.find((ord) => !unlockedOrders.has(ord));

        if (missingPrior !== undefined) {
          res.status(400).json({
            success: false,
            code: 'HINT_SEQUENCE_REQUIRED',
            message: `Please unlock Hint ${missingPrior} before unlocking Hint ${orderNum}.`,
          });
          return;
        }

        try {
          await prisma.questionHintUsage.create({
            data: {
              userId,
              questionId,
              hintOrder: orderNum,
              penaltyApplied: targetHint.penalty,
            },
          });

          await prisma.auditLog.create({
            data: {
              actorId: userId,
              actorEmail: req.user!.email,
              action: 'HINT_UNLOCKED',
              entity: 'Question',
              entityId: questionId,
              metadata: JSON.stringify({
                hintOrder: orderNum,
                penaltyApplied: targetHint.penalty,
              }),
            },
          });
        } catch (err: any) {
          // Ignore P2002 unique constraint race cleanly so double-click cannot fail or double-charge
          if (err?.code !== 'P2002') {
            throw err;
          }
        }
      }

      const allUsages = await prisma.questionHintUsage.findMany({
        where: { userId, questionId },
      });
      const totalPenalty = allUsages.reduce((acc, u) => acc + u.penaltyApplied, 0);

      res.status(200).json({
        success: true,
        message: alreadyUnlocked ? `Hint ${orderNum} loaded` : `Hint ${orderNum} unlocked`,
        data: {
          hint: {
            order: targetHint.order,
            text: targetHint.text,
            penalty: targetHint.penalty,
            unlocked: true,
          },
          totalHintPenalty: totalPenalty,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Finalize round submission for the participant
   */
  static async finalizeRound(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const roundId = req.params.id as string;
      const userId = req.user!.userId;

      const round = await prisma.contestRound.findUnique({
        where: { id: roundId },
      });

      if (!round) {
        res.status(404).json({ success: false, message: 'Round not found', code: 'NOT_FOUND' });
        return;
      }

      if (req.user?.role !== 'ADMIN') {
        const progress = await prisma.participantRoundProgress.findUnique({
          where: { userId_roundId: { userId, roundId } },
        });
        if (progress?.status === 'SUBMITTED' || progress?.status === 'LOCKED') {
          res.status(409).json({
            success: false,
            code: 'ROUND_ALREADY_SUBMITTED',
            message: 'This round has already been submitted and is locked.',
          });
          return;
        }
        // Too late to submit by hand; whatever was saved in time is graded automatically
        await TimerService.assertRoundActive(roundId);

        const result = await ContestService.finalizeParticipantRound(
          userId,
          roundId,
          round.contestId,
          'MANUAL_FINAL_SUBMISSION',
          req.user!.email
        );

        if (result.alreadySubmitted) {
          res.status(409).json({
            success: false,
            code: 'ROUND_ALREADY_SUBMITTED',
            message: 'This round has already been submitted and is locked.',
          });
          return;
        }
      } else {
        await prisma.auditLog.create({
          data: {
            actorId: userId,
            actorEmail: req.user!.email,
            action: 'FINAL_ROUND_SUBMISSION',
            entity: 'ContestRound',
            entityId: roundId,
            metadata: JSON.stringify({ userId, finalizedAt: new Date() }),
          },
        });
      }

      res.status(200).json({
        success: true,
        message: 'Round submitted successfully. This round is now locked and cannot be reopened.',
        data: {
          status: 'SUBMITTED',
          isLocked: true,
        },
      });
    } catch (err) {
      next(err);
    }
  }
}
