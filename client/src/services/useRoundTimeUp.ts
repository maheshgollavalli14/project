import { useEffect, useRef } from 'react';
import { useContestStore } from '../stores/contestStore.js';

/**
 * Calls onTimeUp once when the running round reaches zero or an organiser ends it.
 * The server accepts drafts for a few seconds after the end, so the last keystrokes can be saved.
 */
export function useRoundTimeUp(roundId: string | undefined, onTimeUp: () => void) {
  const remainingSeconds = useContestStore((s) => s.remainingSeconds);
  const activeRound = useContestStore((s) => s.activeRound);
  const sawTimeLeft = useRef(false);
  const fired = useRef(false);
  const handler = useRef(onTimeUp);
  handler.current = onTimeUp;

  useEffect(() => {
    if (!roundId || activeRound?.id !== roundId || fired.current) return;
    if (remainingSeconds > 0 && activeRound.status === 'ACTIVE') {
      sawTimeLeft.current = true;
      return;
    }
    if (sawTimeLeft.current) {
      fired.current = true;
      handler.current();
    }
  }, [roundId, activeRound?.id, activeRound?.status, remainingSeconds]);
}
