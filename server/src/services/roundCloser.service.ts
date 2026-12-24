import { prisma } from '../config/db.js';
import { logger } from '../utils/logger.js';
import { ContestService } from './contest.service.js';
import { executionQueueService } from './execution/executionQueue.service.js';

/** Time for a browser's last autosave to arrive after the clock hits zero */
export const DRAFT_GRACE_MS = 5_000;
/** Older rounds are left alone, so restarting the server never re-grades a past event */
const LOOKBACK_MS = 24 * 60 * 60 * 1000;

/**
 * Grades the saved work of everyone who did not press "Final Submit" before a round ended, and
 * retries anyone whose round was locked but could not be graded at the time.
 *
 * Driven by the 5-second server tick and by the database, so it also resumes after a restart.
 */
export class RoundCloserService {
  private static running = false;

  private static pendingWhere() {
    const now = Date.now();
    return {
      OR: [
        { status: 'LOCKED' as const, round: { endTime: { gt: new Date(now - LOOKBACK_MS) } } },
        {
          status: { in: ['IN_PROGRESS' as const, 'NOT_STARTED' as const] },
          round: {
            status: 'COMPLETED' as const,
            endTime: { lt: new Date(now - DRAFT_GRACE_MS), gt: new Date(now - LOOKBACK_MS) },
          },
        },
      ],
    };
  }

  static async sweep(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const pending = await prisma.participantRoundProgress.findMany({
        where: this.pendingWhere(),
        select: { userId: true, roundId: true, round: { select: { contestId: true } } },
        orderBy: { createdAt: 'asc' },
      });
      if (pending.length === 0) return 0;

      logger.contest(`Grading saved work for ${pending.length} participant(s)`, 'RoundCloser');
      let graded = 0;
      const workers = Array.from({ length: executionQueueService.getConfig().maxConcurrentExecutions }, async () => {
        for (let item = pending.shift(); item; item = pending.shift()) {
          try {
            await ContestService.finalizeParticipantRound(
              item.userId,
              item.roundId,
              item.round.contestId,
              'AUTOMATIC_TIME_EXPIRED'
            );
            graded++;
          } catch (err) {
            // Stays pending; the next tick tries again
            logger.error('Could not grade saved work yet', 'RoundCloser', { ...item, error: String(err) });
          }
        }
      });
      await Promise.all(workers);
      return graded;
    } finally {
      this.running = false;
    }
  }

  /** People and submissions in Rounds 1 and 2 that do not have a final score yet */
  static async countUngraded(roundIds: string[]): Promise<number> {
    const progress = await prisma.participantRoundProgress.count({
      where: {
        roundId: { in: roundIds },
        OR: [
          { status: 'LOCKED', round: { endTime: { gt: new Date(Date.now() - LOOKBACK_MS) } } },
          {
            status: 'IN_PROGRESS',
            round: { status: 'COMPLETED', endTime: { gt: new Date(Date.now() - LOOKBACK_MS) } },
          },
        ],
      },
    });
    return progress + executionQueueService.countPendingSubmissions(roundIds);
  }
}
