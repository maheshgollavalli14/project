import { prisma } from '../config/db.js';
import { executionQueueService } from './execution/executionQueue.service.js';
import { isUnmodifiedStarter } from '../utils/starterCode.js';
import { ScoringService } from './scoring.service.js';
import { OptimizationEvaluatorService } from './optimizationEvaluator.service.js';
import { extractStarterCodes, normalizeLanguage, parseAllowedLanguages } from '../utils/optimizationLanguages.js';
import { logger } from '../utils/logger.js';
import { ParticipantRoundProgress } from '@prisma/client';
import { reconcileQuestionOrder } from '../utils/questionOrder.js';

export type FinalizationReason =
  | 'AUTOMATIC_FULLSCREEN_VIOLATION'
  | 'AUTOMATIC_TAB_SWITCH_VIOLATION'
  | 'AUTOMATIC_DEVICE_TRANSFER'
  | 'AUTOMATIC_TIME_EXPIRED'
  | 'MANUAL_FINAL_SUBMISSION';

const FINALIZATION_ACTION_MAP: Record<FinalizationReason, string> = {
  AUTOMATIC_FULLSCREEN_VIOLATION: 'AUTO_SUBMIT_FULLSCREEN_VIOLATION',
  AUTOMATIC_TAB_SWITCH_VIOLATION: 'AUTO_SUBMIT_TAB_SWITCH_VIOLATION',
  AUTOMATIC_DEVICE_TRANSFER: 'AUTO_SUBMIT_DEVICE_TRANSFER',
  AUTOMATIC_TIME_EXPIRED: 'AUTO_SUBMIT_TIME_EXPIRED',
  MANUAL_FINAL_SUBMISSION: 'FINAL_ROUND_SUBMISSION',
};

/** Long, because a whole class can be waiting for a verdict when a round ends */
const GRADING_WAIT_MS = 10 * 60 * 1000;

/** Points earned in proportion to the WEIGHT of the tests passed, as set on the question */
export function weightedScore(execution: { score: number; totalScore: number }, points: number): number {
  return execution.totalScore > 0 ? Math.round((execution.score / execution.totalScore) * points) : 0;
}

export class ContestService {
  private static finalizationLocks = new Map<string, Promise<any>>();

  /**
   * Finalize and permanently lock a round for a participant.
   * Deduplicates concurrent finalizations for the same (userId, roundId) and
   * evaluates any unsubmitted answers/code in SavedCode (drafts) so participant work is preserved.
   */
  static async finalizeParticipantRound(
    userId: string,
    roundId: string,
    contestId?: string | null,
    reason: FinalizationReason = 'MANUAL_FINAL_SUBMISSION',
    actorEmail?: string
  ) {
    const lockKey = `${userId}:${roundId}`;
    const inFlight = this.finalizationLocks.get(lockKey);
    if (inFlight) {
      return inFlight;
    }

    const promise = this.executeFinalizeParticipantRound(userId, roundId, contestId, reason, actorEmail)
      .finally(() => {
        if (this.finalizationLocks.get(lockKey) === promise) {
          this.finalizationLocks.delete(lockKey);
        }
      });

    this.finalizationLocks.set(lockKey, promise);
    return promise;
  }

  private static async executeFinalizeParticipantRound(
    userId: string,
    roundId: string,
    contestId?: string | null,
    reason: FinalizationReason = 'MANUAL_FINAL_SUBMISSION',
    actorEmail?: string
  ) {
    // 1. Fetch round & contest
    const round = await prisma.contestRound.findUnique({
      where: { id: roundId },
      include: {
        questions: {
          include: {
            options: true,
            testCases: true,
          },
        },
      },
    });

    if (!round) {
      throw new Error(`Round with ID ${roundId} not found`);
    }

    const targetContestId = contestId || round.contestId;

    // 2. Check if already submitted or locked
    const existingProgress = await prisma.participantRoundProgress.findUnique({
      where: {
        userId_roundId: {
          userId,
          roundId,
        },
      },
    });

    // LOCKED means "sealed, grading not finished"; only the round closer may pick it up again
    if (
      existingProgress?.status === 'SUBMITTED' ||
      (existingProgress?.status === 'LOCKED' && reason !== 'AUTOMATIC_TIME_EXPIRED')
    ) {
      return {
        alreadySubmitted: true,
        status: existingProgress.status,
        lockedAt: existingProgress.lockedAt,
        submittedAt: existingProgress.submittedAt,
      };
    }

    // 3. Seal the round first so nothing changes while we grade, then grade the saved work.
    //    If the judge is unreachable the round stays LOCKED and RoundCloserService retries it:
    //    a server problem must never be recorded as a wrong answer.
    const sealedAt = existingProgress?.lockedAt || new Date();
    await prisma.participantRoundProgress.upsert({
      where: { userId_roundId: { userId, roundId } },
      update: { status: 'LOCKED', lockedAt: sealedAt },
      create: { userId, roundId, status: 'LOCKED', startedAt: sealedAt, lockedAt: sealedAt },
    });

    try {
      const [savedCodes, langDrafts, hintUsages, existingSubmissions] = await Promise.all([
        prisma.savedCode.findMany({
          where: {
            userId,
            question: { roundId },
          },
        }),
        prisma.questionLanguageDraft.findMany({
          where: {
            userId,
            question: { roundId },
          },
        }),
        prisma.questionHintUsage.findMany({
          where: {
            userId,
            question: { roundId },
          },
        }),
        prisma.submission.findMany({
          where: {
            userId,
            roundId,
          },
          select: { questionId: true, code: true },
        }),
      ]);
      const submittedQuestionIds = new Set(existingSubmissions.map((s) => s.questionId));
      const submittedCode = new Set(existingSubmissions.map((s) => `${s.questionId}\0${s.code}`));
      const langDraftMap = new Map<string, Record<string, string>>();
      for (const ld of langDrafts) {
        const entry = langDraftMap.get(ld.questionId) || {};
        entry[ld.language] = ld.code;
        langDraftMap.set(ld.questionId, entry);
      }
      const hintUsageMap = new Map<string, { penalty: number; count: number }>();
      for (const h of hintUsages) {
        const cur = hintUsageMap.get(h.questionId) || { penalty: 0, count: 0 };
        cur.penalty += h.penaltyApplied;
        cur.count += 1;
        hintUsageMap.set(h.questionId, cur);
      }

      // Build unified map of questions with drafts (SavedCode and/or QuestionLanguageDraft)
      const draftByQuestion = new Map(savedCodes.map((s) => [s.questionId, s]));
      const candidateQuestionIds = new Set<string>([
        ...draftByQuestion.keys(),
        ...langDraftMap.keys(),
      ]);

      for (const qId of candidateQuestionIds) {
        const question = round.questions.find((q) => q.id === qId);
        if (!question) continue;

        // Coding questions keep the best score, so work improved after the last submit is graded too.
        // MCQ and optimization answers are final once submitted.
        const keepsBestScore = ['CODING', 'DEBUGGING', 'JUMBLED'].includes(question.type);
        if (submittedQuestionIds.has(qId) && !keepsBestScore) continue;

        const draft = draftByQuestion.get(qId);
        const qLangDrafts = langDraftMap.get(qId) || {};
        const allowed = parseAllowedLanguages(question.allowedLanguages);
        const activeLang =
          normalizeLanguage(draft?.language) ||
          (Object.keys(qLangDrafts).find((l) => allowed.includes(l as any)) as any) ||
          allowed[0] ||
          'python';

        const effectiveCode =
          (question.type === 'OPTIMIZATION' ? qLangDrafts[activeLang] : undefined) ??
          draft?.code ??
          qLangDrafts[activeLang] ??
          null;

        const hasOption = Boolean(draft?.selectedOptionId);
        const hasCode = Boolean(effectiveCode && effectiveCode.trim().length > 0);

        if (!hasOption && !hasCode) continue;
        if (submittedCode.has(`${qId}\0${effectiveCode}`)) continue;
        if (question.type !== 'MCQ' && isUnmodifiedStarter(question, activeLang, effectiveCode)) continue;

        const normalize = (str?: string | null) => (str || '').replace(/\r\n/g, '\n').trim();
        if (question.type === 'OPTIMIZATION') {
          const starters = extractStarterCodes(question.starterCodes, question.initialCode, allowed);
          const starterForLang = starters[activeLang] || question.initialCode;
          if (starterForLang && normalize(effectiveCode) === normalize(starterForLang)) {
            continue;
          }
          if (!effectiveCode || normalize(effectiveCode).length === 0) {
            continue;
          }
        } else if (question.type === 'JUMBLED' || question.type === 'DEBUGGING' || question.type === 'CODING') {
          // In Jumbled / Debugging / coding rounds: do not submit unmodified starter code or blank code
          if (question.initialCode && normalize(effectiveCode) === normalize(question.initialCode)) {
            continue;
          }
          if (!effectiveCode || normalize(effectiveCode).length === 0) {
            continue;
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

        if (question.type === 'MCQ' || question.type === 'OUTPUT_PREDICTION') {
          totalCount = 1;
          if (question.options && question.options.length > 0 && draft?.selectedOptionId) {
            const selected = question.options.find((o) => o.id === draft.selectedOptionId);
            if (selected?.isCorrect) {
              status = 'ACCEPTED';
              earnedScore = question.points;
              passedCount = 1;
            } else {
              status = 'WRONG_ANSWER';
              earnedScore = 0;
              passedCount = 0;
            }
          } else if (question.expectedOutput) {
            const userOutput = (effectiveCode || '').trim().replace(/\r\n/g, '\n');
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
        } else if (question.type === 'OPTIMIZATION' && effectiveCode) {
          {
            const execution = await executionQueueService.runAndWait(
              {
                userId,
                userRole: 'PARTICIPANT',
                questionId: question.id,
                roundId,
                mode: 'SUBMIT',
                language: activeLang,
                code: effectiveCode,
                testCases: question.testCases,
                timeLimitMs: question.timeLimitMs,
                memoryLimitMb: question.memoryLimitMb,
              },
              GRADING_WAIT_MS
            );
            const hInfo = hintUsageMap.get(question.id) || { penalty: 0, count: 0 };
            const inputSizes = new Map<string, number | null>(
              (question.testCases || []).map((tc: any) => [tc.id, tc.inputSize ?? null])
            );
            const evaluated = OptimizationEvaluatorService.evaluate({
              execution,
              testCases: question.testCases,
              inputSizes,
              language: activeLang,
              maxPoints: question.points,
              timeLimitMs: question.timeLimitMs,
              memoryLimitMb: question.memoryLimitMb,
              totalHintPenalty: hInfo.penalty,
              unlockedHintsCount: hInfo.count,
              optimizationConfig: question.optimizationConfig as any,
              initialTimeComplexity: question.initialTimeComplexity,
              targetTimeComplexity: question.targetTimeComplexity,
            });
            status = evaluated.status;
            earnedScore = evaluated.finalScore;
            hintPenalty = evaluated.hintPenaltyApplied;
            evaluationMetadata = { ...evaluated.metadata, autoSubmitted: true };
            passedCount = execution.passedTests;
            totalCount = execution.totalTests;
            runtimeMs = execution.runtimeMs;
            memoryKb = execution.memoryKb;
            errorOutput = execution.compilerError || null;
          }
        } else if (effectiveCode) {
          // Coding or debugging question
          {
            const execution = await executionQueueService.runAndWait(
              {
                userId,
                userRole: 'PARTICIPANT',
                questionId: question.id,
                roundId,
                mode: 'SUBMIT',
                language: draft?.language || 'python',
                code: effectiveCode,
                testCases: question.testCases,
                timeLimitMs: question.timeLimitMs,
                memoryLimitMb: question.memoryLimitMb,
              },
              GRADING_WAIT_MS
            );
            status = execution.overallStatus;
            passedCount = execution.passedTests;
            totalCount = execution.totalTests;
            runtimeMs = execution.runtimeMs;
            memoryKb = execution.memoryKb;
            errorOutput = execution.compilerError || null;
            if (totalCount > 0) {
              earnedScore = weightedScore(execution, question.points);
            }
          }
        }

        await prisma.submission.create({
          data: {
            questionId: qId,
            userId,
            roundId,
            language: question.type === 'OPTIMIZATION' ? activeLang : draft?.language || 'text',
            code: effectiveCode || draft?.selectedOptionId || '',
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
      }

      // Update total round score on leaderboard
      await ScoringService.updateRoundScore(targetContestId, roundId, userId);
    } catch (saveErr) {
      logger.error('Grading postponed; round stays locked and will be retried', 'ContestService', {
        userId,
        roundId,
        error: String(saveErr),
      });
      return { alreadySubmitted: false, status: 'LOCKED' as const, lockedAt: sealedAt, submittedAt: null };
    }

    // 4. Mark ParticipantRoundProgress as SUBMITTED & locked
    const now = new Date();
    const progress = await prisma.participantRoundProgress.upsert({
      where: {
        userId_roundId: {
          userId,
          roundId,
        },
      },
      update: {
        status: 'SUBMITTED',
        submittedAt: now,
        lockedAt: sealedAt,
      },
      create: {
        userId,
        roundId,
        status: 'SUBMITTED',
        startedAt: now,
        submittedAt: now,
        lockedAt: now,
      },
    });

    // 5. Create audit log
    await prisma.auditLog.create({
      data: {
        actorId: userId,
        actorEmail: actorEmail || 'system@codebreak.dev',
        action: FINALIZATION_ACTION_MAP[reason] || 'FINAL_ROUND_SUBMISSION',
        entity: 'ContestRound',
        entityId: roundId,
        metadata: JSON.stringify({ userId, roundId, reason, finalizedAt: now }),
      },
    });

    logger.security(
      `Round ${roundId} permanently finalized for user ${userId} (${reason})`,
      'ContestService'
    );

    return {
      alreadySubmitted: false,
      status: 'SUBMITTED',
      lockedAt: now,
      submittedAt: now,
      progress,
    };
  }

  /**
   * Retrieves or atomically initializes a participant's stable per-round question order.
   * Ensures concurrent first-time requests cannot overwrite one another and that existing
   * orders are never reshuffled across refreshes, re-logins, or round reopens.
   */
  static async getOrAssignParticipantQuestionOrder(
    userId: string,
    roundId: string,
    eligibleQuestionIds: readonly string[],
    existingProgress?: ParticipantRoundProgress | null
  ): Promise<string[]> {
    const progress =
      existingProgress !== undefined
        ? existingProgress
        : await prisma.participantRoundProgress.findUnique({
            where: { userId_roundId: { userId, roundId } },
          });

    const { orderedIds, changed } = reconcileQuestionOrder(
      progress?.questionOrder ?? [],
      eligibleQuestionIds
    );

    if (!progress) {
      // First visit: create progress with shuffled order; empty update preserves winner on race
      await prisma.participantRoundProgress.upsert({
        where: { userId_roundId: { userId, roundId } },
        update: {},
        create: {
          userId,
          roundId,
          status: 'IN_PROGRESS',
          startedAt: new Date(),
          questionOrder: orderedIds,
        },
      });

      const persisted = await prisma.participantRoundProgress.findUnique({
        where: { userId_roundId: { userId, roundId } },
      });

      if (persisted && persisted.questionOrder.length === 0 && orderedIds.length > 0) {
        await prisma.participantRoundProgress.updateMany({
          where: { userId, roundId, questionOrder: { isEmpty: true } },
          data: { questionOrder: orderedIds },
        });
        const filled = await prisma.participantRoundProgress.findUnique({
          where: { userId_roundId: { userId, roundId } },
        });
        return reconcileQuestionOrder(filled?.questionOrder ?? orderedIds, eligibleQuestionIds).orderedIds;
      }

      return reconcileQuestionOrder(persisted?.questionOrder ?? orderedIds, eligibleQuestionIds).orderedIds;
    }

    if (progress.questionOrder.length === 0 && orderedIds.length > 0) {
      // Existing pre-order row: atomically fill only if still empty
      await prisma.participantRoundProgress.updateMany({
        where: { userId, roundId, questionOrder: { isEmpty: true } },
        data: { questionOrder: orderedIds },
      });
      if (progress.status === 'NOT_STARTED') {
        await prisma.participantRoundProgress.update({
          where: { userId_roundId: { userId, roundId } },
          data: { status: 'IN_PROGRESS', startedAt: progress.startedAt || new Date() },
        });
      }
      const persisted = await prisma.participantRoundProgress.findUnique({
        where: { userId_roundId: { userId, roundId } },
      });
      return reconcileQuestionOrder(persisted?.questionOrder ?? orderedIds, eligibleQuestionIds).orderedIds;
    }

    if (changed) {
      // Admin published/unpublished questions mid-round: persist reconciled order while keeping saved relative order
      await prisma.participantRoundProgress.update({
        where: { userId_roundId: { userId, roundId } },
        data: {
          questionOrder: orderedIds,
          ...(progress.status === 'NOT_STARTED'
            ? { status: 'IN_PROGRESS', startedAt: progress.startedAt || new Date() }
            : {}),
        },
      });
    } else if (progress.status === 'NOT_STARTED') {
      await prisma.participantRoundProgress.update({
        where: { userId_roundId: { userId, roundId } },
        data: { status: 'IN_PROGRESS', startedAt: progress.startedAt || new Date() },
      });
    }

    return orderedIds;
  }
}
