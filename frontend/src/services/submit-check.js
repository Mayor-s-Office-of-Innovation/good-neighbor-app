import { connectionAvailable, removingEvidence } from "./evidence-recovery.js";
import {
  getCheck as getHeldCheck,
  updateCheckRecovery,
  markScorecardDone,
  clearSubmittedSession,
} from "../state/check-session.js";
// @ts-nocheck -- lenient migration baseline (checkJs). See memory step2-gnp-port-scope.
import { showInlineError } from "../components/error-notice.js";
/*
  submit-check — background run-level scorecard finalization.

  Guidance is minted per evidence item at capture time (photo-analysis.js
  evaluateAssessment), so the only work left for Done is folding the run's
  per-artifact analyses into one header scorecard:
    1. wait for every registered artifact's analysis to land (bounded poll)
    2. complete the check (backend synthesizes + persists the scorecard)

  Any failure throws. The finished check stays on the device, so
  services/check-submissions.js (and home on load) re-kick the finalization
  idempotently until the completed header lands.
*/
import { waitForAnalyses, completeCheck } from "./api.js";
import { getSite } from "../db.js";
import { transitionCheck } from "../domain/check-workflow.js";
import { transitionScorecard } from "../domain/scorecard.js";
export { expectedArtifactCountForCheck } from "../domain/check-recovery.js";
import { startRun, span, mark } from "./instrument.js";
import { t } from "../i18n/i18n.js";

const pendingScorecardFinalizations = new Map();
const saveNotices = new Map();

/**
 * Run one submit step and stamp the failing leg onto its error so the message
 * layer can say *which* step broke. The first leg to fail wins (a nested call
 * that already tagged keeps its own, more specific, leg), which matters for the
 * parallel uploads: `Promise.all`'s first rejection carries the real cause.
 * @template T
 * @param {"start"|"upload"|"analyze"|"complete"} leg
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withLeg(leg, work) {
  try {
    return await work();
  } catch (err) {
    if (err && typeof err === "object" && err.leg === undefined) err.leg = leg;
    throw err;
  }
}

/**
 * Reduce an error to one cause bucket. Order matters: the analyses-timeout error
 * carries status 0 (it never made an HTTP round-trip) but is a "still working",
 * NOT a connection failure, so `analyses_pending` is checked before status 0.
 * @param {any} err
 * @returns {"pending"|"network"|"conflict"|"too_large"|"rejected"|"server"}
 */
function causeOf(err) {
  if (err?.body?.code === "analyses_pending") return "pending";
  const status = err?.status;
  if (!status) return "network"; // 0 or undefined = transport failure / no round-trip
  if (status === 409) return "conflict";
  if (status === 413) return "too_large";
  if (status >= 400 && status < 500) return "rejected";
  return "server";
}

/**
 * Per-leg cause → catalog key of the user message. Each leg has a `default` for
 * causes it doesn't spell out; an untagged error falls back to a single generic
 * line. Every message names both the step that failed and what to do next, so
 * no two failure modes read the same. Keys (not text) are stored so the message
 * resolves in the active language at the moment it is shown.
 */
const SUBMIT_MESSAGES = {
  start: {
    network: "error.submit.start.network",
    conflict: "error.submit.start.conflict",
    rejected: "error.submit.start.rejected",
    default: "error.submit.start.default",
  },
  upload: {
    network: "error.submit.upload.network",
    too_large: "error.submit.upload.tooLarge",
    conflict: "error.submit.upload.conflict",
    rejected: "error.submit.upload.rejected",
    default: "error.submit.upload.default",
  },
  analyze: {
    pending: "error.submit.analyze.pending",
    network: "error.submit.analyze.network",
    default: "error.submit.analyze.default",
  },
  complete: {
    network: "error.submit.complete.network",
    default: "error.submit.complete.default",
  },
};

/**
 * Map a submit/analysis failure to a unique, actionable message keyed on the
 * failing leg (stamped by `withLeg`) and the cause bucket. Used by both the
 * foreground submit screens and the background "AI analysis paused" home tile so
 * there is a single source of truth for these strings.
 * @param {any} err
 * @returns {string}
 */
export function submitErrorMessage(err) {
  const leg = SUBMIT_MESSAGES[err?.leg];
  if (!leg) return t("error.submit.generic");
  return t(leg[causeOf(err)] ?? leg.default);
}

/**
 * @param {import("../domain/check-recovery.js").RecoveryCheck} check
 * @param {string} boundSiteId
 */
export function checkContext(check, boundSiteId) {
  return {
    boundSiteId,
    online: connectionAvailable(),
    nowMs: Date.now(),
    scorecardActive: pendingScorecardFinalizations.has(check.id),
    removalPending: [...removingEvidence.values()].some(
      ({ checkId }) => checkId === check.id,
    ),
  };
}

// A reload can restore a different device record with the same check ID.
// Late replies belong only to the object that started this attempt.
function assertHeld(check) {
  if (getHeldCheck(check.id) !== check)
    throw new DOMException("Check session changed", "AbortError");
}

/**
 * @param {import("../domain/scorecard.js").Attempt} first
 * @param {import("../domain/check-recovery.js").RecoveryCheck} check
 */
async function runScorecard(first, check) {
  const { checkId, expectedArtifacts, originSiteId, completedAt } = first;
  assertHeld(check);
  let step = first;
  let completion = null;
  let artifactCount = 0;
  try {
    for (;;) {
      if (step.action === "checkpoint") {
        await updateCheckRecovery(checkId, step.recovery);
      } else if (step.action === "poll") {
        startRun("captureScorecard", { checkId });
        const end = span("captureScorecard:wait", {
          expected: expectedArtifacts,
        });
        const last = await withLeg("analyze", () =>
          waitForAnalyses(checkId, {
            expected: expectedArtifacts,
            originSiteId,
          }),
        );
        artifactCount = last.artifacts.length;
        end({ analyzed: last.analyses.length, artifacts: artifactCount });
      } else if (step.action === "complete") {
        const end = span("captureScorecard:completeCheck");
        completion = await withLeg("complete", () =>
          completeCheck(checkId, {
            originSiteId,
            ...(completedAt !== undefined ? { completedAt } : {}),
          }),
        );
        end({ grade: completion?.grade, issues: completion?.issueCount });
        mark("captureScorecard:done", {
          expectedArtifacts: artifactCount,
          checkId,
        });
      }
      const siteId =
        step.action === "complete" ? originSiteId : (await getSite())?.siteId;
      assertHeld(check);
      const next = transitionScorecard(
        step,
        { type: "succeeded" },
        { ...checkContext(check, siteId), check },
      );
      if (next.action === "finish") break;
      if (next.action !== "poll" && next.action !== "complete")
        throw new DOMException(
          "Check changed during finalization",
          "AbortError",
        );
      step = next;
    }
    await updateCheckRecovery(checkId, undefined);
    assertHeld(check);
    markScorecardDone(checkId);
    closeNotice(checkId);
    return completion;
  } catch (error) {
    assertHeld(check);
    const next = transitionScorecard(
      step,
      { type: "failed", error, sample: Math.random() },
      { ...checkContext(check, originSiteId), check },
    );
    if (next.action !== "recover") throw error;
    await updateCheckRecovery(checkId, next.recovery);
    assertHeld(check);
    closeNotice(checkId);
    if (next.recovery.state === "manual") showSaveRecovery(checkId);
    throw error;
  }
}

function closeNotice(checkId) {
  saveNotices.get(checkId)?.close();
  saveNotices.delete(checkId);
}

function showSaveRecovery(checkId, target = null) {
  // Keep the retry action available while finalization is deliberately paused.
  const noticeTarget =
    target ||
    (typeof document !== "undefined"
      ? document.querySelector("#view > *")
      : null);
  const previous = saveNotices.get(checkId);
  if (previous?.target === noticeTarget && previous.isConnected?.()) return;
  const expiresAt = previous?.expiresAt ?? Date.now() + 5000;
  previous?.close();
  saveNotices.set(checkId, {
    expiresAt,
    close: () => {},
    target: noticeTarget,
    ...showInlineError(t("notice.saveFailed"), {
      key: `check-save:${checkId}`,
      duration: Math.max(0, expiresAt - Date.now()),
      expired: expiresAt <= Date.now(),
      retainRetryOnExpiry: true,
      target: noticeTarget,
      warning: true,
      retryLabel: t("notice.retrySaving"),
      retryAvailable: () => connectionAvailable(),
      retry: () =>
        finalizeCaptureScorecardInBackground(checkId, { manual: true }),
    }),
  });
}

/** Reattach durable failures after Home replaces its contents. */
export function restoreFinalizationNotices(check, target) {
  const ids = new Set([
    ...saveNotices.keys(),
    ...(check?.id ? [check.id] : []),
  ]);
  for (const id of ids) {
    const held = getHeldCheck(id) || (check?.id === id ? check : null);
    if (held?.finalizationRecovery?.state === "manual")
      showSaveRecovery(id, target);
    else if (saveNotices.get(id)?.expiresAt !== undefined) {
      saveNotices.get(id)?.close();
      saveNotices.delete(id);
    }
  }
}

/**
 * A caller's saved count can predate an evidence deletion. Use the live items
 * for each attempt, including retries from older sessions.
 * @param {string} checkId
 * @param {{manual?:boolean, expectedArtifacts?:number}} [options]
 */
export function finalizeCaptureScorecardInBackground(
  checkId,
  { manual = false } = {},
) {
  const check = getHeldCheck(checkId);
  if (!check) return null;
  const { scorecard } = transitionCheck(
    check,
    manual ? "manual" : "settled",
    checkContext(check, check.siteId),
  );
  return applyScorecard(check, scorecard, { manual });
}

/**
 * Claim synchronously so simultaneous wake-ups share a single attempt.
 * @param {import("../domain/check-recovery.js").RecoveryCheck} check
 * @param {import("../domain/scorecard.js").Step} work
 */
export function applyScorecard(check, work, { manual = false } = {}) {
  const checkId = check.id;
  if (getHeldCheck(checkId) !== check) return null;
  if (work.action === "reuse")
    return pendingScorecardFinalizations.get(checkId);
  if (work.action === "finish") {
    const local = updateCheckRecovery(checkId, undefined).then(async () => {
      assertHeld(check);
      markScorecardDone(checkId);
      closeNotice(checkId);
      if (work.clear) await clearSubmittedSession(checkId);
      return null;
    });
    return trackFinalization(checkId, local);
  }
  if (work.action !== "checkpoint") {
    if (check.finalizationRecovery?.state === "manual" && !check.scorecardDone)
      showSaveRecovery(checkId);
    return null;
  }
  closeNotice(checkId);
  if (manual)
    saveNotices.set(
      checkId,
      showInlineError(t("common.retrying"), {
        key: `check-save:${checkId}`,
        duration: 5000,
        warning: true,
      }),
    );
  return trackFinalization(
    checkId,
    Promise.resolve().then(() => runScorecard(work, check)),
  );
}

function trackFinalization(checkId, work) {
  const run = work.finally(() => pendingScorecardFinalizations.delete(checkId));
  pendingScorecardFinalizations.set(checkId, run);
  void run.catch(() => {});
  return run;
}
