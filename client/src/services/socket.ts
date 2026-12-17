import { io, Socket } from 'socket.io-client';
import { useContestStore } from '../stores/contestStore.js';

const SOCKET_URL = import.meta.env.VITE_SOCKET_URL || window.location.origin;

let socket: Socket | null = null;

export function getSocket(): Socket {
  if (!socket) {
    const token = typeof window !== 'undefined' ? localStorage.getItem('cb_token') : null;
    socket = io(SOCKET_URL, {
      auth: { token },
      withCredentials: true,
      autoConnect: true,
      reconnection: true,
      reconnectionAttempts: 10,
      reconnectionDelay: 2000,
    });

    socket.on('connect', () => {
      console.log('⚡ Socket connected to CODEBREAK real-time engine');
      const activeContestId = useContestStore.getState().contest?.id;
      if (activeContestId) {
        socket?.emit('contest:join', { contestId: activeContestId });
      } else {
        socket?.emit('contest:sync-timer');
      }
    });

    socket.on('contest:time-update', (payload: { roundId?: string; remainingSeconds?: number }) => {
      if (typeof payload?.remainingSeconds === 'number') {
        const state = useContestStore.getState();
        if (!state.activeRound || !payload.roundId || state.activeRound.id === payload.roundId) {
          state.setRemainingSeconds(payload.remainingSeconds);
        }
      }
    });

    socket.on('disconnect', (reason) => {
      console.warn('Socket disconnected:', reason);
    });

    socket.on('connect_error', (error) => {
      console.warn('Socket connection error:', error.message);
    });
  }

  return socket;
}

export function disconnectSocket() {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
}
