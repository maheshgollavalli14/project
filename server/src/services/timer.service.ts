import { prisma } from '../config/db.js';
import { RoundStatus } from '@prisma/client';
import { logger } from '../utils/logger.js';
import { Server } from 'socket.io';
import { invalidateContestCache } from '../utils/cache.js';
import { DRAFT_GRACE_MS, RoundCloserService } from './roundCloser.service.js';

interface RoundSyncSnapshot {
  id: string;
  contestId: string;
  roundNumber: number;
  status: RoundStatus;
  startTime: Date | null;
  endTime: Date | null;
}

export class TimerService {
  private static ioInstance: Server | null = null;
  private static intervalId: NodeJS.Timeout | null = null;
  private static lastSyncAt = 0;
  private static cachedRounds: RoundSyncSnapshot[] = [];
  private static inFlightSync: Promise<void> | null = null;
  private static readonly HTTP_SYNC_COOLDOWN_MS = 2000;

  static initialize(io: Server) {
    this.ioInstance = io;
    if (this.intervalId) clearInterval(this.intervalId);

    // Run authoritative synchronization & room-scoped broadcast ONLY from the 5s tick
    this.intervalId = setInterval(async () => {
      try {
        await this.syncRoundStatuses({ emitTimeUpdate: true, force: true });
      } catch (err: any) {
        logger.error('Error during timer tick', 'TimerService', { error: err.message });
      }
      // Not awaited: grading everyone's saved work can take minutes and must not hold up the clock
      RoundCloserService.sweep().catch((err) =>
        logger.error('Error while closing a round', 'TimerService', { error: err.message })
      );
    }, 5000);
  }

  /**
   * Calculates exact remaining seconds from server clock
   */
  static getRemainingSeconds(endTime: Date | null): number {
    if (!endTime) return 0;
    const now = Date.now();
    const end = new Date(endTime).getTime();
    return Math.max(0, Math.floor((end - now) / 1000));
  }

  /**
   * Returns current active round timer snapshots for Socket.IO connection / reconnection sync
   */
  static async getActiveTimeSnapshots() {
    await this.syncRoundStatuses({ emitTimeUpdate: false, force: false });
    const now = Date.now();
    return this.cachedRounds
      .filter((r) => r.status === RoundStatus.ACTIVE && r.endTime)
      .map((r) => ({
        contestId: r.contestId,
        roundId: r.id,
        roundNumber: r.roundNumber,
        remainingSeconds: Math.max(0, Math.floor((new Date(r.endTime!).getTime() - now) / 1000)),
        status: RoundStatus.ACTIVE,
      }));
  }

  private static needsBoundaryTransition(curTime: number): boolean {
    for (const r of this.cachedRounds) {
      if (!r.startTime || !r.endTime) continue;
      const start = new Date(r.startTime).getTime();
      const end = new Date(r.endTime).getTime();
      let target: RoundStatus = r.status;
      if (curTime < start) target = RoundStatus.UPCOMING;
      else if (curTime >= start && curTime <= end) target = RoundStatus.ACTIVE;
      else target = RoundStatus.COMPLETED;
      if (target !== r.status) return true;
    }
    return false;
  }

  /**
   * Authoritative server time evaluator:
   * Synchronizes round statuses strictly according to scheduled startTime & endTime.
   *
   * IMPORTANT:
   * - HTTP callers call syncRoundStatuses() with emitTimeUpdate=false (default) so HTTP
   *   requests never trigger O(N^2) Socket.IO broadcast storms.
   * - Only the single 5s scheduled timer tick passes emitTimeUpdate=true.
   */
  static async syncRoundStatuses(
    options: { emitTimeUpdate?: boolean; force?: boolean } = {}
  ): Promise<void> {
    const { emitTimeUpdate = false, force = false } = options;
    const curTime = Date.now();
    const isTest = process.env.NODE_ENV === 'test';

    // Short-circuit redundant DB polls during high-concurrency HTTP bursts unless a transition boundary crossed
    if (
      !isTest &&
      !force &&
      !emitTimeUpdate &&
      this.lastSyncAt > 0 &&
      curTime - this.lastSyncAt < this.HTTP_SYNC_COOLDOWN_MS &&
      !this.needsBoundaryTransition(curTime)
    ) {
      return;
    }

    // Coalesce concurrent sync calls into one DB query unless forced broadcast tick
    if (!this.inFlightSync) {
      this.inFlightSync = this.performSync(emitTimeUpdate).finally(() => {
        this.inFlightSync = null;
      });
    } else if (emitTimeUpdate) {
      // Wait for any HTTP sync to finish, then emit room tick cleanly
      await this.inFlightSync;
      await this.performSync(true);
      return;
    }

    return this.inFlightSync;
  }

  private static async performSync(emitTimeUpdate: boolean): Promise<void> {
    const now = new Date();
    const curTime = now.getTime();

    const rounds = await prisma.contestRound.findMany({
      select: {
        id: true,
        contestId: true,
        roundNumber: true,
        status: true,
        startTime: true,
        endTime: true,
      },
      orderBy: { roundNumber: 'asc' },
    });

    this.cachedRounds = rounds;
    this.lastSyncAt = curTime;

    for (const round of rounds) {
      if (!round.startTime || !round.endTime) continue;

      const startTime = new Date(round.startTime).getTime();
      const endTime = new Date(round.endTime).getTime();

      let targetStatus: RoundStatus = round.status;

      if (curTime < startTime) {
        targetStatus = RoundStatus.UPCOMING;
      } else if (curTime >= startTime && curTime <= endTime) {
        targetStatus = RoundStatus.ACTIVE;
      } else if (curTime > endTime) {
        targetStatus = RoundStatus.COMPLETED;
      }

      // Transition status if needed
      if (targetStatus !== round.status) {
        logger.contest(
          `Round ${round.roundNumber} status transitioning from ${round.status} to ${targetStatus}`,
          'TimerService',
          {
            roundId: round.id,
            startTime: round.startTime,
            endTime: round.endTime,
            currentTime: now,
          }
        );

        await prisma.$transaction(async (tx) => {
          await tx.contestRound.update({
            where: { id: round.id },
            data: { status: targetStatus },
          });

          if (targetStatus === RoundStatus.COMPLETED) {
            await tx.auditLog.create({
              data: {
                actorId: 'SYSTEM_TIMER',
                actorEmail: 'system@codebreak.dev',
                action: 'ROUND_TIME_EXPIRED',
                entity: 'ContestRound',
                entityId: round.id,
                metadata: JSON.stringify({
                  roundNumber: round.roundNumber,
                  endTime: round.endTime,
                }),
              },
            });
          }
        });

        round.status = targetStatus;
        invalidateContestCache();

        // Broadcast transition update ONLY to this contest's Socket.IO room
        if (this.ioInstance) {
          const room = `contest:${round.contestId}`;
          if (targetStatus === RoundStatus.ACTIVE) {
            this.ioInstance.to(room).emit('contest:round-started', {
              roundId: round.id,
              roundNumber: round.roundNumber,
              status: RoundStatus.ACTIVE,
              remainingSeconds: Math.max(0, Math.floor((endTime - curTime) / 1000)),
              message: `Round ${round.roundNumber} has officially commenced! Arena is now open.`,
            });
          } else if (targetStatus === RoundStatus.COMPLETED) {
            this.ioInstance.to(room).emit('contest:round-ended', {
              roundId: round.id,
              roundNumber: round.roundNumber,
              status: RoundStatus.COMPLETED,
              message: `Round ${round.roundNumber} has concluded. Submissions are now locked.`,
            });
          }
        }
      }

      // Broadcast time-update ONLY on scheduled timer tick and scoped to contest room
      if (emitTimeUpdate && targetStatus === RoundStatus.ACTIVE && this.ioInstance) {
        this.ioInstance.to(`contest:${round.contestId}`).emit('contest:time-update', {
          roundId: round.id,
          roundNumber: round.roundNumber,
          remainingSeconds: Math.max(0, Math.floor((endTime - curTime) / 1000)),
          status: RoundStatus.ACTIVE,
        });
      }
    }
  }

  /** Tells every open browser that an organiser ended the round before its scheduled time */
  static announceRoundEnded(round: { id: string; contestId: string; roundNumber: number }) {
    this.ioInstance?.to(`contest:${round.contestId}`).emit('contest:round-ended', {
      roundId: round.id,
      roundNumber: round.roundNumber,
      status: RoundStatus.COMPLETED,
      message: `Round ${round.roundNumber} has concluded. Submissions are now locked.`,
    });
  }

  /**
   * Drafts may still arrive for a few seconds after the end (the browser's last autosave), then the
   * round is sealed. Uses the cached schedule because autosave runs constantly.
   */
  static async assertDraftsOpen(roundId: string) {
    await this.syncRoundStatuses();
    const round = this.cachedRounds.find((r) => r.id === roundId);
    if (!round) return;
    const now = Date.now();
    const ended = round.endTime
      ? now > new Date(round.endTime).getTime() + DRAFT_GRACE_MS
      : round.status === RoundStatus.COMPLETED;
    const notStarted = Boolean(round.startTime && now < new Date(round.startTime).getTime());
    if (ended || notStarted) {
      const error: any = new Error(ended ? 'This round has ended. Your last saved work is being graded.' : 'This round has not started yet.');
      error.statusCode = 403;
      error.code = 'ROUND_CLOSED';
      throw error;
    }
  }

  /**
   * Checks if submissions and arena entry are currently allowed for a given round
   */
  static async assertRoundActive(roundId: string) {
    // Synchronize transitions without triggering Socket.IO broadcasts
    await this.syncRoundStatuses({ emitTimeUpdate: false });

    const round = await prisma.contestRound.findUnique({
      where: { id: roundId },
    });

    if (!round) {
      const error: any = new Error('Round not found.');
      error.statusCode = 404;
      error.code = 'ROUND_NOT_FOUND';
      throw error;
    }

    const now = new Date();
    if (round.status !== RoundStatus.ACTIVE || (round.endTime && round.endTime < now)) {
      const error: any = new Error('Submissions are closed. This round is not currently open.');
      error.statusCode = 403;
      error.code = 'ROUND_CLOSED';
      throw error;
    }

    return round;
  }
}
