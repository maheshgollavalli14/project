import React, { useEffect, useState, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../services/api.js';
import { useContestStore } from '../stores/contestStore.js';
import { useAuthStore } from '../stores/authStore.js';
import { ShieldAlert, Maximize2, AlertTriangle, ArrowLeft, Lock, Clock } from 'lucide-react';
import { GradientButton } from './ui/GradientButton.js';

interface AntiCheatGuardProps {
  contestId: string;
  roundId?: string;
  questionId?: string;
  enableFullscreen?: boolean;
  allowEditorPaste?: boolean;
  initialExitCount?: number;
  onBeforeFullscreenExit?: () => Promise<void>;
  onAutoSubmit?: () => void;
}

type TimedViolationKind = 'FULLSCREEN_EXIT' | 'TAB_SWITCH';

const TIMED_WARNING_SECONDS: Record<TimedViolationKind, number> = {
  FULLSCREEN_EXIT: 5,
  TAB_SWITCH: 5,
};

interface ToastNotification {
  id: string;
  type: string;
  message: string;
}

export const AntiCheatGuard: React.FC<AntiCheatGuardProps> = ({
  contestId,
  roundId,
  questionId,
  enableFullscreen = true,
  allowEditorPaste = false,
  initialExitCount = 0,
  onBeforeFullscreenExit,
  onAutoSubmit,
}) => {
  const navigate = useNavigate();
  const { user } = useAuthStore();
  const { incrementViolations } = useContestStore();

  const [isFullscreen, setIsFullscreen] = useState(Boolean(document.fullscreenElement));
  const [fullscreenBlocked, setFullscreenBlocked] = useState(false);
  const [hasEnteredFullscreen, setHasEnteredFullscreen] = useState(false);

  // Authoritative server-synced violation counts
  const [fullscreenCount, setFullscreenCount] = useState<number>(initialExitCount);
  const [tabSwitchCount, setTabSwitchCount] = useState<number>(0);
  const [isAutoSubmitted, setIsAutoSubmitted] = useState<boolean>(initialExitCount >= 3);

  // Return Countdown State (5s for FULLSCREEN_EXIT, 5s for TAB_SWITCH)
  const [activeTimedKind, setActiveTimedKind] = useState<TimedViolationKind>('FULLSCREEN_EXIT');
  const [countdownSeconds, setCountdownSeconds] = useState<number>(TIMED_WARNING_SECONDS.FULLSCREEN_EXIT);
  const [isTimeout, setIsTimeout] = useState<boolean>(false);

  // Modals for major events (FULLSCREEN_EXIT, TAB_SWITCH, DEVTOOLS)
  const [warningModalOpen, setWarningModalOpen] = useState(false);
  const [warningMessage, setWarningMessage] = useState('');
  const [warningType, setWarningType] = useState('');

  // Toasts are for minor events (BLUR, COPY, PASTE, CUT, CONTEXT_MENU)
  const [toasts, setToasts] = useState<ToastNotification[]>([]);

  // Refs for stable event listeners & single-instance countdown control
  const countdownIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const countdownDeadlineRef = useRef<number | null>(null);
  const activeTimedKindRef = useRef<TimedViolationKind | null>(null);
  const timeoutFiredRef = useRef<boolean>(false);
  const lastDisplayedSecRef = useRef<number>(TIMED_WARNING_SECONDS.FULLSCREEN_EXIT);

  const lastViolationTime = useRef<Record<string, number>>({});
  const isNavigatingAwayRef = useRef(false);
  const isPageUnloadingRef = useRef(false);
  const isMountedRef = useRef(true);
  const fullscreenExitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startingFullscreenExitRef = useRef(false);
  const resolvingFullscreenRef = useRef(false);
  const resolvingTabRef = useRef(false);

  // Keep latest props & state in refs so listeners never tear down or read stale closures
  const onBeforeFullscreenExitRef = useRef(onBeforeFullscreenExit);
  onBeforeFullscreenExitRef.current = onBeforeFullscreenExit;

  const onAutoSubmitRef = useRef(onAutoSubmit);
  onAutoSubmitRef.current = onAutoSubmit;

  const questionIdRef = useRef(questionId);
  questionIdRef.current = questionId;

  const fullscreenCountRef = useRef(fullscreenCount);
  fullscreenCountRef.current = fullscreenCount;

  const tabSwitchCountRef = useRef(tabSwitchCount);
  tabSwitchCountRef.current = tabSwitchCount;

  const isAutoSubmittedRef = useRef(isAutoSubmitted);
  isAutoSubmittedRef.current = isAutoSubmitted;

  const isTimeoutRef = useRef(isTimeout);
  isTimeoutRef.current = isTimeout;

  const hasEnteredFullscreenRef = useRef(hasEnteredFullscreen);
  hasEnteredFullscreenRef.current = hasEnteredFullscreen;

  const isAdmin = user?.role === 'ADMIN';

  const stopCountdownInterval = useCallback(() => {
    if (countdownIntervalRef.current !== null) {
      clearInterval(countdownIntervalRef.current);
      countdownIntervalRef.current = null;
    }
  }, []);

  const clearReturnCountdown = useCallback(
    (kind: TimedViolationKind = 'FULLSCREEN_EXIT') => {
      stopCountdownInterval();
      countdownDeadlineRef.current = null;
      activeTimedKindRef.current = null;
      timeoutFiredRef.current = false;
      const resetSec = TIMED_WARNING_SECONDS[kind];
      lastDisplayedSecRef.current = resetSec;
      setCountdownSeconds(resetSec);
    },
    [stopCountdownInterval]
  );

  const triggerTimeoutLock = useCallback(
    (kind: TimedViolationKind) => {
      if (timeoutFiredRef.current) return;
      timeoutFiredRef.current = true;
      stopCountdownInterval();
      countdownDeadlineRef.current = null;
      activeTimedKindRef.current = null;
      lastDisplayedSecRef.current = 0;

      const timeoutEndpoint =
        kind === 'TAB_SWITCH' ? '/api/violations/tab-timeout' : '/api/violations/fullscreen-timeout';

      setCountdownSeconds(0);
      setIsTimeout(true);
      isTimeoutRef.current = true;
      setIsAutoSubmitted(true);
      isAutoSubmittedRef.current = true;
      setWarningType(kind);
      setActiveTimedKind(kind);
      setWarningModalOpen(true);

      api.post(timeoutEndpoint, { roundId, contestId }).catch(() => {});
      if (onAutoSubmitRef.current) {
        onAutoSubmitRef.current();
      }
    },
    [roundId, contestId, stopCountdownInterval]
  );

  const syncCountdownTick = useCallback(() => {
    if (isNavigatingAwayRef.current || !isMountedRef.current) {
      stopCountdownInterval();
      return;
    }
    const deadline = countdownDeadlineRef.current;
    const activeKind = activeTimedKindRef.current;
    if (!deadline || !activeKind) {
      stopCountdownInterval();
      return;
    }

    const remainingMs = deadline - Date.now();
    const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));

    if (remainingSec !== lastDisplayedSecRef.current) {
      lastDisplayedSecRef.current = remainingSec;
      setCountdownSeconds(remainingSec);
    }

    if (remainingSec <= 0) {
      triggerTimeoutLock(activeKind);
    }
  }, [stopCountdownInterval, triggerTimeoutLock]);

  const startReturnCountdown = useCallback(
    (deadlineMs?: number, kind: TimedViolationKind = 'FULLSCREEN_EXIT', serverRemainingSec?: number) => {
      if (isAutoSubmittedRef.current || isTimeoutRef.current) return;

      const defaultSec = TIMED_WARNING_SECONDS[kind];
      const now = Date.now();
      // Anchor to serverRemainingSec when provided to prevent client/server clock skew from freezing the timer at 5
      const incomingDeadline =
        typeof serverRemainingSec === 'number' && Number.isFinite(serverRemainingSec)
          ? now + Math.min(defaultSec, Math.max(0, serverRemainingSec)) * 1000
          : typeof deadlineMs === 'number' && Number.isFinite(deadlineMs)
          ? Math.min(deadlineMs, now + defaultSec * 1000)
          : now + defaultSec * 1000;

      // Prevent duplicate timers or extending an already active deadline for the same kind
      let targetDeadline = incomingDeadline;
      if (
        activeTimedKindRef.current === kind &&
        countdownDeadlineRef.current !== null &&
        countdownDeadlineRef.current > now
      ) {
        targetDeadline = Math.min(countdownDeadlineRef.current, incomingDeadline);
      }

      // Always ensure only one interval runs at a time
      stopCountdownInterval();

      const initialRemaining = Math.max(0, Math.ceil((targetDeadline - now) / 1000));
      activeTimedKindRef.current = kind;
      countdownDeadlineRef.current = targetDeadline;
      timeoutFiredRef.current = false;
      setActiveTimedKind(kind);
      setIsTimeout(false);
      isTimeoutRef.current = false;

      if (initialRemaining <= 0) {
        triggerTimeoutLock(kind);
        return;
      }

      const clampedInitial = Math.min(defaultSec, initialRemaining);
      lastDisplayedSecRef.current = clampedInitial;
      setCountdownSeconds(clampedInitial);

      countdownIntervalRef.current = setInterval(() => {
        syncCountdownTick();
      }, 200);
    },
    [stopCountdownInterval, syncCountdownTick, triggerTimeoutLock]
  );

  const showToast = useCallback((msg: string, type: string, duration = 3500) => {
    const id = `${Date.now()}-${Math.random()}`;
    setToasts((prev) => [...prev.slice(-3), { id, type, message: msg }]);
    setTimeout(() => {
      if (isMountedRef.current) {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }
    }, duration);
  }, []);

  const handleFullscreenReturn = useCallback(async () => {
    if (resolvingFullscreenRef.current) return;
    resolvingFullscreenRef.current = true;

    // Immediately pause local countdown ticking once fullscreen is restored
    const hadActiveFsCountdown = activeTimedKindRef.current === 'FULLSCREEN_EXIT';
    if (hadActiveFsCountdown) {
      stopCountdownInterval();
    }

    try {
      const res = await api.post('/api/violations/fullscreen-return', { roundId, contestId });
      const data = res?.data?.data || res?.data;
      if (typeof data?.fullscreenExitCount === 'number') {
        setFullscreenCount(data.fullscreenExitCount);
        fullscreenCountRef.current = data.fullscreenExitCount;
      }
      if (!isMountedRef.current) return;

      if (data?.resumed) {
        clearReturnCountdown('FULLSCREEN_EXIT');
        setWarningModalOpen(false);
      } else if (data?.isAutoSubmitted || data?.isLocked) {
        clearReturnCountdown('FULLSCREEN_EXIT');
        setWarningType('FULLSCREEN_EXIT');
        setActiveTimedKind('FULLSCREEN_EXIT');
        setIsAutoSubmitted(true);
        isAutoSubmittedRef.current = true;
        setIsTimeout(true);
        isTimeoutRef.current = true;
        setWarningModalOpen(true);
        if (onAutoSubmitRef.current) onAutoSubmitRef.current();
      } else if (hadActiveFsCountdown && countdownDeadlineRef.current && countdownDeadlineRef.current > Date.now()) {
        // Countdown still active (neither resumed nor locked): keep ticking so UI never freezes
        stopCountdownInterval();
        countdownIntervalRef.current = setInterval(() => {
          syncCountdownTick();
        }, 200);
      }
    } catch (err: any) {
      if (!isMountedRef.current) return;
      if (err?.code === 'ROUND_LOCKED' || err?.isLocked || err?.isAutoSubmitted) {
        clearReturnCountdown('FULLSCREEN_EXIT');
        setWarningType('FULLSCREEN_EXIT');
        setActiveTimedKind('FULLSCREEN_EXIT');
        setIsAutoSubmitted(true);
        isAutoSubmittedRef.current = true;
        setIsTimeout(true);
        isTimeoutRef.current = true;
        setWarningModalOpen(true);
        if (onAutoSubmitRef.current) onAutoSubmitRef.current();
      } else if (hadActiveFsCountdown && countdownDeadlineRef.current && countdownDeadlineRef.current > Date.now()) {
        // Network failure while deadline is still running: resume local tick so countdown never freezes
        stopCountdownInterval();
        countdownIntervalRef.current = setInterval(() => {
          syncCountdownTick();
        }, 200);
      }
    } finally {
      resolvingFullscreenRef.current = false;
    }
  }, [roundId, contestId, stopCountdownInterval, clearReturnCountdown, syncCountdownTick]);

  const handleTabReturn = useCallback(async () => {
    if (resolvingTabRef.current) return;
    resolvingTabRef.current = true;

    const hadActiveTabCountdown = activeTimedKindRef.current === 'TAB_SWITCH';
    if (hadActiveTabCountdown) {
      stopCountdownInterval();
    }

    try {
      const res = await api.post('/api/violations/tab-return', { roundId, contestId });
      const data = res?.data?.data || res?.data;
      if (typeof data?.tabSwitchCount === 'number') {
        setTabSwitchCount(data.tabSwitchCount);
        tabSwitchCountRef.current = data.tabSwitchCount;
      }
      if (!isMountedRef.current) return;

      if (data?.resumed) {
        clearReturnCountdown('TAB_SWITCH');
        setWarningModalOpen(false);
        showToast('Returned to contest tab in time. Tab-switch warning recorded.', 'TAB_SWITCH', 3500);
      } else if (data?.isAutoSubmitted || data?.isLocked) {
        clearReturnCountdown('TAB_SWITCH');
        setWarningType('TAB_SWITCH');
        setActiveTimedKind('TAB_SWITCH');
        setIsAutoSubmitted(true);
        isAutoSubmittedRef.current = true;
        setIsTimeout(true);
        isTimeoutRef.current = true;
        setWarningModalOpen(true);
        if (onAutoSubmitRef.current) onAutoSubmitRef.current();
      } else if (hadActiveTabCountdown && countdownDeadlineRef.current && countdownDeadlineRef.current > Date.now()) {
        stopCountdownInterval();
        countdownIntervalRef.current = setInterval(() => {
          syncCountdownTick();
        }, 200);
      }
    } catch (err: any) {
      if (!isMountedRef.current) return;
      if (err?.code === 'ROUND_LOCKED' || err?.isLocked || err?.isAutoSubmitted) {
        clearReturnCountdown('TAB_SWITCH');
        setWarningType('TAB_SWITCH');
        setActiveTimedKind('TAB_SWITCH');
        setIsAutoSubmitted(true);
        isAutoSubmittedRef.current = true;
        setIsTimeout(true);
        isTimeoutRef.current = true;
        setWarningModalOpen(true);
        if (onAutoSubmitRef.current) onAutoSubmitRef.current();
      } else if (hadActiveTabCountdown && countdownDeadlineRef.current && countdownDeadlineRef.current > Date.now()) {
        stopCountdownInterval();
        countdownIntervalRef.current = setInterval(() => {
          syncCountdownTick();
        }, 200);
      }
    } finally {
      resolvingTabRef.current = false;
    }
  }, [roundId, contestId, stopCountdownInterval, clearReturnCountdown, showToast, syncCountdownTick]);

  // Synchronize initialExitCount if it updates from parent load
  useEffect(() => {
    if (initialExitCount != null && initialExitCount > 0) {
      setFullscreenCount(initialExitCount);
      fullscreenCountRef.current = initialExitCount;
      if (initialExitCount >= 3) {
        setIsAutoSubmitted(true);
        isAutoSubmittedRef.current = true;
      }
    }
  }, [initialExitCount]);

  // Rehydrate any active server-authoritative countdown on mount or reconnect (browser refresh resilience)
  useEffect(() => {
    if (isAdmin || !roundId) return;

    const hydrateActiveCountdown = async () => {
      try {
        const res = await api.get(`/api/violations/active-countdown?roundId=${encodeURIComponent(roundId)}`);
        const data = res?.data?.data || res?.data;
        if (!isMountedRef.current || !data) return;

        if (typeof data.fullscreenExitCount === 'number') {
          setFullscreenCount(data.fullscreenExitCount);
          fullscreenCountRef.current = data.fullscreenExitCount;
        }
        if (typeof data.tabSwitchCount === 'number') {
          setTabSwitchCount(data.tabSwitchCount);
          tabSwitchCountRef.current = data.tabSwitchCount;
        }

        if (data.isLocked || data.isAutoSubmitted) {
          clearReturnCountdown();
          setIsAutoSubmitted(true);
          isAutoSubmittedRef.current = true;
          setIsTimeout(true);
          isTimeoutRef.current = true;
          setWarningModalOpen(true);
          if (onAutoSubmitRef.current) onAutoSubmitRef.current();
          return;
        }

        if (data.active && data.deadline && (data.kind === 'FULLSCREEN_EXIT' || data.kind === 'TAB_SWITCH')) {
          const deadlineMs = new Date(data.deadline).getTime();
          if (Number.isFinite(deadlineMs)) {
            setWarningType(data.kind);
            setActiveTimedKind(data.kind);
            setWarningModalOpen(true);
            setHasEnteredFullscreen(true);
            hasEnteredFullscreenRef.current = true;
            startReturnCountdown(deadlineMs, data.kind);
          }
        }
      } catch {
        // Non-blocking sync failure
      }
    };

    hydrateActiveCountdown();
    window.addEventListener('online', hydrateActiveCountdown);
    return () => {
      window.removeEventListener('online', hydrateActiveCountdown);
    };
  }, [isAdmin, roundId, clearReturnCountdown, startReturnCountdown]);

  const reportViolation = useCallback(
    async (type: string, metadata: any = {}) => {
      if (isAdmin) return null;

      const now = Date.now();
      const throttleMs = type === 'TAB_SWITCH' ? 1200 : 2500;
      if (lastViolationTime.current[type] && now - lastViolationTime.current[type] < throttleMs) {
        return null;
      }
      lastViolationTime.current[type] = now;

      try {
        incrementViolations();
        const res = await api.post('/api/violations', {
          contestId,
          roundId,
          questionId: questionIdRef.current,
          type,
          metadata: {
            ...metadata,
            timestamp: new Date().toISOString(),
            screenResolution: `${window.screen.width}x${window.screen.height}`,
            viewport: `${window.innerWidth}x${window.innerHeight}`,
          },
        });
        return res;
      } catch (e: any) {
        if (e?.code === 'ROUND_LOCKED' || e?.isLocked) {
          setIsAutoSubmitted(true);
          isAutoSubmittedRef.current = true;
          return { data: { isAutoSubmitted: true, isLocked: true, fullscreenExitCount: 3 } };
        }
        return null;
      }
    },
    [isAdmin, contestId, roundId, incrementViolations]
  );

  const triggerModalWarning = useCallback(
    (msg: string, type: string) => {
      if (isAdmin) return;
      setWarningMessage(msg);
      setWarningType(type);
      setWarningModalOpen(true);
      reportViolation(type, { message: msg });
    },
    [isAdmin, reportViolation]
  );

  /**
   * Request real browser fullscreen on documentElement and strictly verify document.fullscreenElement !== null
   */
  const handleEnterFullscreen = useCallback(() => {
    if (isAutoSubmittedRef.current || fullscreenCountRef.current >= 3 || isTimeoutRef.current) return;

    const elem = document.documentElement;
    const requestMethod =
      elem.requestFullscreen ||
      (elem as any).webkitRequestFullscreen ||
      (elem as any).mozRequestFullScreen ||
      (elem as any).msRequestFullscreen;

    if (requestMethod) {
      Promise.resolve(requestMethod.call(elem))
        .then(() => {
          if (document.fullscreenElement !== null) {
            setIsFullscreen(true);
            setFullscreenBlocked(false);
            setHasEnteredFullscreen(true);
            hasEnteredFullscreenRef.current = true;
            handleFullscreenReturn();
          }
        })
        .catch((err) => {
          console.warn('Fullscreen request failed or was dismissed:', err);
        });
    }
  }, [handleFullscreenReturn]);

  // Initial mount: Check fullscreen and attempt automatic fullscreen
  useEffect(() => {
    if (isAdmin || !enableFullscreen) return;

    if (document.fullscreenElement !== null) {
      setIsFullscreen(true);
      setFullscreenBlocked(false);
      setHasEnteredFullscreen(true);
      hasEnteredFullscreenRef.current = true;
      return;
    }

    const elem = document.documentElement;
    const requestMethod =
      elem.requestFullscreen ||
      (elem as any).webkitRequestFullscreen ||
      (elem as any).mozRequestFullScreen ||
      (elem as any).msRequestFullscreen;

    if (requestMethod) {
      Promise.resolve(requestMethod.call(elem))
        .then(() => {
          if (document.fullscreenElement !== null) {
            setIsFullscreen(true);
            setFullscreenBlocked(false);
            setHasEnteredFullscreen(true);
            hasEnteredFullscreenRef.current = true;
          } else {
            setFullscreenBlocked(true);
          }
        })
        .catch(() => {
          setFullscreenBlocked(true);
        });
    } else {
      setFullscreenBlocked(true);
    }
  }, [isAdmin, enableFullscreen]);

  // Navigation & Lifecycle handler (independent of parent callback identity!)
  useEffect(() => {
    isMountedRef.current = true;
    isNavigatingAwayRef.current = false;
    isPageUnloadingRef.current = false;

    const handlePopState = () => {
      isNavigatingAwayRef.current = true;
      if (fullscreenExitTimerRef.current) {
        clearTimeout(fullscreenExitTimerRef.current);
        fullscreenExitTimerRef.current = null;
      }
      clearReturnCountdown();

      // Ensure unsaved draft is persisted before leaving
      if (onBeforeFullscreenExitRef.current) {
        onBeforeFullscreenExitRef.current().catch(() => {});
      }

      // Tell backend to cancel any pending return countdown on intentional Back navigation
      if (roundId) {
        api.post('/api/violations/clear-countdown', { roundId, contestId }).catch(() => {});
      }
    };

    const handlePageShow = () => {
      isPageUnloadingRef.current = false;
      if (countdownDeadlineRef.current && activeTimedKindRef.current) {
        syncCountdownTick();
      }
    };

    window.addEventListener('popstate', handlePopState);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      isNavigatingAwayRef.current = true;
      isMountedRef.current = false;
      if (fullscreenExitTimerRef.current) {
        clearTimeout(fullscreenExitTimerRef.current);
        fullscreenExitTimerRef.current = null;
      }
      stopCountdownInterval();
      // Preserve server-authoritative countdown across page refreshes; clear on intentional unmount/navigation
      if (roundId && !isPageUnloadingRef.current) {
        api.post('/api/violations/clear-countdown', { roundId, contestId }).catch(() => {});
      }
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, [roundId, contestId, clearReturnCountdown, stopCountdownInterval, syncCountdownTick]);

  // Stable event listeners for active contest (never torn down on state changes or parent re-renders)
  useEffect(() => {
    if (isAdmin) return;

    // 1. Fullscreen change listener (5-second countdown)
    const handleFullscreenChange = () => {
      const active = document.fullscreenElement !== null;
      setIsFullscreen(active);

      if (active) {
        if (fullscreenExitTimerRef.current) {
          clearTimeout(fullscreenExitTimerRef.current);
          fullscreenExitTimerRef.current = null;
        }
        setFullscreenBlocked(false);
        setHasEnteredFullscreen(true);
        hasEnteredFullscreenRef.current = true;

        if (!isAutoSubmittedRef.current && fullscreenCountRef.current < 3 && !isTimeoutRef.current) {
          handleFullscreenReturn();
        }
      } else {
        if (isNavigatingAwayRef.current || !isMountedRef.current) {
          return;
        }

        if (fullscreenExitTimerRef.current) {
          clearTimeout(fullscreenExitTimerRef.current);
        }

        // Debounce fullscreen exit handling by 150ms to allow popstate or unmount to register if user pressed Back
        fullscreenExitTimerRef.current = setTimeout(async () => {
          fullscreenExitTimerRef.current = null;
          if (isNavigatingAwayRef.current || !isMountedRef.current) return;
          if (document.fullscreenElement !== null) return;
          if (!enableFullscreen || !hasEnteredFullscreenRef.current) return;

          if (isAutoSubmittedRef.current || fullscreenCountRef.current >= 3 || isTimeoutRef.current) {
            setWarningType('FULLSCREEN_EXIT');
            setWarningModalOpen(true);
            return;
          }

          // If a fullscreen exit countdown is already running, sync & keep warning open without duplicating timers
          if (
            activeTimedKindRef.current === 'FULLSCREEN_EXIT' &&
            countdownDeadlineRef.current !== null &&
            countdownDeadlineRef.current > Date.now()
          ) {
            setWarningType('FULLSCREEN_EXIT');
            setWarningModalOpen(true);
            syncCountdownTick();
            return;
          }

          if (startingFullscreenExitRef.current) return;
          startingFullscreenExitRef.current = true;

          try {
            // Best-effort autosave latest work before reporting violation to server
            if (onBeforeFullscreenExitRef.current) {
              try {
                await Promise.race([
                  onBeforeFullscreenExitRef.current(),
                  new Promise((resolve) => setTimeout(resolve, 800)),
                ]);
              } catch (err) {
                console.warn('Draft save before fullscreen exit error:', err);
              }
            }

            if (isNavigatingAwayRef.current || !isMountedRef.current || document.fullscreenElement !== null) {
              return;
            }

            const result = await reportViolation('FULLSCREEN_EXIT', {
              message: 'Participant exited fullscreen mode',
            });

            if (isNavigatingAwayRef.current || !isMountedRef.current || document.fullscreenElement !== null) {
              return;
            }

            const resData = result?.data?.data || result?.data;
            const countFromServer =
              typeof resData?.fullscreenExitCount === 'number'
                ? resData.fullscreenExitCount
                : result
                ? fullscreenCountRef.current + 1
                : fullscreenCountRef.current;
            setFullscreenCount(countFromServer);
            fullscreenCountRef.current = countFromServer;
            setWarningType('FULLSCREEN_EXIT');
            setActiveTimedKind('FULLSCREEN_EXIT');
            setWarningModalOpen(true);

            if (resData?.isAutoSubmitted || countFromServer >= 3) {
              clearReturnCountdown('FULLSCREEN_EXIT');
              setIsAutoSubmitted(true);
              isAutoSubmittedRef.current = true;
              if (onAutoSubmitRef.current) {
                onAutoSubmitRef.current();
              }
            } else {
              // Exits 1 & 2: Start 5-second server-authoritative return countdown
              const serverDeadline = resData?.deadline;
              const deadlineMs = serverDeadline ? new Date(serverDeadline).getTime() : undefined;
              const serverSec = typeof resData?.countdownSeconds === 'number' ? resData.countdownSeconds : undefined;
              startReturnCountdown(deadlineMs, 'FULLSCREEN_EXIT', serverSec);
            }
          } finally {
            startingFullscreenExitRef.current = false;
          }
        }, 150);
      }
    };

    // 2. Tab switch / Visibility API listener -> Authoritative 5-second return countdown
    const handleVisibilityChange = async () => {
      if (isNavigatingAwayRef.current || !isMountedRef.current) return;

      if (document.hidden) {
        if (isAutoSubmittedRef.current || tabSwitchCountRef.current >= 3 || isTimeoutRef.current) {
          setWarningType('TAB_SWITCH');
          setActiveTimedKind('TAB_SWITCH');
          setWarningModalOpen(true);
          return;
        }

        const result = await reportViolation('TAB_SWITCH', { message: 'Contest tab hidden' });
        if (isNavigatingAwayRef.current || !isMountedRef.current) return;

        const resData = result?.data?.data || result?.data;
        const countFromServer = resData?.tabSwitchCount ?? (tabSwitchCountRef.current + 1);
        setTabSwitchCount(countFromServer);
        tabSwitchCountRef.current = countFromServer;
        setWarningType('TAB_SWITCH');
        setActiveTimedKind('TAB_SWITCH');
        setWarningModalOpen(true);

        if (resData?.isAutoSubmitted || countFromServer >= 3) {
          clearReturnCountdown('TAB_SWITCH');
          setIsAutoSubmitted(true);
          isAutoSubmittedRef.current = true;
          if (onAutoSubmitRef.current) {
            onAutoSubmitRef.current();
          }
        } else {
          const serverDeadline = resData?.deadline;
          const deadlineMs = serverDeadline ? new Date(serverDeadline).getTime() : undefined;
          const serverSec = typeof resData?.countdownSeconds === 'number' ? resData.countdownSeconds : undefined;
          startReturnCountdown(deadlineMs, 'TAB_SWITCH', serverSec);
        }
      } else {
        // Tab became visible again — sync active countdown display & resolve TAB_SWITCH countdown with server
        if (countdownDeadlineRef.current && activeTimedKindRef.current) {
          syncCountdownTick();
        }
        if (
          activeTimedKindRef.current === 'TAB_SWITCH' &&
          !isAutoSubmittedRef.current &&
          tabSwitchCountRef.current < 3 &&
          !isTimeoutRef.current
        ) {
          handleTabReturn();
        }
      }
    };

    // 3. Window focus & blur listeners
    const handleWindowFocus = () => {
      isPageUnloadingRef.current = false;
      if (countdownDeadlineRef.current && activeTimedKindRef.current) {
        syncCountdownTick();
      }
    };

    const handleWindowBlur = () => {
      if (isNavigatingAwayRef.current || !isMountedRef.current) return;
      if (document.hidden) return;
      reportViolation('WINDOW_BLUR', { message: 'Window lost focus' });
      showToast('Warning: Focus loss recorded. Keep focus on the active contest workspace.', 'WINDOW_BLUR', 4000);
    };

    const isAllowedPasteEditor = (target: EventTarget | null): boolean => {
      if (!allowEditorPaste) return false;
      if (target instanceof HTMLElement && target.closest('[data-allow-code-paste="true"]')) {
        return true;
      }
      if (
        document.activeElement instanceof HTMLElement &&
        document.activeElement.closest('[data-allow-code-paste="true"]')
      ) {
        return true;
      }
      return false;
    };

    // 4. Clipboard restrictions: Paste (permitted inside authorized Round 1 / Round 3 code editors)
    const handlePaste = (e: ClipboardEvent) => {
      if (isAllowedPasteEditor(e.target)) {
        return;
      }
      e.preventDefault();
      reportViolation('PASTE', { message: 'Paste attempted' });
      showToast('Copy/Paste is disabled outside authorized code editors.', 'PASTE', 3000);
    };

    // 5. Clipboard restrictions: Copy
    const handleCopy = (e: ClipboardEvent) => {
      e.preventDefault();
      reportViolation('COPY', { message: 'Copy attempted' });
      showToast('Copying contest text or code is disabled during the contest.', 'COPY', 3000);
    };

    // 6. Clipboard restrictions: Cut
    const handleCut = (e: ClipboardEvent) => {
      e.preventDefault();
      reportViolation('CUT', { message: 'Cut attempted' });
      showToast('Cut operation is disabled during the contest.', 'CUT', 3000);
    };

    // 7. Right-Click Context Menu restriction (permitted inside authorized Round 1 / Round 3 code editors)
    const handleContextMenu = (e: MouseEvent) => {
      if (isAllowedPasteEditor(e.target)) {
        return;
      }
      e.preventDefault();
      reportViolation('CONTEXT_MENU', { message: 'Context menu opened' });
      showToast('Right-click context menu is restricted.', 'CONTEXT_MENU', 2500);
    };

    // 8. Suspicious keyboard shortcuts (DevTools, Inspect, View Source)
    const handleKeyDown = (e: KeyboardEvent) => {
      const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
      const cmdKey = isMac ? e.metaKey : e.ctrlKey;

      if (e.key === 'F12') {
        e.preventDefault();
        triggerModalWarning('Developer tools shortcut (F12) is restricted.', 'SUSPICIOUS_KEYBOARD_SHORTCUT');
        return;
      }

      if (cmdKey && e.shiftKey && ['I', 'i', 'J', 'j', 'C', 'c'].includes(e.key)) {
        e.preventDefault();
        triggerModalWarning(
          `Developer tools inspection shortcut (${e.key.toUpperCase()}) is restricted.`,
          'SUSPICIOUS_KEYBOARD_SHORTCUT'
        );
        return;
      }

      if (cmdKey && (e.key === 'u' || e.key === 'U')) {
        e.preventDefault();
        triggerModalWarning('View source shortcut is restricted.', 'SUSPICIOUS_KEYBOARD_SHORTCUT');
        return;
      }
    };

    // 9. Accidental tab close / refresh warning (marks unloading so refresh preserves server countdown)
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      isPageUnloadingRef.current = true;
      e.preventDefault();
      e.returnValue = 'You have an active contest session in progress. Are you sure you want to leave?';
      return e.returnValue;
    };

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleWindowFocus);
    window.addEventListener('blur', handleWindowBlur);
    document.addEventListener('paste', handlePaste);
    document.addEventListener('copy', handleCopy);
    document.addEventListener('cut', handleCut);
    document.addEventListener('contextmenu', handleContextMenu);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      if (fullscreenExitTimerRef.current) {
        clearTimeout(fullscreenExitTimerRef.current);
        fullscreenExitTimerRef.current = null;
      }
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleWindowFocus);
      window.removeEventListener('blur', handleWindowBlur);
      document.removeEventListener('paste', handlePaste);
      document.removeEventListener('copy', handleCopy);
      document.removeEventListener('cut', handleCut);
      document.removeEventListener('contextmenu', handleContextMenu);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [
    isAdmin,
    enableFullscreen,
    allowEditorPaste,
    reportViolation,
    showToast,
    triggerModalWarning,
    handleFullscreenReturn,
    handleTabReturn,
    startReturnCountdown,
    clearReturnCountdown,
    syncCountdownTick,
  ]);

  if (isAdmin) {
    return null;
  }

  // Determine modal state and copy for timed violations (FULLSCREEN_EXIT = 5s, TAB_SWITCH = 5s)
  const isFullscreenViolation = warningType === 'FULLSCREEN_EXIT';
  const isTabViolation = warningType === 'TAB_SWITCH';
  const isTimedViolation = isFullscreenViolation || isTabViolation;
  const activeStrikeCount = isTabViolation ? tabSwitchCount : fullscreenCount;
  const maxCountdownSec = isTabViolation ? TIMED_WARNING_SECONDS.TAB_SWITCH : TIMED_WARNING_SECONDS.FULLSCREEN_EXIT;
  const isFinalViolation = isTimedViolation && (isAutoSubmitted || activeStrikeCount >= 3 || isTimeout);
  const isWarning2 = isTimedViolation && activeStrikeCount === 2 && !isFinalViolation;
  const isWarning1 = isTimedViolation && activeStrikeCount <= 1 && !isFinalViolation;

  return (
    <>
      {/* Floating Toasts for Minor Events (Blur, Copy, Paste, Cut) */}
      <div className="fixed top-5 right-5 z-50 flex flex-col gap-2 pointer-events-none max-w-sm">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className="flex items-center gap-3 px-4 py-3 bg-[#131633]/95 border border-amber-500/40 text-amber-200 rounded-xl shadow-[0_4px_24px_rgba(245,158,11,0.25)] backdrop-blur-xl animate-fadeIn pointer-events-auto"
          >
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            <div className="text-xs">
              <span className="font-semibold block text-white">{toast.type.replace(/_/g, ' ')}</span>
              <span className="text-slate-300 text-[11px]">{toast.message}</span>
            </div>
          </div>
        ))}
      </div>

      {/* Requirement 1: Fullscreen Required Screen when automatic fullscreen is blocked on initial entry */}
      {enableFullscreen && !isFullscreen && fullscreenBlocked && !warningModalOpen && !isAutoSubmitted && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#080a18]/95 backdrop-blur-xl animate-fadeIn">
          <div className="bg-[#101228] border border-purple-500/40 rounded-3xl p-8 max-w-md w-full shadow-[0_0_60px_rgba(139,92,246,0.35)] text-center space-y-6">
            <div className="w-16 h-16 mx-auto rounded-2xl bg-purple-500/15 border border-purple-500/30 flex items-center justify-center text-purple-400">
              <Maximize2 className="w-8 h-8" />
            </div>

            <div className="space-y-2">
              <h2 className="text-2xl font-black text-white tracking-tight">Fullscreen Required</h2>
              <p className="text-xs text-slate-300 leading-relaxed">
                Please enter fullscreen mode to continue the contest.
              </p>
            </div>

            <div className="pt-2">
              <GradientButton
                size="lg"
                className="w-full justify-center"
                onClick={handleEnterFullscreen}
                leftIcon={<Maximize2 className="w-4 h-4" />}
              >
                Enter Fullscreen
              </GradientButton>
            </div>
          </div>
        </div>
      )}

      {/* Warning & Locked Modals during active contest */}
      {warningModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-md animate-fadeIn">
          <div className="bg-[#101228] border border-rose-500/50 rounded-3xl p-6 max-w-md w-full shadow-[0_0_50px_rgba(244,63,94,0.35)] text-center space-y-5">
            {/* Header Icon */}
            <div
              className={`w-16 h-16 mx-auto rounded-2xl flex items-center justify-center ${
                isFinalViolation
                  ? 'bg-rose-950/80 border border-rose-500/60 text-rose-400 shadow-[0_0_30px_rgba(244,63,94,0.4)]'
                  : isWarning2
                  ? 'bg-amber-950/60 border border-amber-500/50 text-amber-400'
                  : 'bg-purple-950/60 border border-purple-500/40 text-purple-400'
              }`}
            >
              {isFinalViolation ? (
                <Lock className="w-9 h-9" />
              ) : (
                <ShieldAlert className="w-9 h-9" />
              )}
            </div>

            {/* Title & Badge */}
            <div className="space-y-1.5">
              <span
                className={`text-[10px] font-mono uppercase tracking-widest font-bold px-2.5 py-0.5 rounded-full inline-block ${
                  isFinalViolation
                    ? 'bg-rose-500/20 text-rose-300 border border-rose-500/30'
                    : isWarning2
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                    : 'bg-purple-500/20 text-purple-300 border border-purple-500/30'
                }`}
              >
                {isFinalViolation
                  ? 'ROUND FINALIZED & LOCKED'
                  : isWarning2
                  ? 'WARNING 2 OF 2 (FINAL WARNING)'
                  : isWarning1
                  ? 'WARNING 1 OF 2'
                  : warningType || 'SECURITY_WARNING'}
              </span>

              <h3 className="text-xl font-black text-white">
                {isFinalViolation
                  ? isTimeout
                    ? isTabViolation
                      ? 'Tab Switch Return Deadline Expired'
                      : 'Fullscreen Return Deadline Expired'
                    : isTabViolation
                    ? 'Maximum Tab-Switch Violations Reached'
                    : 'Maximum Fullscreen Violations Reached'
                  : isWarning2
                  ? isTabViolation
                    ? 'Tab Switch Warning 2'
                    : 'Fullscreen Warning 2'
                  : isWarning1
                  ? isTabViolation
                    ? 'Tab Switch Warning 1'
                    : 'Fullscreen Warning 1'
                  : 'Contest Integrity Notice'}
              </h3>
            </div>

            {/* Exact Required Descriptions */}
            <div className="bg-[#141738] p-4 rounded-xl border border-purple-500/20 text-xs text-slate-200 leading-relaxed text-left space-y-2">
              {isFinalViolation ? (
                <>
                  <p className="font-semibold text-rose-300 text-sm text-center">
                    Your round has been automatically submitted and locked.
                  </p>
                  <p className="text-[11px] text-slate-400 text-center">
                    {isTimeout
                      ? isTabViolation
                        ? 'You did not return to the contest tab within the allowed 5 seconds. This round is now permanently locked and cannot be reopened.'
                        : 'You did not return to fullscreen within the allowed 5 seconds. This round is now permanently locked and cannot be reopened.'
                      : isTabViolation
                      ? 'You have exceeded the maximum of 2 allowed tab-switch warnings (Violation #3). This round is now permanently locked and cannot be reopened.'
                      : 'You have exceeded the maximum of 2 allowed fullscreen warnings (Violation #3). This round is now permanently locked and cannot be reopened.'}
                  </p>
                </>
              ) : isWarning2 ? (
                <p className="text-center font-medium">
                  {isTabViolation
                    ? 'Warning: You switched away from the contest tab again. One more tab switch will automatically submit your round. Return to the contest tab within 5 seconds to continue.'
                    : 'Warning: You exited fullscreen mode again. One more fullscreen exit will automatically submit your round. Return to fullscreen within 5 seconds to continue.'}
                </p>
              ) : isWarning1 ? (
                <p className="text-center font-medium">
                  {isTabViolation
                    ? 'Warning: You switched away from the contest tab. Please return to the contest tab within 5 seconds to continue the contest.'
                    : 'Warning: You exited fullscreen mode. Please return to fullscreen within 5 seconds to continue the contest.'}
                </p>
              ) : (
                <p className="text-center font-medium">{warningMessage}</p>
              )}
            </div>

            {/* Return Countdown Widget for Warnings 1 & 2 (5s Fullscreen, 5s Tab Switch) */}
            {!isFinalViolation && isTimedViolation && (
              <div className="bg-[#0b0d1e] p-4 rounded-2xl border border-rose-500/30 text-center space-y-2">
                <div className="flex items-center justify-center gap-2 text-rose-400">
                  <Clock className="w-4 h-4 animate-spin" style={{ animationDuration: '4s' }} />
                  <span className="text-[11px] font-mono uppercase tracking-wider font-semibold">
                    {isTabViolation ? 'Return to Tab Countdown' : 'Return to Fullscreen Countdown'}
                  </span>
                </div>

                <div className="flex items-center justify-center gap-1.5">
                  <span className="text-4xl font-mono font-black text-rose-400 tabular-nums">
                    {countdownSeconds}
                  </span>
                  <span className="text-xs font-mono font-medium text-rose-300">seconds remaining</span>
                </div>

                <div className="w-full bg-slate-900 rounded-full h-2 overflow-hidden border border-rose-500/20">
                  <div
                    className="bg-gradient-to-r from-rose-500 to-amber-500 h-full transition-all duration-200 ease-linear rounded-full"
                    style={{
                      width: `${Math.max(0, Math.min(100, (countdownSeconds / maxCountdownSec) * 100))}%`,
                    }}
                  />
                </div>
              </div>
            )}

            {/* Violation Status Bar */}
            <div className="bg-rose-950/40 border border-rose-500/20 rounded-xl p-3 text-xs text-rose-300 flex items-center justify-between">
              <span>{isTabViolation ? 'Tab Switches Logged:' : 'Fullscreen Exits Logged:'}</span>
              <span className="font-mono font-bold text-sm text-rose-400">
                {Math.min(3, activeStrikeCount)} / 3
              </span>
            </div>

            {/* Primary Action Button */}
            <div className="pt-2">
              {isFinalViolation ? (
                <GradientButton
                  variant="danger"
                  className="w-full justify-center"
                  onClick={() => navigate('/dashboard')}
                  leftIcon={<ArrowLeft className="w-4 h-4" />}
                >
                  Return to Dashboard
                </GradientButton>
              ) : isTabViolation ? (
                <GradientButton
                  variant={isWarning2 ? 'danger' : 'primary'}
                  className="w-full justify-center"
                  onClick={handleTabReturn}
                >
                  I Am Back in the Contest Tab
                </GradientButton>
              ) : (
                <GradientButton
                  variant={isWarning2 ? 'danger' : 'primary'}
                  className="w-full justify-center"
                  onClick={handleEnterFullscreen}
                  leftIcon={<Maximize2 className="w-4 h-4" />}
                >
                  Return to Fullscreen
                </GradientButton>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
