import { prisma } from '../config/db.js';
import { ScoringService } from './scoring.service.js';

export const FROZEN_KEY = 'LEADERBOARD_FROZEN';
/** Internal row holding the standings as they were when the board was frozen */
export const SNAPSHOT_KEY = 'LEADERBOARD_SNAPSHOT';

type Entries = Awaited<ReturnType<typeof ScoringService.getLeaderboard>>;
interface Snapshot {
  contestId: string;
  overall: Entries;
  rounds: Record<string, Entries>;
}

export class LeaderboardFreezeService {
  static async isFrozen(): Promise<boolean> {
    const row = await prisma.contestSetting.findUnique({ where: { key: FROZEN_KEY } });
    return row?.value === 'true';
  }

  static async capture(contestId: string): Promise<Snapshot> {
    const rounds = await prisma.contestRound.findMany({ where: { contestId }, select: { id: true } });
    const snapshot: Snapshot = { contestId, overall: await ScoringService.getLeaderboard(contestId), rounds: {} };
    for (const { id } of rounds) snapshot.rounds[id] = await ScoringService.getLeaderboard(contestId, id);
    const value = JSON.stringify(snapshot);
    await prisma.contestSetting.upsert({
      where: { key: SNAPSHOT_KEY },
      update: { value },
      create: { key: SNAPSHOT_KEY, value, description: 'Standings at the moment of freezing (internal)' },
    });
    return snapshot;
  }

  static async clear(): Promise<void> {
    await prisma.contestSetting.deleteMany({ where: { key: SNAPSHOT_KEY } });
  }

  static async getEntries(contestId: string, roundId?: string): Promise<Entries> {
    const row = await prisma.contestSetting.findUnique({ where: { key: SNAPSHOT_KEY } });
    let snapshot: Snapshot | null = row ? JSON.parse(row.value) : null;
    if (!snapshot || snapshot.contestId !== contestId) snapshot = await this.capture(contestId);
    return roundId ? snapshot.rounds[roundId] || [] : snapshot.overall;
  }
}
