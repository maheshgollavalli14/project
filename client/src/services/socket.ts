import { useEffect } from 'react';
import { io, Socket } from 'socket.io-client';
import { useAuthStore } from '../stores/authStore.js';
import { useContestStore } from '../stores/contestStore.js';

const SOCKET_URL =
  import.meta.env?.VITE_SOCKET_URL ||
  (typeof window !== 'undefined' ? window.location.origin : '');

let socket: Socket | null = null;
let activeToken: string | null = null;
let targetContestId: string | null = null;
let joinedContestId: string | null = null;
let activeConsumers = 0;
let releaseTimer: ReturnType<typeof setTimeout> | null = null;

function readAuthToken(): string | null {
  const storeToken = useAuthStore.getState().token;
  if (storeToken) return storeToken;
  return typeof window !== 'undefined' ? localStorage.getItem('cb_token') : null;
}

function updateContestRoundSnapshot(
  roundId: string,
  patch: { status?: string; remainingSeconds?: number }
) {
  const state = useContestStore.getState();
  if (state.contest?.rounds) {
    const updatedRounds = state.contest.rounds.map((r: any) =>
      r.id === roundId ? { ...r, ...patch } : r
    );
    state.setContest({ ...state.contest, rounds: updatedRounds });
  }
}

export function getSocket(contestId?: string): Socket | null {
  const authState = useAuthStore.getState();
  const token = readAuthToken();

  if (!authState.isAuthenticated || !token) {
    return null;
  }

  if (contestId) {
    targetContestId = contestId;
  }

  // Rotate socket cleanly if the authenticated session token changed
  if (socket && activeToken && activeToken !== token) {
    disconnectSocket();
  }

  if (!socket) {
    activeToken = token;
    socket = io(SOCKET_URL, {
      auth: (cb) => {
        cb({ token: readAuthToken() });
      },
      withCredentials: true,
      autoConnect: true,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1500,
      reconnectionDelayMax: 10000,
    });

    socket.on('connect', () => {
      console.log('⚡ Socket connected to CODEBREAK real-time engine');
      const cid = targetContestId || useContestStore.getState().contest?.id || null;
      if (cid) {
        joinedContestId = cid;
        socket?.emit('contest:join', { contestId: cid });
      } else {
        socket?.emit('contest:sync-timer');
      }
    });

    socket.on(
      'contest:time-update',
      (payload: { roundId?: string; remainingSeconds?: number; status?: string }) => {
        if (typeof payload?.remainingSeconds === 'number') {
          const safeSeconds = Math.max(0, payload.remainingSeconds);
          const state = useContestStore.getState();

          if (!state.activeRound || !payload.roundId || state.activeRound.id === payload.roundId) {
            state.setRemainingSeconds(safeSeconds);
          }

          if (payload.roundId) {
            updateContestRoundSnapshot(payload.roundId, {
              remainingSeconds: safeSeconds,
              ...(payload.status ? { status: payload.status } : {}),
            });
          }
        }
      }
    );

    socket.on(
      'contest:round-started',
      (payload: { roundId?: string; remainingSeconds?: number; status?: string }) => {
        if (payload?.roundId) {
          const state = useContestStore.getState();
          const safeSeconds =
            typeof payload.remainingSeconds === 'number' ? Math.max(0, payload.remainingSeconds) : undefined;

          updateContestRoundSnapshot(payload.roundId, {
            status: 'ACTIVE',
            ...(safeSeconds !== undefined ? { remainingSeconds: safeSeconds } : {}),
          });

          if (state.activeRound?.id === payload.roundId) {
            state.setActiveRound({
              ...state.activeRound,
              status: 'ACTIVE' as any,
              ...(safeSeconds !== undefined ? { remainingSeconds: safeSeconds } : {}),
            } as any);
            if (safeSeconds !== undefined) {
              state.setRemainingSeconds(safeSeconds);
            }
          }
        }
      }
    );

    socket.on('contest:round-ended', (payload: { roundId?: string }) => {
      const state = useContestStore.getState();
      if (payload?.roundId) {
        updateContestRoundSnapshot(payload.roundId, {
          status: 'COMPLETED',
          remainingSeconds: 0,
        });
      }
      if (!payload?.roundId || state.activeRound?.id === payload.roundId) {
        if (state.activeRound) {
          state.setActiveRound({
            ...state.activeRound,
            status: 'COMPLETED' as any,
            remainingSeconds: 0,
          } as any);
        }
        state.setRemainingSeconds(0);
      }
    });

    socket.on('disconnect', (reason) => {
      joinedContestId = null;
      console.warn('Socket disconnected:', reason);
    });

    socket.on('session:revoked', (payload?: { reason?: string }) => {
      console.warn('Session revoked by server:', payload?.reason);
      if (socket) {
        socket.io.opts.reconnection = false;
      }
      disconnectSocket();
      useAuthStore.getState().setUser(null);
      if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
        window.location.href = '/login';
      }
    });

    socket.on('connect_error', (error) => {
      console.warn('Socket connection error:', error.message);
      if (error.message === 'SESSION_INVALID' || error.message === 'INVALID_TOKEN') {
        if (socket) {
          socket.io.opts.reconnection = false;
        }
        disconnectSocket();
      }
    });
  } else if (socket.connected) {
    const cid = contestId || targetContestId || useContestStore.getState().contest?.id || null;
    if (cid && cid !== joinedContestId) {
      joinedContestId = cid;
      socket.emit('contest:join', { contestId: cid });
    } else if (contestId) {
      socket.emit('contest:sync-timer');
    }
  }

  return socket;
}

export function syncContestTimer(contestId?: string) {
  const s = getSocket(contestId);
  if (s?.connected) {
    if (contestId && contestId !== joinedContestId) {
      joinedContestId = contestId;
      s.emit('contest:join', { contestId });
    } else {
      s.emit('contest:sync-timer');
    }
  }
}

export function acquireContestSocket(contestId?: string): Socket | null {
  if (releaseTimer) {
    clearTimeout(releaseTimer);
    releaseTimer = null;
  }
  activeConsumers += 1;
  return getSocket(contestId);
}

export function releaseContestSocket() {
  activeConsumers = Math.max(0, activeConsumers - 1);
  if (activeConsumers === 0 && !releaseTimer) {
    releaseTimer = setTimeout(() => {
      releaseTimer = null;
      if (activeConsumers === 0) {
        disconnectSocket();
      }
    }, 250);
  }
}

export function useContestSocket(contestId?: string) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const token = useAuthStore((s) => s.token);

  useEffect(() => {
    if (!isAuthenticated || !token) {
      return;
    }
    acquireContestSocket(contestId);
    return () => {
      releaseContestSocket();
    };
  }, [isAuthenticated, token, contestId]);
}

export function disconnectSocket() {
  if (releaseTimer) {
    clearTimeout(releaseTimer);
    releaseTimer = null;
  }
  activeConsumers = 0;
  activeToken = null;
  targetContestId = null;
  joinedContestId = null;

  if (socket) {
    socket.removeAllListeners();
    socket.disconnect();
    socket = null;
  }
}

export interface ExecutionStatusEvent {
  jobId: string;
  questionId: string;
  mode: 'RUN' | 'SUBMIT';
  language: string;
  status: 'QUEUED' | 'COMPILING' | 'EXECUTING' | 'COMPLETED' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED';
  queuePosition: number;
  estimatedWaitMs: number;
  attempts: number;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  queueWaitMs?: number;
  error?: string;
  errorCode?: string;
  data?: Record<string, any>;
}

/**
 * Subscribe to real-time owner-scoped execution queue status updates
 * (Queued, Compiling, Executing, Completed, Failed, Timed out, Cancelled).
 */
export function useExecutionStatus(
  handler: (event: ExecutionStatusEvent) => void,
  contestId?: string
) {
  useEffect(() => {
    const s = getSocket(contestId);
    if (!s) return;
    const listener = (payload: ExecutionStatusEvent) => handler(payload);
    s.on('execution:status', listener);
    return () => {
      s.off('execution:status', listener);
    };
  }, [handler, contestId]);
}
