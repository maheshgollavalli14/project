import { prisma } from '../config/db.js';
import { logger } from '../utils/logger.js';
import { ContestService, FinalizationReason } from './contest.service.js';
import { io } from '../app.js';

export type ViolationTimerKind = 'FULLSCREEN_EXIT' | 'TAB_SWITCH';

const TIMER_CONFIG: Record<
  ViolationTimerKind,
  {
    durationMs: number;
    countdownSeconds: number;
    reason: FinalizationReason;
    label: string;
    resumedMessage: string;
    expiredMessage: string;
  }
> = {
  FULLSCREEN_EXIT: {
    durationMs: 5_000,
    countdownSeconds: 5,
    reason: 'AUTOMATIC_FULLSCREEN_VIOLATION',
    label: 'Fullscreen',
    resumedMessage: 'Fullscreen restored within allowed time. Contest resumed.',
    expiredMessage: 'Fullscreen return deadline expired. Round has been automatically submitted and locked.',
  },
  TAB_SWITCH: {
    durationMs: 5_000,
    countdownSeconds: 5,
    reason: 'AUTOMATIC_TAB_SWITCH_VIOLATION',
    label: 'Tab switch',
    resumedMessage: 'Returned to contest tab within allowed time. Contest resumed.',
    expiredMessage: 'Tab switch return deadline expired. Round has been automatically submitted and locked.',
  },
};

interface ActiveCountdown {
  kind: ViolationTimerKind;
  userId: string;
  roundId: string;
  contestId: string;
  userEmail: string;
  deadline: number; // epoch ms
  exitCount: number;
  timer: NodeJS.Timeout;
}

export class FullscreenTimerService {
  private static activeTimers = new Map<string, ActiveCountdown>();

  private static getKey(userId: string, roundId: string, kind: ViolationTimerKind = 'FULLSCREEN_EXIT'): string {
    return `${kind}:${userId}:${roundId}`;
  }

  private static startCountdownByKind(
    kind: ViolationTimerKind,
    userId: string,
    roundId: string,
    contestId: string,
    userEmail: string,
    violationCount: number
  ): { deadline: string; countdownSeconds: number } {
    const cfg = TIMER_CONFIG[kind];
    const key = this.getKey(userId, roundId, kind);

    const existing = this.activeTimers.get(key);
    if (existing) {
      const remainingSeconds = Math.max(0, Math.ceil((existing.deadline - Date.now()) / 1000));
      return {
        deadline: new Date(existing.deadline).toISOString(),
        countdownSeconds: remainingSeconds,
      };
    }

    const deadline = Date.now() + cfg.durationMs;

    // Schedule server auto-finalization with 500ms grace window for network latency
    const timer = setTimeout(async () => {
      try {
        const current = FullscreenTimerService.activeTimers.get(key);
        if (!current) return;
        FullscreenTimerService.activeTimers.delete(key);

        logger.security(
          `${cfg.label} ${cfg.countdownSeconds}-second return deadline expired for user ${userId} in round ${roundId}. Auto-submitting round.`,
          'FullscreenTimerService'
        );

        await ContestService.finalizeParticipantRound(
          userId,
          roundId,
          contestId,
          cfg.reason,
          userEmail
        );

        try {
          io.to(`user:${userId}`).emit('round:auto_submitted', {
            roundId,
            reason: cfg.reason,
            timeout: true,
          });
          io.to('admin:monitoring').emit('violation:timeout', {
            userId,
            roundId,
            contestId,
            type: kind,
            timestamp: new Date().toISOString(),
          });
        } catch {
          // Non-blocking socket error
        }
      } catch (err) {
        logger.error(`Error auto-finalizing on ${cfg.label.toLowerCase()} timeout`, 'FullscreenTimerService', {
          userId,
          roundId,
          kind,
          error: String(err),
        });
      }
    }, cfg.durationMs + 500);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    FullscreenTimerService.activeTimers.set(key, {
      kind,
      userId,
      roundId,
      contestId,
      userEmail,
      deadline,
      exitCount: violationCount,
      timer,
    });

    return {
      deadline: new Date(deadline).toISOString(),
      countdownSeconds: cfg.countdownSeconds,
    };
  }

  private static async resolveCountdownByKind(
    kind: ViolationTimerKind,
    userId: string,
    roundId: string
  ): Promise<{ resumed: boolean; isAutoSubmitted: boolean; isLocked: boolean; message: string }> {
    const cfg = TIMER_CONFIG[kind];
    const key = this.getKey(userId, roundId, kind);
    const entry = this.activeTimers.get(key);

    const progress = await prisma.participantRoundProgress.findUnique({
      where: {
        userId_roundId: { userId, roundId },
      },
    });

    if (progress?.status === 'SUBMITTED' || progress?.status === 'LOCKED') {
      if (entry) {
        clearTimeout(entry.timer);
        FullscreenTimerService.activeTimers.delete(key);
      }
      return {
        resumed: false,
        isAutoSubmitted: true,
        isLocked: true,
        message: 'Your round has been automatically submitted and locked.',
      };
    }

    if (entry) {
      const now = Date.now();
      // Allow 1000ms grace window for network transmission
      if (now <= entry.deadline + 1000) {
        clearTimeout(entry.timer);
        FullscreenTimerService.activeTimers.delete(key);
        logger.info(
          `User ${userId} resolved ${kind} in round ${roundId} within deadline. Exam resumed.`,
          'FullscreenTimerService'
        );
        return {
          resumed: true,
          isAutoSubmitted: false,
          isLocked: false,
          message: cfg.resumedMessage,
        };
      }

      clearTimeout(entry.timer);
      FullscreenTimerService.activeTimers.delete(key);
      await ContestService.finalizeParticipantRound(
        userId,
        roundId,
        entry.contestId,
        cfg.reason,
        entry.userEmail
      );
      return {
        resumed: false,
        isAutoSubmitted: true,
        isLocked: true,
        message: cfg.expiredMessage,
      };
    }

    return {
      resumed: true,
      isAutoSubmitted: false,
      isLocked: false,
      message: `${cfg.label} active. Contest resumed.`,
    };
  }

  private static async handleTimeoutByKind(
    kind: ViolationTimerKind,
    userId: string,
    roundId: string,
    contestId: string,
    userEmail: string
  ): Promise<{ isAutoSubmitted: boolean; isLocked: boolean; message: string; reason: FinalizationReason }> {
    const cfg = TIMER_CONFIG[kind];
    const key = this.getKey(userId, roundId, kind);
    const entry = this.activeTimers.get(key);
    if (entry) {
      clearTimeout(entry.timer);
      this.activeTimers.delete(key);
    }

    await ContestService.finalizeParticipantRound(userId, roundId, contestId, cfg.reason, userEmail);

    return {
      isAutoSubmitted: true,
      isLocked: true,
      message: cfg.expiredMessage,
      reason: cfg.reason,
    };
  }

  /**
   * Start 5-second countdown for a participant who exited fullscreen.
   */
  static startCountdown(
    userId: string,
    roundId: string,
    contestId: string,
    userEmail: string,
    exitCount: number
  ): { deadline: string; countdownSeconds: number } {
    return this.startCountdownByKind('FULLSCREEN_EXIT', userId, roundId, contestId, userEmail, exitCount);
  }

  /**
   * Start 5-second countdown for a participant who switched tabs / hid the contest page.
   */
  static startTabCountdown(
    userId: string,
    roundId: string,
    contestId: string,
    userEmail: string,
    tabSwitchCount: number
  ): { deadline: string; countdownSeconds: number } {
    return this.startCountdownByKind('TAB_SWITCH', userId, roundId, contestId, userEmail, tabSwitchCount);
  }

  /**
   * Cancel countdown if participant returns to fullscreen within 5 seconds.
   */
  static async resolveFullscreen(
    userId: string,
    roundId: string
  ): Promise<{ resumed: boolean; isAutoSubmitted: boolean; isLocked: boolean; message: string }> {
    return this.resolveCountdownByKind('FULLSCREEN_EXIT', userId, roundId);
  }

  /**
   * Cancel tab-switch countdown if participant returns within 5 seconds.
   */
  static async resolveTabReturn(
    userId: string,
    roundId: string
  ): Promise<{ resumed: boolean; isAutoSubmitted: boolean; isLocked: boolean; message: string }> {
    return this.resolveCountdownByKind('TAB_SWITCH', userId, roundId);
  }

  /**
   * Explicit client timeout trigger when 5-second fullscreen countdown reaches 0.
   */
  static async handleTimeout(
    userId: string,
    roundId: string,
    contestId: string,
    userEmail: string
  ): Promise<{ isAutoSubmitted: boolean; isLocked: boolean; message: string }> {
    return this.handleTimeoutByKind('FULLSCREEN_EXIT', userId, roundId, contestId, userEmail);
  }

  /**
   * Explicit client timeout trigger when 5-second tab-switch countdown reaches 0.
   */
  static async handleTabTimeout(
    userId: string,
    roundId: string,
    contestId: string,
    userEmail: string
  ): Promise<{ isAutoSubmitted: boolean; isLocked: boolean; message: string }> {
    return this.handleTimeoutByKind('TAB_SWITCH', userId, roundId, contestId, userEmail);
  }

  /**
   * Cancel and clear any countdown for this user/round (e.g. on manual submit or 3rd violation).
   */
  static clearCountdown(userId: string, roundId: string, kind?: ViolationTimerKind): void {
    const kinds: ViolationTimerKind[] = kind ? [kind] : ['FULLSCREEN_EXIT', 'TAB_SWITCH'];
    for (const k of kinds) {
      const key = this.getKey(userId, roundId, k);
      const entry = this.activeTimers.get(key);
      if (entry) {
        clearTimeout(entry.timer);
        FullscreenTimerService.activeTimers.delete(key);
      }
    }
  }

  /**
   * Clear all active countdowns belonging to a user (e.g. upon Logout from Other Device).
   */
  static clearAllUserCountdowns(userId: string): void {
    for (const [key, entry] of this.activeTimers.entries()) {
      if (entry.userId === userId) {
        clearTimeout(entry.timer);
        this.activeTimers.delete(key);
      }
    }
  }

  /**
   * Get active countdown info if one is running.
   */
  static getActiveCountdown(
    userId: string,
    roundId: string,
    kind: ViolationTimerKind = 'FULLSCREEN_EXIT'
  ): { active: boolean; kind?: ViolationTimerKind; deadline?: string; remainingSeconds?: number } {
    const key = this.getKey(userId, roundId, kind);
    const entry = this.activeTimers.get(key);
    if (!entry) return { active: false };

    const remainingMs = entry.deadline - Date.now();
    if (remainingMs <= 0) {
      return { active: false };
    }

    return {
      active: true,
      kind,
      deadline: new Date(entry.deadline).toISOString(),
      remainingSeconds: Math.ceil(remainingMs / 1000),
    };
  }

  /**
   * Get the most urgent active countdown across both FULLSCREEN_EXIT and TAB_SWITCH
   * so clients can rehydrate cleanly after refresh or reconnect.
   */
  static getAnyActiveCountdown(
    userId: string,
    roundId: string
  ): { active: boolean; kind?: ViolationTimerKind; deadline?: string; remainingSeconds?: number } {
    const fs = this.getActiveCountdown(userId, roundId, 'FULLSCREEN_EXIT');
    const tab = this.getActiveCountdown(userId, roundId, 'TAB_SWITCH');

    if (fs.active && tab.active) {
      const fsTime = new Date(fs.deadline!).getTime();
      const tabTime = new Date(tab.deadline!).getTime();
      return fsTime <= tabTime ? fs : tab;
    }
    if (fs.active) return fs;
    if (tab.active) return tab;
    return { active: false };
  }
}
