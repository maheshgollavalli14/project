import crypto from 'crypto';

/**
 * Performs an unbiased Fisher-Yates shuffle using Node's CSPRNG (crypto.randomInt).
 * Never mutates the input array.
 */
export function secureShuffle<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

/**
 * Reconciles a participant's persisted questionOrder against the currently eligible
 * (published) question IDs for a round.
 * - Preserves the exact saved order for all still-eligible questions.
 * - Drops IDs that are no longer published/present in the round.
 * - Securely shuffles and appends any newly added eligible questions (or initializes if empty).
 */
export function reconcileQuestionOrder(
  savedOrder: readonly string[],
  eligibleQuestionIds: readonly string[]
): { orderedIds: string[]; changed: boolean } {
  const eligibleSet = new Set(eligibleQuestionIds);
  const seen = new Set<string>();
  const preserved: string[] = [];

  for (const qId of savedOrder) {
    if (eligibleSet.has(qId) && !seen.has(qId)) {
      seen.add(qId);
      preserved.push(qId);
    }
  }

  const missing = eligibleQuestionIds.filter((qId) => !seen.has(qId));
  const newlyShuffled = missing.length > 0 ? secureShuffle(missing) : [];
  const orderedIds = [...preserved, ...newlyShuffled];

  const changed =
    orderedIds.length !== savedOrder.length ||
    orderedIds.some((id, idx) => id !== savedOrder[idx]);

  return { orderedIds, changed };
}

/**
 * Reorders question objects according to the participant's assigned ID order and
 * sets sequential 1-based display orderNumber values on the returned copies without
 * mutating original database records.
 */
export function orderQuestionsByIds<T extends { id: string; orderNumber?: number }>(
  questions: readonly T[],
  orderedIds: readonly string[]
): T[] {
  const byId = new Map<string, T>();
  for (const q of questions) {
    byId.set(q.id, q);
  }

  const ordered: T[] = [];
  const seen = new Set<string>();

  for (const id of orderedIds) {
    const item = byId.get(id);
    if (item && !seen.has(id)) {
      seen.add(id);
      ordered.push({ ...item, orderNumber: ordered.length + 1 });
    }
  }

  // Fallback for any unexpected question not present in orderedIds
  for (const q of questions) {
    if (!seen.has(q.id)) {
      seen.add(q.id);
      ordered.push({ ...q, orderNumber: ordered.length + 1 });
    }
  }

  return ordered;
}
