import { nextRecovery } from "../domain/evidence-retry.js";
import { getHealthState } from "./backend-health.js";

export { AUTO_RETRIES } from "../domain/evidence-retry.js";
// A text item can leave the in-memory list before its removal is durable.
// Keep the owning check blocked until that save or rollback settles.
/** @type {Map<string, {checkId:string, pending:Promise<void>}>} */
export const removingEvidence = new Map();

export function connectionAvailable() {
  return (
    globalThis.navigator?.onLine !== false && getHealthState() === "healthy"
  );
}

/** @param {any} item */
export function canManuallyRetry(item) {
  if (item?.deletionPending) return false;
  return (
    connectionAvailable() &&
    !removingEvidence.has(item?.id) &&
    item?.analysis?.status === "failed" &&
    item.analysis?.recovery?.state === "manual"
  );
}

/**
 * @param {Parameters<typeof nextRecovery>[0]} previous
 * @param {string} stage
 * @param {Parameters<typeof nextRecovery>[2]} error
 */
export function failedRecovery(previous, stage, error) {
  return nextRecovery(previous, stage, error, Date.now(), Math.random());
}

const transfers = [];
let running = 0;
export const UPLOAD_CONCURRENCY = 2;

/** FIFO in this tab, origin-wide slots where Web Locks are supported.
 * Analysis observation happens after this promise releases its slot.
 * @template T @param {() => Promise<T>} work @returns {Promise<T>}
 */
export function withUploadSlot(work) {
  return new Promise((resolve, reject) => {
    transfers.push({ work, resolve, reject });
    drain();
  });
}

function drain() {
  while (running < UPLOAD_CONCURRENCY && transfers.length) {
    const job = transfers.shift();
    running++;
    void claimSlot(job.work)
      .then(job.resolve, job.reject)
      .finally(() => {
        running--;
        drain();
      });
  }
}

/** @template T @param {() => Promise<T>} work @returns {Promise<T>} */
async function claimSlot(work) {
  if (!connectionAvailable())
    throw Object.assign(new Error("Connection unavailable"), { status: 0 });
  const locks = globalThis.navigator?.locks;
  if (!locks) return work();
  for (;;) {
    for (let slot = 0; slot < UPLOAD_CONCURRENCY; slot++) {
      const result = await locks.request(
        `check-upload:${slot}`,
        { ifAvailable: true },
        async (lock) => (lock ? { value: await work() } : null),
      );
      if (result) return result.value;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (!connectionAvailable())
      throw Object.assign(new Error("Connection unavailable"), { status: 0 });
  }
}
