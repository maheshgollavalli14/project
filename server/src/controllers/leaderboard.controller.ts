import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { LeaderboardFreezeService } from '../services/leaderboardFreeze.service.js';
import { prisma } from '../config/db.js';
import { ScoringService } from '../services/scoring.service.js';

export class LeaderboardController {
  static async getLeaderboard(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { contestId, roundId } = req.query;

      // Find active contest if not specified
      let cId = contestId as string;
      if (!cId) {
        const activeContest = await prisma.contest.findFirst({
          where: { status: { in: ['ACTIVE', 'COMPLETED', 'UPCOMING'] } },
        });
        cId = activeContest?.id || '';
      }

      if (!cId) {
        res.status(404).json({ success: false, message: 'No contest found', code: 'NOT_FOUND' });
        return;
      }

      // While frozen, everyone except admins sees the standings saved at the moment of freezing
      const isFrozen = await LeaderboardFreezeService.isFrozen();
      const leaderboard =
        isFrozen && req.user?.role !== 'ADMIN'
          ? await LeaderboardFreezeService.getEntries(cId, roundId as string | undefined)
          : await ScoringService.getLeaderboard(cId, roundId as string | undefined);

      res.status(200).json({
        success: true,
        data: {
          contestId: cId,
          isFrozen,
          type: 'INDIVIDUAL',
          entries: leaderboard,
        },
      });
    } catch (err) {
      next(err);
    }
  }
}
