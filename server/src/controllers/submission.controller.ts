import { Response, NextFunction } from 'express';
import { prisma } from '../config/db.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { TimerService } from '../services/timer.service.js';
import { weightedScore } from '../services/contest.service.js';
import { isUnmodifiedStarter } from '../utils/starterCode.js';
import { executionQueueService } from '../services/execution/executionQueue.service.js';
import { ScoringService } from '../services/scoring.service.js';
import { QualificationService } from '../services/qualification.service.js';
import {
  OptimizationEvaluatorService,
  OptimizationStatus,
} from '../services/optimizationEvaluator.service.js';
import { normalizeLanguage, parseAllowedLanguages } from '../utils/optimizationLanguages.js';
import { contestMetaCache, getContestCacheTtlMs } from '../utils/cache.js';
import { z } from 'zod';
import { logger } from '../utils/logger.js';

const submissionLocks = new Map<string, Promise<void>>();

async function withQuestionSubmissionLock<T>(
  userId: string,
  questionId: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = `${userId}:${questionId}`;
  const prev = submissionLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  submissionLocks.set(key, prev.then(() => current, () => current));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (submissionLocks.get(key) === current) {
      submissionLocks.delete(key);
    }
  }
}

const runCodeSchema = z.object({
  language: z.string().min(1),
  code: z.string().min(1),
});

const submitSchema = z.object({
  language: z.string().optional(),
  code: z.string().optional(),
  selectedOptionId: z.string().optional(),
});

function judge(
  req: AuthenticatedRequest,
  question: any,
  mode: 'RUN' | 'SUBMIT',
  language: string,
  code: string
) {
  return executionQueueService.runAndWait({
    userId: req.user!.userId,
    userRole: req.user!.role,
    questionId: question.id,
    roundId: question.roundId,
    mode,
    language,
    code,
    testCases: question.testCases,
    timeLimitMs: question.timeLimitMs,
    memoryLimitMb: question.memoryLimitMb,
  });
}

/** Question with every test case. Cached briefly: the large tests are megabytes per question. */
async function loadFullQuestion(questionId: string): Promise<any> {
  const ttl = getContestCacheTtlMs();
  const key = `q_full:${questionId}`;
  const cached = ttl > 0 ? contestMetaCache.get(key) : undefined;
  if (cached) return cached;
  const question = await prisma.question.findUnique({
    where: { id: questionId },
    include: { round: true, options: true, testCases: true },
  });
  if (question && ttl > 0) contestMetaCache.set(key, question, ttl);
  return question;
}

const STARTER_UNCHANGED = {
  success: false,
  code: 'STARTER_UNCHANGED',
  message: 'This is still the original starter code. Change it before you submit.',
};

export class SubmissionController {
  /**
   * Non-blocking asynchronous Run Code endpoint (returns 202 Accepted immediately with jobId & queue position)
   */
  static async runCodeAsync(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const questionId = req.params.id as string;
      const userId = req.user!.userId;
      const validated = runCodeSchema.parse(req.body);

      const question: any = await prisma.question.findUnique({
        where: { id: questionId },
        include: {
          round: true,
          testCases: true,
        },
      });

      if (!question) {
        res.status(404).json({ success: false, message: 'Question not found', code: 'NOT_FOUND' });
        return;
      }

      const effectiveTestCases =
        question.type === 'OPTIMIZATION'
          ? question.testCases
          : (question.testCases || []).filter((tc: any) => tc.isPublic);

      if (req.user?.role !== 'ADMIN') {
        const [progress, existingOptSub] = await Promise.all([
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

        await TimerService.assertRoundActive(question.roundId);

        if (existingOptSub) {
          res.status(403).json({
            success: false,
            code: 'QUESTION_LOCKED',
            message: 'This question has already been submitted and is locked.',
          });
          return;
        }

        if (question.round.roundNumber === 3) {
          const access = await QualificationService.canUserAccessRound(
            3,
            question.round.contestId,
            userId,
            req.user?.role
          );
          if (!access.allowed) {
            res.status(403).json({
              success: false,
              code: 'NOT_QUALIFIED',
              message: access.reason || 'Access Denied: You did not qualify for Round 3 (Grand Finale).',
            });
            return;
          }
        }
      }

      let execLanguage = validated.language;
      if (question.type === 'OPTIMIZATION') {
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
        execLanguage = normLang;
      }

      const { job, deduplicated } = executionQueueService.enqueue(
        {
          userId,
          userRole: req.user?.role || 'PARTICIPANT',
          questionId,
          roundId: question.roundId,
          mode: 'RUN',
          language: execLanguage,
          code: validated.code,
          testCases: effectiveTestCases,
          timeLimitMs: question.timeLimitMs,
          memoryLimitMb: question.memoryLimitMb,
        },
        async (_rec, _payload, result) => {
          const publicTests = result.testResults.filter((t) => t.isPublic);
          if (question.type !== 'OPTIMIZATION') {
            return {
              ...result,
              testResults: publicTests,
            };
          }
          const inputSizes = new Map<string, number | null>(
            (question.testCases || []).map((tc: any) => [tc.id, tc.inputSize ?? null])
          );
          const evaluated = OptimizationEvaluatorService.evaluate({
            execution: result,
            testCases: question.testCases,
            inputSizes,
            language: execLanguage,
            maxPoints: question.points,
            timeLimitMs: question.timeLimitMs,
            memoryLimitMb: question.memoryLimitMb,
            totalHintPenalty: 0,
            unlockedHintsCount: 0,
            optimizationConfig: question.optimizationConfig,
            initialTimeComplexity: question.initialTimeComplexity,
            targetTimeComplexity: question.targetTimeComplexity,
          });
          return {
            ...result,
            overallStatus: evaluated.optimizationSatisfied ? result.overallStatus : evaluated.status,
            optimizationStatus: evaluated.optimizationStatus,
            optimizationSatisfied: evaluated.optimizationSatisfied,
            optimizationMessage: evaluated.optimizationMessage,
            testResults: publicTests,
          };
        }
      );

      res.status(202).json({
        success: true,
        data: {
          ...job,
          deduplicated,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Non-blocking asynchronous Submit Solution endpoint (returns 202 Accepted immediately; persists & scores on completion)
   */
  static async submitSolutionAsync(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const questionId = req.params.id as string;
      const userId = req.user!.userId;
      const validated = submitSchema.parse(req.body);

      const question: any = await loadFullQuestion(questionId);

      if (!question) {
        res.status(404).json({ success: false, message: 'Question not found', code: 'NOT_FOUND' });
        return;
      }

      // Synchronous fast path for MCQ / Output Prediction (no compiler worker needed)
      if (question.type === 'MCQ' || question.type === 'OUTPUT_PREDICTION') {
        return SubmissionController.submitSolution(req, res, next);
      }

      if (!validated.code || !validated.code.trim()) {
        res.status(400).json({ success: false, message: 'Code is required', code: 'CODE_REQUIRED' });
        return;
      }

      if (req.user?.role !== 'ADMIN' && isUnmodifiedStarter(question, validated.language, validated.code)) {
        res.status(400).json(STARTER_UNCHANGED);
        return;
      }

      if (req.user?.role !== 'ADMIN') {
        const [progress, existingOptSub] = await Promise.all([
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

        await TimerService.assertRoundActive(question.roundId);

        if (existingOptSub) {
          res.status(409).json({
            success: false,
            code: 'QUESTION_ALREADY_SUBMITTED',
            message: 'Final submission already recorded for this question. Code and language are locked.',
          });
          return;
        }

        if (question.round.roundNumber === 3) {
          const access = await QualificationService.canUserAccessRound(
            3,
            question.round.contestId,
            userId,
            req.user?.role
          );
          if (!access.allowed) {
            res.status(403).json({
              success: false,
              code: 'NOT_QUALIFIED',
              message: access.reason || 'Access Denied: You did not qualify for Round 3 (Grand Finale).',
            });
            return;
          }
        }
      }

      let submissionLanguage = validated.language || 'python';
      if (question.type === 'OPTIMIZATION') {
        const allowed = parseAllowedLanguages(question.allowedLanguages);
        const normLang = normalizeLanguage(validated.language);
        if (!normLang || !allowed.includes(normLang)) {
          res.status(400).json({
            success: false,
            code: 'LANGUAGE_NOT_ALLOWED',
            message: `Language "${validated.language || ''}" is not enabled for this optimization question.`,
          });
          return;
        }
        submissionLanguage = normLang;

        // Immediately persist latest draft so code is never lost on refresh/queue delay
        await Promise.all([
          prisma.savedCode.upsert({
            where: { userId_questionId: { userId, questionId } },
            update: { code: validated.code, language: normLang },
            create: { questionId, userId, code: validated.code, language: normLang },
          }),
          prisma.questionLanguageDraft.upsert({
            where: { userId_questionId_language: { userId, questionId, language: normLang } },
            update: { code: validated.code },
            create: { userId, questionId, language: normLang, code: validated.code },
          }),
        ]);
      }

      const isAdmin = req.user?.role === 'ADMIN';
      const { job, deduplicated } = executionQueueService.enqueue(
        {
          userId,
          userRole: req.user?.role || 'PARTICIPANT',
          questionId,
          roundId: question.roundId,
          mode: 'SUBMIT',
          language: submissionLanguage,
          code: validated.code,
          testCases: question.testCases,
          timeLimitMs: question.timeLimitMs,
          memoryLimitMb: question.memoryLimitMb,
        },
        async (_rec, payload, execution) => {
          return withQuestionSubmissionLock(userId, questionId, async () => {
            if (question.type === 'OPTIMIZATION' && !isAdmin) {
              const dup = await prisma.submission.findFirst({
                where: { userId, questionId },
                select: { id: true },
              });
              if (dup) {
                return {
                  submissionId: dup.id,
                  status: 'SUBMITTED',
                  isQuestionSubmitted: true,
                  language: payload.language,
                };
              }
            }

            let status: any = execution.overallStatus;
            let earnedScore = 0;
            let hintPenalty = 0;
            let evaluationMetadata: any = undefined;
            const passedCount = execution.passedTests;
            const totalCount = execution.totalTests;
            const runtimeMs = execution.runtimeMs;
            const memoryKb = execution.memoryKb;
            const errorOutput = execution.compilerError || null;

            if (question.type === 'OPTIMIZATION') {
              const hintUsages = await prisma.questionHintUsage.findMany({ where: { userId, questionId } });
              const totalHintPenalty = hintUsages.reduce((acc, h) => acc + h.penaltyApplied, 0);
              const inputSizes = new Map<string, number | null>(
                (question.testCases || []).map((tc: any) => [tc.id, tc.inputSize ?? null])
              );
              const evaluated = OptimizationEvaluatorService.evaluate({
                execution,
                testCases: question.testCases,
                inputSizes,
                language: payload.language,
                maxPoints: question.points,
                timeLimitMs: question.timeLimitMs,
                memoryLimitMb: question.memoryLimitMb,
                totalHintPenalty,
                unlockedHintsCount: hintUsages.length,
                optimizationConfig: question.optimizationConfig,
                initialTimeComplexity: question.initialTimeComplexity,
                targetTimeComplexity: question.targetTimeComplexity,
              });
              status = evaluated.status;
              earnedScore = evaluated.finalScore;
              hintPenalty = evaluated.hintPenaltyApplied;
              evaluationMetadata = evaluated.metadata;
            } else if (totalCount > 0) {
              earnedScore = weightedScore(execution, question.points);
            }

            const submission = await prisma.submission.create({
              data: {
                questionId,
                userId,
                roundId: question.roundId,
                language: payload.language,
                code: payload.code,
                status,
                score: earnedScore,
                runtimeMs,
                memoryKb,
                passedTests: passedCount,
                totalTests: totalCount,
                hintPenalty,
                errorOutput,
                ...(evaluationMetadata !== undefined ? { evaluationMetadata } : {}),
              },
            });

            await ScoringService.updateRoundScore(
              question.round.contestId,
              question.roundId,
              userId,
              question.round.startTime
            );

            // NEVER leak score, verdict, or hidden tests to participants
            if (!isAdmin) {
              return {
                submissionId: submission.id,
                status: 'SUBMITTED',
                isQuestionSubmitted: question.type === 'OPTIMIZATION',
                language: payload.language,
              };
            }

            return {
              submissionId: submission.id,
              status,
              score: earnedScore,
              hintPenalty,
              maxScore: question.points,
              passedTests: passedCount,
              totalTests: totalCount,
              runtimeMs,
              memoryKb,
              evaluationMetadata: evaluationMetadata || null,
            };
          });
        }
      );

      res.status(202).json({
        success: true,
        message: deduplicated
          ? 'Duplicate execution detected; attached to your active job.'
          : 'Submission queued for evaluation.',
        data: {
          ...job,
          deduplicated,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Run code against sample test cases (Test run, not official submission)
   */
  static async runCode(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const questionId = req.params.id as string;
      const validated = runCodeSchema.parse(req.body);

      const question: any = await prisma.question.findUnique({
        where: { id: questionId },
        include: {
          round: true,
          testCases: true,
        },
      });

      if (!question) {
        res.status(404).json({ success: false, message: 'Question not found', code: 'NOT_FOUND' });
        return;
      }

      // Preserve public-only sample runs for Round 1 & Round 3; OPTIMIZATION requires hidden performance benchmarks server-side
      const effectiveTestCases =
        question.type === 'OPTIMIZATION'
          ? question.testCases
          : (question.testCases || []).filter((tc: any) => tc.isPublic);

      // Assert round is currently active
      if (req.user?.role !== 'ADMIN') {
        // PERMANENT SUBMISSION LOCK: Check if participant already submitted this round or optimization question
        const [progress, existingOptSub] = await Promise.all([
          prisma.participantRoundProgress.findUnique({
            where: {
              userId_roundId: {
                userId: req.user!.userId,
                roundId: question.roundId,
              },
            },
          }),
          question.type === 'OPTIMIZATION'
            ? prisma.submission.findFirst({
                where: { userId: req.user!.userId, questionId },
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

        await TimerService.assertRoundActive(question.roundId);

        if (existingOptSub) {
          res.status(403).json({
            success: false,
            code: 'QUESTION_LOCKED',
            message: 'This question has already been submitted and is locked.',
          });
          return;
        }

        // Strict Round 3 Qualification Check
        if (question.round.roundNumber === 3) {
          const access = await QualificationService.canUserAccessRound(
            3,
            question.round.contestId,
            req.user!.userId,
            req.user?.role
          );

          if (!access.allowed) {
            res.status(403).json({
              success: false,
              code: 'NOT_QUALIFIED',
              message: access.reason || 'Access Denied: You did not qualify for Round 3 (Grand Finale).',
            });
            return;
          }
        }
      }

      let execLanguage = validated.language;
      if (question.type === 'OPTIMIZATION') {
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
        execLanguage = normLang;
      }

      const results = await judge(
        req,
        { ...question, testCases: effectiveTestCases },
        'RUN',
        execLanguage,
        validated.code
      );

      if (question.type === 'OPTIMIZATION') {
        const inputSizes = new Map<string, number | null>(
          (question.testCases || []).map((tc: any) => [tc.id, tc.inputSize ?? null])
        );
        const evaluated = OptimizationEvaluatorService.evaluate({
          execution: results,
          testCases: question.testCases,
          inputSizes,
          language: execLanguage,
          maxPoints: question.points,
          timeLimitMs: question.timeLimitMs,
          memoryLimitMb: question.memoryLimitMb,
          totalHintPenalty: 0,
          unlockedHintsCount: 0,
          optimizationConfig: question.optimizationConfig,
          initialTimeComplexity: question.initialTimeComplexity,
          targetTimeComplexity: question.targetTimeComplexity,
        });

        const publicTestResults = results.testResults.filter((t) => t.isPublic);
        const publicPassed = publicTestResults.filter((t) => t.passed).length;
        const optPayload: Record<string, any> = {
          ...results,
          overallStatus: evaluated.optimizationSatisfied ? results.overallStatus : evaluated.status,
          passedTests: publicPassed,
          totalTests: publicTestResults.length,
          testResults: publicTestResults,
          optimizationStatus: evaluated.optimizationStatus as OptimizationStatus,
          optimizationSatisfied: evaluated.optimizationSatisfied,
          optimizationMessage: evaluated.optimizationMessage,
        };

        res.status(200).json({
          success: true,
          data: optPayload,
        });
        return;
      }

      res.status(200).json({
        success: true,
        data: results,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Official submission (scored against all hidden test cases)
   */
  static async submitSolution(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const questionId = req.params.id as string;
      const userId = req.user!.userId;
      const validated = submitSchema.parse(req.body);

      await withQuestionSubmissionLock(userId, questionId, async () => {
        const question: any = await loadFullQuestion(questionId);

        if (!question) {
          res.status(404).json({ success: false, message: 'Question not found', code: 'NOT_FOUND' });
          return;
        }

        if (
          req.user?.role !== 'ADMIN' &&
          question.type !== 'MCQ' &&
          question.type !== 'OUTPUT_PREDICTION' &&
          isUnmodifiedStarter(question, validated.language, validated.code)
        ) {
          res.status(400).json(STARTER_UNCHANGED);
          return;
        }

        // 1. Assert round is active and submissions are open
        if (req.user?.role !== 'ADMIN') {
          const [progress, existingOptSub] = await Promise.all([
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

          await TimerService.assertRoundActive(question.roundId);

          if (existingOptSub) {
            res.status(409).json({
              success: false,
              code: 'QUESTION_ALREADY_SUBMITTED',
              message: 'Final submission already recorded for this question. Code and language are locked.',
            });
            return;
          }

          // 2. Strict Round 3 Qualification Check
          if (question.round.roundNumber === 3) {
            const access = await QualificationService.canUserAccessRound(
              3,
              question.round.contestId,
              userId,
              req.user?.role
            );

            if (!access.allowed) {
              res.status(403).json({
                success: false,
                code: 'NOT_QUALIFIED',
                message: access.reason || 'Access Denied: You did not qualify for Round 3 (Grand Finale).',
              });
              return;
            }
          }
        }

        let status: any = 'PENDING';
        let earnedScore = 0;
        let hintPenalty = 0;
        let evaluationMetadata: any = undefined;
        let passedCount = 0;
        let totalCount = 0;
        let runtimeMs = 0;
        let memoryKb = 0;
        let errorOutput: string | null = null;
        let safeResults: any[] = [];
        let submissionLanguage = validated.language || 'text';

        // 2. Handle MCQ / Output Prediction
        if (question.type === 'MCQ' || question.type === 'OUTPUT_PREDICTION') {
          totalCount = 1;
          if (question.options && question.options.length > 0 && validated.selectedOptionId) {
            const selectedOption = question.options.find((o: any) => o.id === validated.selectedOptionId);
            if (selectedOption?.isCorrect) {
              status = 'ACCEPTED';
              earnedScore = question.points;
              passedCount = 1;
            } else {
              status = 'WRONG_ANSWER';
              earnedScore = 0;
              passedCount = 0;
            }
          } else if (question.expectedOutput) {
            const userOutput = (validated.code || '').trim().replace(/\r\n/g, '\n');
            const expected = question.expectedOutput.trim().replace(/\r\n/g, '\n');
            if (userOutput === expected) {
              status = 'ACCEPTED';
              earnedScore = question.points;
              passedCount = 1;
            } else {
              status = 'WRONG_ANSWER';
              earnedScore = 0;
              passedCount = 0;
            }
          } else {
            status = 'WRONG_ANSWER';
            earnedScore = 0;
            passedCount = 0;
          }
        } else if (question.type === 'OPTIMIZATION') {
          if (!validated.code || !validated.code.trim()) {
            res.status(400).json({ success: false, message: 'Code is required', code: 'CODE_REQUIRED' });
            return;
          }

          const allowed = parseAllowedLanguages(question.allowedLanguages);
          const normLang = normalizeLanguage(validated.language);
          if (!normLang || !allowed.includes(normLang)) {
            res.status(400).json({
              success: false,
              code: 'LANGUAGE_NOT_ALLOWED',
              message: `Language "${validated.language || ''}" is not enabled for this optimization question.`,
            });
            return;
          }
          submissionLanguage = normLang;

          // Persist and lock final code + language across SavedCode and QuestionLanguageDraft
          await Promise.all([
            prisma.savedCode.upsert({
              where: { userId_questionId: { userId, questionId } },
              update: { code: validated.code, language: normLang },
              create: { questionId, userId, code: validated.code, language: normLang },
            }),
            prisma.questionLanguageDraft.upsert({
              where: { userId_questionId_language: { userId, questionId, language: normLang } },
              update: { code: validated.code },
              create: { userId, questionId, language: normLang, code: validated.code },
            }),
          ]);

          const [execution, hintUsages] = await Promise.all([
            judge(req, question, 'SUBMIT', normLang, validated.code),
            prisma.questionHintUsage.findMany({
              where: { userId, questionId },
            }),
          ]);

          const totalHintPenalty = hintUsages.reduce((acc, h) => acc + h.penaltyApplied, 0);
          const inputSizes = new Map<string, number | null>(
            (question.testCases || []).map((tc: any) => [tc.id, tc.inputSize ?? null])
          );

          const evaluated = OptimizationEvaluatorService.evaluate({
            execution,
            testCases: question.testCases,
            inputSizes,
            language: normLang,
            maxPoints: question.points,
            timeLimitMs: question.timeLimitMs,
            memoryLimitMb: question.memoryLimitMb,
            totalHintPenalty,
            unlockedHintsCount: hintUsages.length,
            optimizationConfig: question.optimizationConfig,
            initialTimeComplexity: question.initialTimeComplexity,
            targetTimeComplexity: question.targetTimeComplexity,
          });

          status = evaluated.status;
          earnedScore = evaluated.finalScore;
          hintPenalty = evaluated.hintPenaltyApplied;
          evaluationMetadata = evaluated.metadata;
          passedCount = execution.passedTests;
          totalCount = execution.totalTests;
          runtimeMs = execution.runtimeMs;
          memoryKb = execution.memoryKb;
          errorOutput = execution.compilerError || null;

          safeResults = execution.testResults.map((t) => ({
            testCaseId: t.testCaseId,
            isPublic: t.isPublic,
            passed: t.passed,
            status: t.status,
            runtimeMs: t.runtimeMs,
            input: t.isPublic ? t.input : undefined,
            expectedOutput: t.isPublic ? t.expectedOutput : undefined,
            actualOutput: t.isPublic ? t.actualOutput : undefined,
          }));
        } else {
          // 3. Handle Coding / Debugging / Jumbled with IsolatedRunner (Round 1 & Round 3 preserved)
          if (!validated.code) {
            res.status(400).json({ success: false, message: 'Code is required', code: 'CODE_REQUIRED' });
            return;
          }

          const execution = await judge(req, question, 'SUBMIT', validated.language || 'python', validated.code);

          status = execution.overallStatus;
          passedCount = execution.passedTests;
          totalCount = execution.totalTests;
          runtimeMs = execution.runtimeMs;
          memoryKb = execution.memoryKb;
          errorOutput = execution.compilerError || null;

          if (totalCount > 0) {
            earnedScore = weightedScore(execution, question.points);
          }

          safeResults = execution.testResults.map((t) => ({
            testCaseId: t.testCaseId,
            isPublic: t.isPublic,
            passed: t.passed,
            status: t.status,
            runtimeMs: t.runtimeMs,
            input: t.isPublic ? t.input : undefined,
            expectedOutput: t.isPublic ? t.expectedOutput : undefined,
            actualOutput: t.isPublic ? t.actualOutput : undefined,
          }));
        }

        // 4. Save submission record
        const submission = await prisma.submission.create({
          data: {
            questionId,
            userId,
            roundId: question.roundId,
            language: submissionLanguage,
            code: validated.code || validated.selectedOptionId || '',
            status,
            score: earnedScore,
            runtimeMs,
            memoryKb,
            passedTests: passedCount,
            totalTests: totalCount,
            hintPenalty,
            errorOutput,
            ...(evaluationMetadata !== undefined ? { evaluationMetadata } : {}),
          },
        });

        // 5. Update authoritative leaderboard score
        await ScoringService.updateRoundScore(
          question.round.contestId,
          question.roundId,
          userId,
          question.round.startTime
        );

        logger.contest('Submission evaluated', 'SubmissionController', {
          submissionId: submission.id,
          questionId,
          userId,
          status,
          earnedScore,
          hintPenalty,
          language: submissionLanguage,
        });

        const isAdmin = req.user?.role === 'ADMIN';

        if (!isAdmin) {
          // Participant response: NEVER expose score, points, test cases, or correct/incorrect verdict!
          res.status(201).json({
            success: true,
            message: 'Answer submitted successfully',
            data: {
              submissionId: submission.id,
              status: 'SUBMITTED',
              isQuestionSubmitted: question.type === 'OPTIMIZATION',
              language: submissionLanguage,
            },
          });
          return;
        }

        res.status(201).json({
          success: true,
          message: status === 'ACCEPTED' ? 'Solution Accepted!' : 'Submission Processed',
          data: {
            submissionId: submission.id,
            status,
            score: earnedScore,
            hintPenalty,
            maxScore: question.points,
            passedTests: passedCount,
            totalTests: totalCount,
            runtimeMs,
            memoryKb,
            evaluationMetadata: evaluationMetadata || null,
            testResults: safeResults,
            errorOutput,
          },
        });
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Get user submission history
   */
  static async getSubmissions(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.userId;
      const isAdmin = req.user?.role === 'ADMIN';

      const submissions = await prisma.submission.findMany({
        where: { userId },
        include: {
          question: {
            select: {
              title: true,
              points: true,
              type: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
      });

      if (!isAdmin) {
        // Strip score, points, verdict, and test case counts from participant submission history
        const participantSubmissions = submissions.map((s) => ({
          id: s.id,
          questionId: s.questionId,
          language: s.language,
          runtimeMs: s.runtimeMs,
          memoryKb: s.memoryKb,
          createdAt: s.createdAt,
          status: 'SUBMITTED',
          question: {
            title: s.question.title,
            type: s.question.type,
          },
        }));

        res.status(200).json({
          success: true,
          data: { submissions: participantSubmissions },
        });
        return;
      }

      res.status(200).json({
        success: true,
        data: { submissions },
      });
    } catch (err) {
      next(err);
    }
  }
}
