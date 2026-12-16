import { connectionAvailable } from "./evidence-recovery.js";
/*
  Background sender for checks and problem reports — the check counterpart of
  care-submissions.js. Evidence items are already saved on the device as they
  are captured (state/check-session.js mirrors every change to IndexedDB), so
  this only decides WHEN to send what is waiting:

  - Items saved with no connection (analysis status `waiting`), and items
    whose upload or analysis was interrupted by a reload or app close, are
    sent again through the normal per-item pipeline (photo-analysis.js
    `analyzeEvidenceItem`), which skips whatever already reached the server.
    Every step is idempotent on the client ids.
  - A finished check gets its run-level scorecard (submit-check.js) once every
    live item has a registered artifact, then is marked done so it is not
    re-run. Home drops it once the backend history shows it.

  Triggers: app start, `online`, `pageshow`, returning to the app,
  `sitebound`, the backend coming back (backend-health.js), and a retry every
  minute while items wait, or the next persisted retry due time. Each
  finished item run re-checks only the scorecards, never restarts uploads, so
  an offline device cannot spin.
  Like care work, sending pauses while the app is closed: there is no
  background sync (iOS does not support it).
*/
import { getSite } from "../db.js";
import { nextRecoveryDelay } from "../domain/check-recovery.js";
import { transitionCheck } from "../domain/check-workflow.js";
import {
  getCheck,
  getCurrentCheck,
  loadFinishedChecks,
  onCheckSessionChange,
} from "../state/check-session.js";
import {
  analyzeEvidenceItem,
  removeEvidenceItem,
  reconcileFailedEvidence,
  evidenceInFlight,
  resendItemLocation,
  EVIDENCE_SETTLED_EVENT,
} from "./photo-analysis.js";
import { checkContext, applyScorecard } from "./submit-check.js";
import { checkItems } from "../domain/check-completion.js";

export {
  readyForScorecard,
  WAITING_RETRY_MS,
} from "../domain/check-recovery.js";

/**
 * The bound site's held checks: every finished one plus the check on screen.
 * @param {{ siteId: string }} site
 */
async function heldChecks(site) {
  const checks = await loadFinishedChecks(site.siteId).catch(() => []);
  const inProgress = getCurrentCheck();
  if (inProgress?.status === "in-progress") checks.push(inProgress);
  return checks.filter((check) => check.siteId === site.siteId);
}

/** @type {ReturnType<typeof setTimeout> | undefined} */
let retryTimer;
let retryAt = 0;

/**
 * Restart waiting items and build any scorecards that are ready.
 * @param {{ uploads?: boolean }} [options] false: scorecards only
 */
export async function resumeCheckSubmissions({ uploads = true } = {}) {
  try {
    const site = await getSite();
    if (!site?.siteId) return;
    const checks = await heldChecks(site);
    for (const { id } of checks) {
      const held = getCheck(id);
      if (!held || held.siteId !== site.siteId) continue;
      if (uploads && connectionAvailable()) {
        await reconcileFailedEvidence(held).catch(() => {});
        if ((await getSite())?.siteId !== site.siteId) return;
      }
      const check = getCheck(id);
      if (!check || check.siteId !== site.siteId) continue;
      const activeItems = new Set();
      if (uploads)
        for (const item of checkItems(check))
          if (evidenceInFlight(item.id)) activeItems.add(item.id);
      const work = transitionCheck(check, uploads ? "resume" : "settled", {
        ...checkContext(check, site.siteId),
        activeItems,
      });
      for (const { item, action } of work.evidence) {
        if (action === "delete")
          void removeEvidenceItem(item.id).catch(() => {});
        else if (action === "analyze")
          analyzeEvidenceItem(item.id, { resume: true });
        else void resendItemLocation(check.id, item);
      }
      applyScorecard(check, work.scorecard);
    }
    const delay = nextRecoveryDelay(
      checks.map(({ id }) => getCheck(id)),
      {
        boundSiteId: site.siteId,
        online: connectionAvailable(),
        nowMs: Date.now(),
      },
    );
    // A scorecard-only pass didn't retry waiting uploads. Keep their original
    // wake-up even if other items finish repeatedly during the same minute.
    scheduleRetry(delay, { earlierOnly: !uploads && delay !== null });
  } catch {
    /* Storage failure must not prevent app startup. */
  }
}

/**
 * A full pass sees every deadline. An individual save can only bring the
 * next wake-up forward, since another check may already be due sooner.
 * @param {number | null} delay
 */
function scheduleRetry(delay, { earlierOnly = false } = {}) {
  const now = Date.now();
  if (
    earlierOnly &&
    (delay === null || (retryTimer !== undefined && retryAt <= now + delay))
  )
    return;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  if (delay === null) return;
  retryAt = now + delay;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    // A hidden page retries on `pageshow` / visibility instead.
    if (globalThis.document?.visibilityState === "hidden") return;
    void resumeCheckSubmissions();
  }, delay);
}

let started = false;

export function startCheckSubmissionRecovery() {
  if (started) return;
  started = true;
  const resume = () => {
    void resumeCheckSubmissions();
  };
  window.addEventListener("connectionretry", resume);
  window.addEventListener("online", resume);
  window.addEventListener("pageshow", resume);
  window.addEventListener("sitebound", resume);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") resume();
  });
  window.addEventListener(EVIDENCE_SETTLED_EVENT, () => {
    void resumeCheckSubmissions({ uploads: false });
  });
  // Finalization runs after the pass has set its timer. A manual save can
  // also fail when there was no pending timer at all.
  onCheckSessionChange((check) => {
    if (!["scheduled", "waiting"].includes(check?.finalizationRecovery?.state))
      return;
    scheduleRetry(
      nextRecoveryDelay([check], {
        boundSiteId: check.siteId,
        online: connectionAvailable(),
        nowMs: Date.now(),
      }),
      { earlierOnly: true },
    );
  });
  resume();
}
