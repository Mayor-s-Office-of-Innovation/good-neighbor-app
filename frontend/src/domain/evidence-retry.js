export const AUTO_RETRIES = 3;

/**
 * Decide how to recover from a failed operation. Each stage has its own budget.
 * @param {{ stage?: string, attempts?: number } | null | undefined} previous
 * @param {string} stage
 * @param {{ status?: number, retryAfterMs?: number } | null | undefined} error
 * @param {number} nowMs
 * @param {number} randomSample A sample in [0, 1).
 * @returns {{stage: string, attempts: number, state: "scheduled", nextAttemptAt: number}
 *   | {stage: string, attempts: number, state: "blocked" | "manual"}}
 */
export function nextRecovery(previous, stage, error, nowMs, randomSample) {
  // The count is read back from storage. Whatever is found there, the budget
  // stays a whole number from none to all spent, so it can never grow.
  const kept = previous?.stage === stage ? Number(previous.attempts) : 0;
  const attempts = kept > 0 ? Math.min(Math.floor(kept), AUTO_RETRIES) : 0;
  const transient =
    !error?.status ||
    error.status === 408 ||
    error.status === 429 ||
    error.status >= 500;
  if (!transient) return { stage, attempts, state: "blocked" };
  if (attempts >= AUTO_RETRIES) return { stage, attempts, state: "manual" };
  const delay = 2000 * 2 ** attempts * (0.8 + randomSample * 0.4);
  const advised = Number(error?.retryAfterMs);
  return {
    stage,
    attempts: attempts + 1,
    state: "scheduled",
    nextAttemptAt:
      nowMs + Math.max(Number.isFinite(advised) ? advised : 0, delay),
  };
}
