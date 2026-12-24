import { prisma } from '../config/db.js';
import { logger } from '../utils/logger.js';

export class ScoringService {
  /**
   * Recalculates and updates the score record for a user in a given round
   */
  static async updateRoundScore(
    contestId: string,
    roundId: string,
    userId: string,
    knownRoundStartTime?: Date | null
  ) {
    if (!userId) return null;

    // Fetch minimal fields needed for scoring (no unused question join)
    const submissions = await prisma.submission.findMany({
      where: {
        roundId,
        userId,
      },
      select: {
        questionId: true,
        status: true,
        score: true,
        createdAt: true,
      },
      orderBy: {
        createdAt: 'asc',
      },
    });

    // Group by question to find best score per question
    const bestPerQuestion = new Map<string, { score: number; solved: boolean; firstSolvedTime?: Date }>();

    for (const sub of submissions) {
      const existing = bestPerQuestion.get(sub.questionId);
      const isSolved = sub.status === 'ACCEPTED';

      if (!existing) {
        bestPerQuestion.set(sub.questionId, {
          score: sub.score,
          solved: isSolved,
          firstSolvedTime: isSolved ? sub.createdAt : undefined,
        });
      } else {
        if (sub.score > existing.score) {
          existing.score = sub.score;
        }
        if (isSolved && !existing.solved) {
          existing.solved = true;
          existing.firstSolvedTime = sub.createdAt;
        }
      }
    }

    let totalPoints = 0;
    let solvedCount = 0;
    let penaltySeconds = 0;

    let roundStartDate = knownRoundStartTime;
    if (roundStartDate === undefined) {
      const round = await prisma.contestRound.findUnique({
        where: { id: roundId },
        select: { startTime: true },
      });
      roundStartDate = round?.startTime ?? null;
    }
    const roundStartTime = roundStartDate ? new Date(roundStartDate).getTime() : Date.now();

    for (const [, stats] of bestPerQuestion) {
      totalPoints += stats.score;
      if (stats.solved) {
        solvedCount += 1;
        if (stats.firstSolvedTime) {
          const seconds = Math.max(0, Math.floor((stats.firstSolvedTime.getTime() - roundStartTime) / 1000));
          penaltySeconds += seconds;
        }
      }
    }

    // Upsert Score record
    const score = await prisma.score.upsert({
      where: { contestId_roundId_userId: { contestId, roundId, userId } },
      update: {
        points: totalPoints,
        solvedCount,
        penaltySeconds,
      },
      create: {
        contestId,
        roundId,
        userId,
        points: totalPoints,
        solvedCount,
        penaltySeconds,
      },
    });

    logger.contest('Score updated', 'ScoringService', {
      roundId,
      userId,
      totalPoints,
      solvedCount,
      penaltySeconds,
    });

    return score;
  }

  /**
   * One row per participant, with points, solved count and penalty ADDED across the given rounds.
   * Disqualified (inactive) accounts are left out.
   */
  static async getTotals(contestId: string, roundIds?: string[]) {
    const scores = await prisma.score.findMany({
      where: {
        contestId,
        ...(roundIds ? { roundId: { in: roundIds } } : {}),
        user: { isActive: true, role: 'PARTICIPANT' },
      },
      include: { user: { select: { profile: true } } },
    });

    const totals = new Map<
      string,
      {
        userId: string;
        name: string;
        code: string;
        college: string;
        points: number;
        solvedCount: number;
        penaltySeconds: number;
        isQualified: boolean;
      }
    >();
    for (const s of scores) {
      const t = totals.get(s.userId) || {
        userId: s.userId,
        name: s.user.profile?.fullName || 'Anonymous',
        code: s.user.profile?.participantId || 'IND',
        college: s.user.profile?.college || 'College',
        points: 0,
        solvedCount: 0,
        penaltySeconds: 0,
        isQualified: false,
      };
      t.points += s.points;
      t.solvedCount += s.solvedCount;
      t.penaltySeconds += s.penaltySeconds;
      t.isQualified = t.isQualified || s.isQualified;
      totals.set(s.userId, t);
    }

    // Tie-breaking order: 1. Total points (DESC), 2. Solved count (DESC), 3. Penalty seconds (ASC)
    return [...totals.values()].sort(
      (a, b) =>
        b.points - a.points ||
        b.solvedCount - a.solvedCount ||
        a.penaltySeconds - b.penaltySeconds ||
        a.code.localeCompare(b.code)
    );
  }

  /**
   * Leaderboard for one round, or the overall standings when no round is given
   */
  static async getLeaderboard(contestId: string, roundId?: string) {
    const totals = await this.getTotals(contestId, roundId ? [roundId] : undefined);
    return totals.map(({ userId, ...t }, index) => ({
      rank: index + 1,
      id: userId,
      type: 'INDIVIDUAL' as const,
      ...t,
    }));
  }
}
