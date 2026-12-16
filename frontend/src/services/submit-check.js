import {
  connectionAvailable,
  failedRecovery,
  removingEvidence,
} from "./evidence-recovery.js";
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
import { scorecardWork } from "../domain/check-recovery.js";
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

async function finalizeCaptureScorecard(checkId, work) {
  const { expectedArtifacts, originSiteId, completedAt } = work;
  async function assertCurrent() {
    const site = await getSite();
    const latest = scorecardWork(getHeldCheck(checkId), {
      boundSiteId: site?.siteId,
      online: connectionAvailable(),
      nowMs: Date.now(),
      active: false,
      removing: removingEvidence,
    });
    if (
      latest.action !== "request" ||
      latest.originSiteId !== originSiteId ||
      latest.expectedArtifacts !== expectedArtifacts ||
      latest.completedAt !== completedAt
    )
      throw new DOMException("Check changed during finalization", "AbortError");
  }
  await assertCurrent();
  startRun("captureScorecard", { checkId });
  const endAnalyze = span("captureScorecard:wait", {
    expected: expectedArtifacts,
  });
  const last = await withLeg("analyze", () =>
    waitForAnalyses(checkId, {
      expected: expectedArtifacts,
      ...(originSiteId ? { originSiteId } : {}),
    }),
  );
  endAnalyze({
    analyzed: last.analyses.length,
    artifacts: last.artifacts.length,
  });

  await assertCurrent();
  const endComplete = span("captureScorecard:completeCheck");
  const completion = await withLeg("complete", () =>
    originSiteId || completedAt !== undefined
      ? completeCheck(checkId, {
          originSiteId,
          ...(completedAt !== undefined ? { completedAt } : {}),
        })
      : completeCheck(checkId),
  );
  endComplete({ grade: completion?.grade, issues: completion?.issueCount });
  mark("captureScorecard:done", {
    expectedArtifacts: last.artifacts.length,
    checkId,
  });
  return completion;
}

function showSaveRecovery(checkId, expectedArtifacts, target = null) {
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
        finalizeCaptureScorecardInBackground(checkId, {
          expectedArtifacts,
          manual: true,
        }),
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
      showSaveRecovery(id, held.expectedArtifacts, target);
    else if (saveNotices.get(id)?.expiresAt !== undefined) {
      saveNotices.get(id)?.close();
      saveNotices.delete(id);
    }
  }
}

export function finalizeCaptureScorecardInBackground(
  checkId,
  { expectedArtifacts = undefined, manual = false } = {},
) {
  const check = getHeldCheck(checkId);
  const recovery = check?.finalizationRecovery;
  // Claim synchronously for simultaneous wake-ups. Verify the actual binding
  // after the durable checkpoint and again after polling.
  const work = scorecardWork(check, {
    boundSiteId: check?.siteId,
    online: connectionAvailable(),
    nowMs: Date.now(),
    active: pendingScorecardFinalizations.has(checkId),
    removing: removingEvidence,
    manual,
  });
  if (work.action === "reuse")
    return pendingScorecardFinalizations.get(checkId);
  if (work.action === "wait") {
    if (recovery?.state === "manual" && !check.scorecardDone)
      showSaveRecovery(checkId, expectedArtifacts);
    return null;
  }
  if (work.action === "finish") {
    const local = updateCheckRecovery(checkId, undefined).then(async () => {
      markScorecardDone(checkId);
      saveNotices.get(checkId)?.close();
      saveNotices.delete(checkId);
      if (work.clear) await clearSubmittedSession(checkId);
      return null;
    });
    return trackFinalization(checkId, local);
  }
  expectedArtifacts = work.expectedArtifacts;
  saveNotices.get(checkId)?.close();
  saveNotices.delete(checkId);
  if (manual)
    saveNotices.set(
      checkId,
      showInlineError(t("common.retrying"), {
        key: `check-save:${checkId}`,
        duration: 5000,
        warning: true,
      }),
    );
  const run = Promise.resolve()
    .then(async () => {
      await updateCheckRecovery(checkId, {
        ...recovery,
        ...(manual ? { attempts: 0 } : {}),
        state: "working",
        nextAttemptAt: undefined,
      });
      return finalizeCaptureScorecard(checkId, work);
    })
    .then(async (result) => {
      await updateCheckRecovery(checkId, undefined);
      markScorecardDone(checkId);
      saveNotices.get(checkId)?.close();
      saveNotices.delete(checkId);
      return result;
    })
    .catch(async (err) => {
      const previous = manual ? { ...recovery, attempts: 0 } : recovery;
      const next =
        err?.name === "AbortError" ||
        err?.name === "SiteBindingChangedError" ||
        !connectionAvailable() ||
        causeOf(err) === "network"
          ? { ...previous, state: "waiting" }
          : causeOf(err) === "pending"
            ? {
                ...previous,
                state: "scheduled",
                nextAttemptAt: Date.now() + 15_000,
              }
            : failedRecovery(previous, "complete", err);
      await updateCheckRecovery(checkId, next);
      saveNotices.get(checkId)?.close();
      saveNotices.delete(checkId);
      if (next.state === "manual") showSaveRecovery(checkId, expectedArtifacts);
      throw err;
    });
  return trackFinalization(checkId, run);
}

function trackFinalization(checkId, work) {
  const run = work.finally(() => pendingScorecardFinalizations.delete(checkId));
  pendingScorecardFinalizations.set(checkId, run);
  void run.catch(() => {});
  return run;
}
