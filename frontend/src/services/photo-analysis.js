import { transitionEvidence, transitionRemoval } from "../domain/evidence.js";
import { hasCoordinates, resumeAction } from "../domain/check-recovery.js";
export { hasUnsentLocation } from "../domain/check-recovery.js";
import {
  connectionAvailable,
  removingEvidence,
  canManuallyRetry,
  withUploadSlot,
} from "./evidence-recovery.js";
// @ts-nocheck -- matches the surrounding frontend migration baseline.
import {
  getSite,
  deleteCapturePhoto,
  releaseCaptureOriginal,
  getCaptureMedia,
  saveDraft,
  saveFinishedCheck,
} from "../db.js";
import { observePhotoStage, photoAttemptId } from "./photo-telemetry.js";
import { pollCheck } from "./check-polling.js";
import { watchDuplicateIssues } from "./duplicate-issues.js";
import { projectDuplicateTasks } from "../domain/duplicate-issues.js";
/*
  photo-analysis — incremental evidence pipeline for perimeter checks.

  The perimeter walk is now a capture container; each photo or typed description
  is its own analysis unit. This service creates the backend check header
  idempotently, registers one artifact, waits for that artifact's ANALYSIS# item,
  evaluates that item through the guidance rulebase, and mirrors the result onto
  the local check session.
*/
import {
  createCheck,
  deleteArtifact,
  evaluateAssessment,
  getAssessmentGuidance,
  getCheck,
  registerArtifact,
  submitConditionAnswers,
  uploadArtifact,
  registerTextArtifact,
  updateArtifactLocation,
  ApiError,
  contentTypeFromDataUrl,
  dataUrlToBlob,
  LEG,
} from "./api.js";
import { readCaptureDeviceLocation } from "./device-location.js";
import {
  addItem,
  findCheckForItem,
  getCheck as getHeldCheck,
  getCurrentCheck,
  refreshCheckForRecovery,
  removeItem,
  updateItem,
  updateItemAnalysis,
} from "../state/check-session.js";

const POLL_TIMEOUT_MS = 180000;
const POLL_INTERVAL_MS = 2000;

// What every artifact sends the analyzer as `position_descriptor` (ADR 0014):
// the check has no per-photo position, and nothing downstream decides on the
// value, so it is a fixed literal that matches the worker's.
const POSITION_DESCRIPTOR = "perimeter";

/**
 * One evidence item of a session check, or null.
 * @param {any} check
 * @param {string} itemId
 */
function sessionItem(check, itemId) {
  return check?.items?.find((candidate) => candidate.id === itemId) || null;
}

/**
 * The in-memory check holding an item: the one on screen, else a finished
 * check still uploading in the background (services/check-submissions.js).
 * @param {string} itemId
 */
function checkWithItem(itemId) {
  const current = getCurrentCheck();
  if (sessionItem(current, itemId)) return current;
  return findCheckForItem(itemId);
}

/** @param {string} itemId */
function itemById(itemId) {
  return sessionItem(checkWithItem(itemId), itemId);
}

/** Is this check still held (on screen or finished), so its results still apply? */
function isHeld(check) {
  return getCurrentCheck() === check || getHeldCheck(check.id) === check;
}

/**
 * One human-readable progress stage the card shows as it happens:
 *   uploaded — media bytes reached S3 (or text registered)
 *   sent     — the artifact is registered and the analyzer is working on it
 *   waiting  — polling for the result (shown with a live elapsed timer)
 * Stamps persist per stage (ISO timestamps) so a card can show how long each
 * step took and, after a failure, how long we waited overall.
 * @typedef {{ uploaded?: string, sent?: string, waiting?: string }} AnalysisStages
 */

async function confirmLocalSave(check) {
  if (!check || !isHeld(check)) return false;
  try {
    if (check?.status === "in-progress") await saveDraft(check);
    else await saveFinishedCheck(check);
    return true;
  } catch {
    return false;
  }
}

const active = new Set();
/** @param {string} itemId */
export function evidenceInFlight(itemId) {
  return active.has(itemId) || removingEvidence.has(itemId);
}
const duplicateWatches = new Map();
function checkDuplicates(itemId, tasks, analysisId) {
  if (typeof document === "undefined") return;
  duplicateWatches.get(itemId)?.();
  for (const [id, cancel] of duplicateWatches)
    if (!itemById(id)) {
      cancel();
      duplicateWatches.delete(id);
    }
  const assessmentId = itemById(itemId)?.analysis?.assessment?.assessmentId;
  let pendingLinks = null;
  const publish = () => {
    const current = itemById(itemId);
    if (
      !current ||
      current.analysis?.sourceAnalysis?.analysisId !== analysisId ||
      current.analysis?.assessment?.assessmentId !== assessmentId
    ) {
      cancel();
      duplicateWatches.delete(itemId);
      return;
    }
    if (!pendingLinks || document.querySelector("dialog[open]")) return;
    const projected = projectDuplicateTasks(tasks, pendingLinks);
    pendingLinks = null;
    updateItemAnalysis(itemId, {
      tasks: tasks.map(
        (task) =>
          projected.find((t) => t.taskId === task.taskId) || {
            ...task,
            duplicateHidden: true,
          },
      ),
    });
  };
  const stop = watchDuplicateIssues(
    tasks.map((task) => task.taskId),
    (links) => {
      pendingLinks = links;
      publish();
    },
  );
  const cancel = () => {
    stop();
    document.removeEventListener("close", publish, true);
  };
  document.addEventListener("close", publish, true);
  duplicateWatches.set(itemId, cancel);
}

/**
 * @typedef {object} AnswerAnalysisQuestionResult
 * @property {Record<string, unknown>} [assessmentItem] Updated guidance assessment.
 * @property {Record<string, unknown>} [conditionItem] Updated answered condition.
 * @property {Record<string, unknown> | null} [taskItem] Task created for the answer, when applicable.
 * @property {Record<string, unknown> | null} [evaluation] Rulebase evaluation returned by the backend.
 */

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Stamp `err.leg` (first leg wins — a nested call's more specific tag keeps
 * its own) so failure records name the step that broke. Same convention as
 * services/submit-check.js `withLeg`.
 * @template T
 * @param {string} leg
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withLeg(leg, work) {
  try {
    return await work();
  } catch (err) {
    if (err && typeof err === "object" && err.leg === undefined) {
      err.leg = leg;
    }
    throw err;
  }
}

/** Reconcile terminal local cards using reads only; never enqueue a new generation. */
export async function reconcileFailedEvidence(check) {
  const candidates = (check.items || []).filter(
    (item) =>
      !item.deletionPending &&
      item.analysis?.status === "failed" &&
      item.analysis?.failure?.leg === "analyze" &&
      item.analysis?.artifactId &&
      !evidenceInFlight(item.id),
  );
  if (!candidates.length || !connectionAvailable()) return;
  const detail = await getCheck(check.id, { originSiteId: check.siteId });
  if ((await getSite())?.siteId !== check.siteId || !connectionAvailable())
    return;
  for (const item of candidates) {
    if (
      itemById(item.id) !== item ||
      item.deletionPending ||
      evidenceInFlight(item.id) ||
      item.analysis?.status !== "failed"
    )
      continue;
    const artifact = (detail.artifacts || []).find(
      (entry) => entry.artifactId === item.analysis.artifactId,
    );
    const analysis = (detail.analyses || []).find(
      (entry) =>
        entry.artifactId === item.analysis.artifactId &&
        entry.status === "analyzed" &&
        (!artifact?.analysisGeneration ||
          entry.analysisGeneration === artifact.analysisGeneration),
    );
    if (!analysis) {
      const failed = (detail.analyses || []).find(
        (entry) =>
          entry.artifactId === item.analysis.artifactId &&
          entry.status === "failed" &&
          (!artifact?.analysisGeneration ||
            entry.analysisGeneration === artifact.analysisGeneration),
      );
      if (
        failed?.error?.code &&
        failed.error.code !== item.analysis.failure?.code
      )
        updateItemAnalysis(item.id, {
          failure: { ...item.analysis.failure, code: failed.error.code },
        });
      continue;
    }
    updateItemAnalysis(item.id, {
      sourceAnalysis: analysis,
      serverGeneration: undefined,
      restartRequestId: undefined,
      recovery: { stage: "evaluate", state: "scheduled", attempts: 0 },
    });
    analyzeEvidenceItem(item.id);
  }
}

async function ensureRemoteCheck(check) {
  if (check.remoteStarted) return;
  await createCheck(
    check.id,
    { flowType: check.flowType, startedAt: check.startedAt },
    { originSiteId: check.siteId },
  );
  check.remoteStarted = true;
}

async function waitForArtifactAnalysis(
  checkId,
  artifactId,
  {
    timeoutMs = POLL_TIMEOUT_MS,
    intervalMs = POLL_INTERVAL_MS,
    originSiteId = undefined,
  } = {},
) {
  const deadline = Date.now() + timeoutMs;
  return pollCheck(
    checkId,
    getCheck,
    (last) => {
      const analysis = (last.analyses || []).find(
        (item) => item.artifactId === artifactId,
      );
      const artifact = (last.artifacts || []).find(
        (candidate) => candidate.artifactId === artifactId,
      );
      if (
        analysis &&
        (!artifact?.analysisGeneration ||
          analysis.analysisGeneration === artifact.analysisGeneration)
      )
        return analysis;
      if (Date.now() >= deadline) {
        throw new ApiError(`Analysis still processing for ${artifactId}`, {
          body: { code: "analyses_pending", artifactId },
        });
      }
      return undefined;
    },
    { intervalMs, originSiteId },
  );
}

function conditionId(artifactId, concern, index) {
  if (typeof concern.conditionId === "string" && concern.conditionId) {
    return concern.conditionId;
  }
  if (typeof concern.condition_id === "string" && concern.condition_id) {
    return concern.condition_id;
  }
  return `${artifactId}-${String(index + 1).padStart(3, "0")}-${slugify(
    concern.category,
  )}`;
}

function assessmentFromAnalysis({ checkId, artifactId, analysis }) {
  const analyzedAt = analysis.analyzedAt || new Date().toISOString();
  const concerns = Array.isArray(analysis.concerns) ? analysis.concerns : [];
  return {
    assessmentId: `${checkId}-${artifactId}`,
    checkId,
    reportedAt: analyzedAt,
    rubricVersion: analysis.rubricVersion,
    grade: analysis.grade || null,
    conditions: concerns
      .filter((concern) => (concern.rating || 0) > 0)
      .map((concern, index) => ({
        conditionId: conditionId(artifactId, concern, index),
        category: concern.category,
        severity: concern.rating,
        severityLabel: concern.ratingLabel,
        userFriendlyLabel: concern.userFriendlyLabel,
        description: concern.explanation || "",
        translations: concern.translations,
        sourceArtifactIds: [artifactId],
        evidenceIndices: concern.evidenceIndices || [],
      })),
    ...(hasCoordinates(analysis)
      ? {
          assessment: {
            metadata: {
              position_descriptor: POSITION_DESCRIPTOR,
              reported_at: analysis.capturedAt || analyzedAt,
              latitude: analysis.latitude,
              longitude: analysis.longitude,
            },
          },
        }
      : {}),
    rawAssessment: {
      checkId,
      artifactId,
      analyzedAt,
      grade: analysis.grade,
      summary: analysis.gradeDescription,
      rubricVersion: analysis.rubricVersion,
      concerns,
    },
  };
}

// A location that arrived after upload still belongs on the photo's tasks.
function withLocation(analysis, location) {
  return hasCoordinates(analysis) || !hasCoordinates(location)
    ? analysis
    : {
        ...analysis,
        latitude: location.latitude,
        longitude: location.longitude,
      };
}

// An expired session, rejected token, timeout or throttling can pass later.
const RETRIED_LOCATION_STATUSES = new Set([401, 403, 408, 429]);
// A server that keeps failing gets this long; time offline doesn't count.
const LOCATION_RETRY_MS = 10 * 60_000;
/** @type {Set<string>} */
const locationSendsInFlight = new Set();

/**
 * @param {string | null} itemId
 * @param {string} checkId
 * @param {string} artifactId
 * @param {{ latitude: number, longitude: number, accuracyMeters?: number }} location
 * @returns {Promise<boolean>} false while a retry is still due
 */
async function sendLocation(itemId, checkId, artifactId, location) {
  // A GPS fix arriving during a recovery retry would send twice.
  if (locationSendsInFlight.has(artifactId)) return false;
  locationSendsInFlight.add(artifactId);
  const item = itemId ? itemById(itemId) : null;
  let settled = true;
  try {
    await updateArtifactLocation(checkId, artifactId, location);
  } catch (err) {
    if (itemId && itemById(itemId) !== item) return false;
    console.warn("Could not send the photo's location", err?.status);
    // check-submissions.js retries these; any other answer won't change.
    if (isConnectionFailure(err)) {
      settled = false;
      // The server-error clock restarts once the phone is back online.
      if (item?.locationRetryUntil)
        updateItem(item.id, { locationRetryUntil: undefined });
    } else if (
      err?.status >= 500 ||
      RETRIED_LOCATION_STATUSES.has(err?.status)
    ) {
      // Saved on the item so a reload doesn't restart the clock.
      const until = item?.locationRetryUntil ?? Date.now() + LOCATION_RETRY_MS;
      if (item && !item.locationRetryUntil)
        updateItem(item.id, { locationRetryUntil: until });
      settled = Date.now() >= until;
    }
  } finally {
    locationSendsInFlight.delete(artifactId);
  }
  if (settled && item && itemById(itemId) === item)
    updateItem(itemId, { locationUnsent: false });
  return settled;
}

/**
 * @param {string} checkId
 * @param {any} item
 * @returns {Promise<boolean>}
 */
export function resendItemLocation(checkId, item) {
  return sendLocation(
    item.id,
    checkId,
    item.analysis?.artifactId || item.upload?.artifactId,
    item.location,
  );
}

async function guidanceFromAnalysis(
  checkId,
  artifactId,
  analysis,
  originSiteId = undefined,
) {
  const assessment = assessmentFromAnalysis({ checkId, artifactId, analysis });
  const guidance = originSiteId
    ? await evaluateAssessment(assessment, { originSiteId })
    : await evaluateAssessment(assessment);
  return { analysis, assessment, guidance };
}

function concernsFromAssessment(assessment) {
  const conditions = Array.isArray(assessment?.identified_conditions_of_concern)
    ? assessment.identified_conditions_of_concern
    : [];
  return conditions.map((condition) => ({
    conditionId:
      typeof condition.condition_id === "string"
        ? condition.condition_id
        : undefined,
    category: condition.category,
    rating: condition.severity,
    ratingLabel: condition.severity_label,
    userFriendlyLabel: condition.user_friendly_label,
    explanation: condition.description || "",
    ...(condition.translations ? { translations: condition.translations } : {}),
    evidenceIndices: condition.evidence_indices || [],
  }));
}

function assessmentFromRefreshedAnalysis({
  checkId,
  artifactId,
  analysisId,
  assessment,
  location,
}) {
  const analyzedAt = new Date().toISOString();
  const concerns = concernsFromAssessment(assessment);
  const revision = analyzedAt.replace(/[^0-9]/g, "");
  const resolvedLocation = hasCoordinates(location)
    ? location
    : hasCoordinates(assessment?.metadata)
      ? {
          latitude: assessment.metadata.latitude,
          longitude: assessment.metadata.longitude,
        }
      : null;
  return {
    assessmentId: `${checkId}-${artifactId}-${revision}`,
    checkId,
    reportedAt:
      assessment?.metadata?.reported_at || assessment?.created_at || analyzedAt,
    rubricVersion: undefined,
    grade: assessment?.general_conditions?.label || null,
    ...(hasCoordinates(resolvedLocation)
      ? {
          assessment: {
            metadata: {
              ...assessment?.metadata,
              latitude: resolvedLocation.latitude,
              longitude: resolvedLocation.longitude,
            },
          },
        }
      : {}),
    conditions: concerns
      .filter((concern) => (concern.rating || 0) > 0)
      .map((concern, index) => ({
        conditionId: conditionId(artifactId, concern, index),
        category: concern.category,
        severity: concern.rating,
        severityLabel: concern.ratingLabel,
        userFriendlyLabel: concern.userFriendlyLabel,
        description: concern.explanation || "",
        ...(concern.translations ? { translations: concern.translations } : {}),
        sourceArtifactIds: [artifactId],
        evidenceIndices: concern.evidenceIndices || [],
      })),
    rawAssessment: {
      analysisId,
      checkId,
      artifactId,
      analyzedAt,
      grade: assessment?.general_conditions?.label,
      summary: assessment?.general_conditions?.description,
      assessment,
      concerns,
    },
  };
}

async function evaluateArtifact(check, item, artifactId, advance) {
  const { id: checkId, siteId } = check;
  const telemetry = {
    check_id: checkId,
    artifact_id: artifactId,
    attempt_id: photoAttemptId(),
  };
  const action = advance({ type: "saved", artifactId });
  const analysis =
    action === "cached"
      ? item.analysis.sourceAnalysis
      : await withLeg("analyze", () =>
          observePhotoStage("analyze", telemetry, () =>
            waitForArtifactAnalysis(checkId, artifactId, {
              originSiteId: siteId,
            }),
          ),
        );
  if (advance({ type: "analysis", result: analysis }) !== "evaluate") return;
  const { assessment, guidance } = await withLeg("evaluate", () =>
    observePhotoStage("evaluate", telemetry, () =>
      guidanceFromAnalysis(
        checkId,
        artifactId,
        withLocation(analysis, item.location),
        siteId,
      ),
    ),
  );
  advance({
    type: "guidance",
    checkId,
    assessment: guidance.assessment,
    conditions: guidance.conditions || assessment.conditions,
    tasks: guidance.tasks || [],
  });
  checkDuplicates(item.id, guidance.tasks || [], analysis.analysisId);
}

/**
 * Kick off (or re-run) the capture pipeline for one item. Idempotent per item —
 * an already-active run is not restarted — so a manual "Retry" tap and the
 * auto-resume share one entry point. Called by capture, describe-instead, and
 * the perimeter check's resume path.
 * @param {string} itemId
 * @param {{ manual?: boolean, resume?: boolean }} [options]
 */
export function analyzeEvidenceItem(
  itemId,
  { manual = false, resume = false } = {},
) {
  const item = itemById(itemId);
  if (!item || evidenceInFlight(itemId)) return;
  if (manual && !canManuallyRetry(item)) return;
  if (item.deletionPending) return;
  if (!manual && item.analysis?.status && !shouldResumeEvidenceItem(item))
    return;
  active.add(itemId); // Claim synchronously, before any mutation or await.
  void runOnce(item, { manual, resume })
    .catch(() => {})
    .finally(() => {
      active.delete(itemId);
      evidenceSettled(itemId);
    });
  return true;
}

/** Fired on window after each item run ends, however it ended. */
export const EVIDENCE_SETTLED_EVENT = "checkevidencesettled";

function evidenceSettled(itemId) {
  globalThis.dispatchEvent?.(
    new CustomEvent(EVIDENCE_SETTLED_EVENT, { detail: { itemId } }),
  );
}

/** Serialize an item's run across tabs, including the read before a retry. */
function runOnce(item, { manual, resume }) {
  const itemId = item.id;
  const locks = globalThis.navigator?.locks;
  async function start() {
    if (resume) {
      // A different tab may have finished between two wake-ups. Read inside
      // the lock, before run() can save this tab's older snapshot.
      const check = checkWithItem(itemId);
      if (!check || sessionItem(check, itemId) !== item) return;
      if (!(await refreshCheckForRecovery(check))) return;
      if (!ownsItem(check, item) || !shouldResumeEvidenceItem(item)) return;
    }
    return run(item, manual);
  }
  if (!locks) return start();
  return locks.request(`check-item:${itemId}`, { ifAvailable: true }, (lock) =>
    lock ? start() : undefined,
  );
}

/**
 * A transport failure (offline, dead zone, DNS): `ApiError` status 0 from
 * services/api.js. Timeouts and server errors are real failures.
 * @param {any} err
 */
export function isConnectionFailure(err) {
  return err?.status === 0 && err?.body?.code !== "analyses_pending";
}

/**
 * Should an item's pipeline be (re)started without a tap? Queued, running
 * and waiting-for-connection items resume, as do failures that only need
 * their analysis re-polled or their text re-registered.
 * @param {any} item
 */
export function shouldResumeEvidenceItem(item) {
  return resumeAction(item, Date.now()) !== "wait";
}

/**
 * Start one bounded recovery cycle after automatic recovery is exhausted.
 * A server restart requires a confirmed exhausted generation; other stages
 * resume from their saved checkpoint. Ownership is claimed before any work.
 * @param {string} itemId
 */
export function retryEvidenceItem(itemId) {
  return analyzeEvidenceItem(itemId, { manual: true });
}

/**
 * Recover the exact registration metadata for an already-uploaded photo.
 * New sessions persist it at upload time; deriving it from the retained data
 * URL keeps interrupted sessions created by an older app version retryable.
 * Text artifacts have no S3 object and need no media metadata.
 * @param {any} item
 * @returns {Promise<{contentType?: string, contentLength?: number}>}
 */
async function retryMediaMetadata(item) {
  if (item.kind === "text") return {};
  if (
    typeof item.upload?.contentType === "string" &&
    Number.isInteger(item.upload?.contentLength) &&
    item.upload.contentLength > 0
  ) {
    return {
      contentType: item.upload.contentType,
      contentLength: item.upload.contentLength,
    };
  }
  if (item.media)
    return { contentType: item.media.type, contentLength: item.media.size };
  if (!item.dataUrl) {
    throw new ApiError("Uploaded photo metadata is unavailable", {
      status: 0,
      body: { code: "artifact_metadata_unavailable" },
    });
  }
  const blob = await dataUrlToBlob(item.dataUrl);
  return {
    contentType: contentTypeFromDataUrl(item.dataUrl),
    contentLength: blob.size,
  };
}

/**
 * Delete an evidence item from the session AND from the backend check.
 *
 * Local `removeItem` alone is not enough once capture is incremental: a
 * registered artifact has an ART# row (and usually an ANALYSIS#), and
 * completeCheck folds every registered artifact into the final scorecard —
 * leaving the row would file stale text (e.g. the pre-edit description) into
 * the run's permanent record.
 *
 * The backend delete goes first (it is the side that must not be skipped),
 * then the local item is removed. 404 = already deleted, which is success for
 * an idempotent UI. Everything else rethrows so the caller can keep the item
 * and surface the failure — silently dropping it locally would guarantee the
 * exact stale-artifact corruption this helper exists to prevent.
 * @param {string} itemId
 * @returns {Promise<void>}
 */
export function removeEvidenceItem(itemId) {
  const existing = removingEvidence.get(itemId);
  if (existing) return existing.pending;
  const check = checkWithItem(itemId);
  const item = sessionItem(check, itemId);
  if (!check || !item) return Promise.resolve();
  const artifactId = item.analysis?.artifactId || item.upload?.artifactId;
  if (artifactId && !connectionAvailable())
    return Promise.reject(
      new Error("Connection required to delete uploaded evidence"),
    );
  if (active.has(itemId))
    return Promise.reject(new Error("Evidence is still processing"));
  const pending = Promise.resolve()
    .then(() => removeEvidence(check, item, artifactId))
    .finally(() => {
      removingEvidence.delete(itemId);
      if (ownsItem(check, item)) updateItemAnalysis(itemId, {});
      evidenceSettled(itemId);
    });
  removingEvidence.set(itemId, { checkId: check.id, pending });
  updateItemAnalysis(itemId, {});
  return pending;
}

async function saveRemovalIntent(check, item, pending) {
  assertItem(check, item);
  const previous = item.deletionPending;
  updateItem(item.id, { deletionPending: pending });
  const saved = await confirmLocalSave(check);
  assertItem(check, item);
  if (!saved) {
    updateItem(item.id, { deletionPending: previous });
    throw new Error("Could not save evidence removal");
  }
}

async function removeEvidence(check, item, artifactId) {
  const intent = { artifactId, replay: item.deletionPending };
  await saveRemovalIntent(check, item, true);
  const options = { originSiteId: check.siteId };
  let action = transitionRemoval(intent, { type: "saved" });
  if (action === "delete") {
    try {
      await deleteArtifact(check.id, artifactId, options);
      action = transitionRemoval(intent, { type: "deleted" });
    } catch (error) {
      assertItem(check, item);
      action = transitionRemoval(intent, { type: "failed", error });
      if (action === "verify") {
        const detail = await getCheck(check.id, options);
        action = transitionRemoval(intent, {
          type: "verified",
          artifacts: detail.artifacts,
        });
      }
      if (action === "restore") await saveRemovalIntent(check, item, false);
      if (action !== "remove") throw error;
    }
  }
  // A reopened draft has its own durable deletion intent. Let that copy
  // reconcile the server result instead of writing our older snapshot.
  assertItem(check, item);
  if (item.media) {
    await deleteCapturePhoto(check, item.media.key);
    assertItem(check, item);
    removeItem(item.id, { mediaDeleted: true });
    return;
  }
  const index = check.items.indexOf(item);
  removeItem(item.id);
  if (!(await confirmLocalSave(check))) {
    if (isHeld(check)) {
      check.items.splice(index, 0, item);
      updateItemAnalysis(item.id, {});
    }
    throw new Error("Could not save evidence removal");
  }
}

export async function refreshRecoveredQuestion(item, response) {
  if (!response?.assessment) throw new Error("Missing amended assessment");
  const refreshed = assessmentFromRefreshedAnalysis({
    checkId: item.checkId,
    artifactId: item.analysis.artifactId,
    analysisId: response.analysis_id,
    assessment: response.assessment,
    // Amended coordinates win; persisted evidence coordinates are only a fallback.
    location: hasCoordinates(response.assessment.metadata)
      ? null
      : hasCoordinates(item.location)
        ? item.location
        : item.analysis.conditions?.find((condition) =>
            hasCoordinates(condition.source),
          )?.source,
  });
  const guidance = await evaluateAmendedAssessment(
    refreshed,
    item.analysis.assessment.assessmentId,
  );
  if (!guidance) throw new Error("Missing amended guidance");
  return guidance;
}

/** Reuse one amendment identity across bounded revision-conflict retries. */
async function evaluateAmendedAssessment(
  refreshed,
  previousAssessmentId,
  canPublish = () => true,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await evaluateAssessment({ ...refreshed, previousAssessmentId });
    } catch (err) {
      if (
        err?.status !== 409 ||
        err?.body?.code !== "AssessmentRevisionConflict" ||
        !previousAssessmentId
      )
        throw err;
      const latest = await getAssessmentGuidance(previousAssessmentId);
      if (!canPublish()) return null;
      if (
        latest.assessment?.assessmentId &&
        latest.assessment.assessmentId !== previousAssessmentId
      )
        return latest;
      if (!latest.assessment || attempt === 2) throw err;
    }
  }
  return null;
}

export async function refreshEvidenceAnalysis(itemId, response, opts = {}) {
  const check = checkWithItem(itemId);
  if (!check) return;
  const item = sessionItem(check, itemId);
  if (!item || !response?.assessment) return;

  const artifactId = item.analysis?.artifactId || item.upload?.artifactId;
  if (!artifactId) return;
  const analysisId =
    response.analysis_id || item.analysis?.sourceAnalysis?.analysisId;
  const concerns = concernsFromAssessment(response.assessment);
  const refreshed = assessmentFromRefreshedAnalysis({
    checkId: check.id,
    artifactId,
    analysisId,
    assessment: response.assessment,
    location: item.location,
  });
  const previousAssessmentId = item.analysis?.assessment?.assessmentId;
  const guidance = await evaluateAmendedAssessment(
    refreshed,
    previousAssessmentId,
    () => isHeld(check),
  );
  if (!guidance) return;
  const reconciled = Boolean(
    guidance.assessment?.assessmentId &&
      guidance.assessment.assessmentId !== refreshed.assessmentId,
  );
  const publishedRaw = reconciled ? guidance.assessment.rawAssessment : null;
  const currentItem = itemById(itemId);
  const currentAssessmentId = currentItem?.analysis?.assessment?.assessmentId;
  if (
    currentAssessmentId !== previousAssessmentId &&
    currentAssessmentId !== guidance.assessment?.assessmentId
  )
    return;

  if (!isHeld(check)) return;
  updateItemAnalysis(itemId, {
    status: "analyzed",
    artifactId,
    checkId: check.id,
    sourceAnalysis: {
      ...(item.analysis?.sourceAnalysis || {}),
      analysisId,
      grade:
        publishedRaw?.grade ?? response.assessment.general_conditions?.label,
      gradeDescription:
        publishedRaw?.summary ??
        response.assessment.general_conditions?.description,
      concerns: publishedRaw?.concerns ?? concerns,
    },
    assessment: guidance.assessment,
    conditions: guidance.conditions || refreshed.conditions,
    tasks: guidance.tasks || [],
    ...(opts.rejectedConditionId
      ? {
          rejectedConditionIds: [
            ...(currentItem?.analysis?.rejectedConditionIds || []),
            opts.rejectedConditionId,
          ],
        }
      : {}),
  });
  checkDuplicates(itemId, guidance.tasks || [], analysisId);
}

export async function analyzeNoIssueDescriptionEdit(itemId, text) {
  const check = checkWithItem(itemId);
  const item = sessionItem(check, itemId);
  if (!check || !item) return null;

  const read = readCaptureDeviceLocation();
  await ensureRemoteCheck(check);
  const capturedAt = new Date().toISOString();
  let location = read.atUpload();
  const artifactId = await registerTextArtifact(check.id, {
    text,
    capturedAt,
    ...(location ?? {}),
  });
  let textItemId = null;
  let lateUnsent = false;
  if (!location) {
    // GPS hadn't answered yet; send its fix if one comes within 10 s.
    void read.later.then(async (late) => {
      if (!late) return;
      location = late;
      lateUnsent = true;
      if (textItemId)
        updateItem(textItemId, { location: late, locationUnsent: true });
      // textItemId can be set while this waits, so clear the flag here.
      if (await sendLocation(null, check.id, artifactId, late)) {
        lateUnsent = false;
        if (textItemId) updateItem(textItemId, { locationUnsent: false });
      }
    });
  }
  const analysis = await waitForArtifactAnalysis(check.id, artifactId);
  if (analysis.status && analysis.status !== "analyzed") {
    throw new ApiError("Analysis failed for edited description", {
      body: { code: "analysis_failed", artifactId },
    });
  }

  const { guidance } = await guidanceFromAnalysis(
    check.id,
    artifactId,
    withLocation(analysis, location),
  );
  const hasProblems = Boolean(
    (guidance.tasks || []).length || (guidance.conditions || []).length,
  );
  if (!hasProblems) {
    updateItemAnalysis(itemId, {
      noIssuesDescription: text,
      noIssuesTextArtifactId: artifactId,
      noIssuesTextAnalysis: analysis,
    });
    return { status: "no_problems", artifactId };
  }

  updateItemAnalysis(itemId, { hideNoIssuesCard: true });
  const textItem = addItem({
    kind: "text",
    text,
    uploadedAt: capturedAt,
    ...(location ? { location } : {}),
    ...(lateUnsent ? { locationUnsent: true } : {}),
  });
  if (!textItem) return { status: "problems", artifactId };
  textItemId = textItem.id;
  updateItem(textItem.id, {
    upload: { status: "uploaded", artifactId },
  });
  updateItemAnalysis(textItem.id, {
    status: "analyzed",
    artifactId,
    checkId: check.id,
    sourceAnalysis: analysis,
    assessment: guidance.assessment,
    conditions: guidance.conditions || [],
    tasks: guidance.tasks || [],
  });
  checkDuplicates(textItem.id, guidance.tasks || [], analysis.analysisId);
  return { status: "problems", artifactId, itemId: textItem.id };
}

/**
 * Submit an answer for an analyzer follow-up question and merge the refreshed
 * condition/task state back into the local capture item.
 * @param {string} itemId
 * @param {string} conditionId
 * @param {string} answerKey
 * @param {unknown} answerValue
 * @param {{assessment?: {assessmentId?: string, assessmentRevision?: number}, conditions?: any[], tasks?: any[]} | null} [publishedGuidance]
 * @returns {Promise<AnswerAnalysisQuestionResult>}
 */
export async function answerAnalysisQuestion(
  itemId,
  conditionId,
  answerKey,
  answerValue,
  publishedGuidance = null,
) {
  const check = checkWithItem(itemId);
  const item = sessionItem(check, itemId);
  const heldAssessmentId = item?.analysis?.assessment?.assessmentId;
  const assessmentId =
    publishedGuidance?.assessment?.assessmentId || heldAssessmentId;
  if (!check || !item || !assessmentId || !conditionId || !answerKey) {
    throw new ApiError("This item has no assessment to answer against.", {
      body: { code: "missing_assessment" },
    });
  }

  let result;
  try {
    result = await submitConditionAnswers(assessmentId, conditionId, {
      answers: { [answerKey]: answerValue },
    });
  } catch (err) {
    if (err?.body?.code === "AssessmentRevisionConflict") {
      const latest = await getAssessmentGuidance(assessmentId);
      const currentId = itemById(itemId)?.analysis?.assessment?.assessmentId;
      if (isHeld(check) && currentId === heldAssessmentId)
        updateItemAnalysis(itemId, latest);
    }
    throw err;
  }
  if (!isHeld(check)) return result;
  const latestItem = itemById(itemId);
  if (
    !latestItem ||
    latestItem.analysis?.assessment?.assessmentId !== heldAssessmentId
  )
    return result;
  if (
    latestItem.analysis?.assessment?.assessmentId === assessmentId &&
    (result?.assessmentItem?.assessmentRevision ?? 0) <
      (latestItem.analysis?.assessment?.assessmentRevision ?? 0)
  )
    return result;
  const condition = result?.conditionItem;
  const task = result?.taskItem;
  const baseline =
    !publishedGuidance ||
    (latestItem.analysis?.assessment?.assessmentId === assessmentId &&
      (latestItem.analysis.assessment.assessmentRevision || 0) >
        (publishedGuidance.assessment?.assessmentRevision || 0))
      ? latestItem.analysis
      : publishedGuidance;
  const existingConditions = baseline?.conditions || [];
  const nextConditions = existingConditions.map((candidate) =>
    candidate.conditionId === conditionId ? condition || candidate : candidate,
  );
  if (
    condition &&
    !nextConditions.some((candidate) => candidate.conditionId === conditionId)
  ) {
    nextConditions.push(condition);
  }

  const nextTasks = (baseline?.tasks || []).filter(
    (candidate) => candidate.conditionId !== conditionId,
  );
  if (task) nextTasks.push(task);

  updateItemAnalysis(itemId, {
    conditions: nextConditions,
    tasks: nextTasks,
    assessment: result?.assessmentItem || latestItem.analysis?.assessment,
  });
  checkDuplicates(
    itemId,
    nextTasks,
    latestItem.analysis?.sourceAnalysis?.analysisId,
  );
  return result;
}

// Session IDs survive a reload or site switch. A late response may only
// update the exact item that started the work, including a background check.
function ownsItem(check, item) {
  return (
    checkWithItem(item.id) === check && sessionItem(check, item.id) === item
  );
}

function assertItem(check, item) {
  if (!ownsItem(check, item))
    throw new DOMException("Check owner changed", "AbortError");
}

async function saveCheckpoint(check, item) {
  assertItem(check, item);
  const saved = await confirmLocalSave(check);
  assertItem(check, item);
  if (!saved)
    throw Object.assign(new Error("Storage unavailable"), {
      leg: "storage",
      status: 400,
    });
}

async function restartAnalysis(check, item, advance) {
  await saveCheckpoint(check, item);
  const metadata = await retryMediaMetadata(item);
  assertItem(check, item);
  await withLeg("restart", () =>
    registerArtifact(
      check.id,
      {
        artifactId: item.analysis.artifactId || item.upload?.artifactId,
        s3Key: item.analysis.s3Key || item.upload?.s3Key,
        ...metadata,
        ...(item.kind === "text" ? { text: item.text } : {}),
        retryRequestId: item.analysis.restartRequestId,
        expectedGeneration: item.analysis.serverGeneration,
      },
      { originSiteId: check.siteId },
    ),
  );
  advance({ type: "restarted" });
}

// The transfer slot ends after registration. Observing analysis never holds it.
async function transferEvidence(check, item, advance, read) {
  const uploadLocation = () => (read ? read.atUpload() : item.location);
  await withLeg("start", () => ensureRemoteCheck(check));
  const action = advance({
    type: "header",
    textId:
      item.kind === "text" && !item.upload?.artifactId
        ? photoAttemptId()
        : undefined,
  });
  if (action === "text") {
    await saveCheckpoint(check, item);
    const artifactId = await withLeg("upload", () =>
      registerTextArtifact(check.id, {
        artifactId: item.upload.artifactId,
        originSiteId: check.siteId,
        text: item.text,
        capturedAt: item.uploadedAt,
        ...(uploadLocation() ?? {}),
      }),
    );
    advance({ type: "registered", upload: { artifactId } });
  } else if (action === "photo") {
    const original = item.media
      ? (await getCaptureMedia(item.media.key))?.original
      : null;
    assertItem(check, item);
    if (item.media && !original)
      throw Object.assign(new Error("Pending original is unavailable"), {
        leg: "storage",
        status: 400,
      });
    const upload = await withLeg("upload", () =>
      uploadArtifact(check.id, {
        ...(original ? { blob: original } : { dataUrl: item.dataUrl }),
        capturedAt: item.uploadedAt,
        location: uploadLocation,
        ...(item.note ? { text: item.note } : {}),
        tag: item.id,
        checkpoint: item.upload,
        originSiteId: check.siteId,
        onCheckpoint: async (checkpoint) => {
          advance({ type: "checkpoint", upload: checkpoint });
          await saveCheckpoint(check, item);
        },
        onLeg: (leg) => {
          if (leg === LEG.PUT && ownsItem(check, item))
            updateItemAnalysis(item.id, {
              stages: { uploaded: new Date().toISOString() },
            });
        },
      }),
    );
    advance({ type: "registered", upload });
  }
  const artifactId = item.analysis?.artifactId || item.upload?.artifactId;
  const sent = read?.atUpload();
  if (sent) updateItem(item.id, { location: sent });
  else if (read) {
    void read.later.then((location) => {
      if (!location || !ownsItem(check, item) || item.deletionPending) return;
      updateItem(item.id, { location, locationUnsent: true });
      return sendLocation(item.id, check.id, artifactId, location);
    });
  }
  return artifactId;
}

async function run(item, manual = false) {
  const check = checkWithItem(item.id);
  if (!check || !ownsItem(check, item)) return;
  const assertOwner = async () => {
    if (check.siteId && (await getSite())?.siteId !== check.siteId)
      throw new DOMException("Check owner changed", "AbortError");
    assertItem(check, item);
  };
  /** @param {import("../domain/evidence.js").EvidenceEvent} event */
  function advance(event) {
    assertItem(check, item);
    const step = transitionEvidence(item, event, Date.now());
    if (step.action === "wait")
      throw new DOMException("Evidence paused", "AbortError");
    if (step.patch) updateItem(item.id, step.patch);
    return step.action;
  }
  const startedAt = Date.now();
  try {
    await assertOwner();
    await saveCheckpoint(check, item);
    if (!connectionAvailable())
      throw Object.assign(new Error("Connection unavailable"), { status: 0 });
    const action = advance({
      type: "start",
      manual,
      requestId:
        item.analysis?.serverGeneration && !item.analysis.restartRequestId
          ? photoAttemptId()
          : undefined,
    });
    if (action === "lookup") {
      const detail = await getCheck(check.id, {
        originSiteId: check.siteId,
      }).catch((error) => {
        if (error.status === 404) return null;
        throw error;
      });
      await assertOwner();
      advance({ type: "lookup", artifacts: detail?.artifacts || [] });
    } else if (action === "restart") {
      await restartAnalysis(check, item, advance);
    }
    // Give GPS time to settle while the transfer is waiting for a slot.
    const read =
      hasCoordinates(item.location) ||
      item.analysis?.artifactId ||
      item.upload?.artifactId
        ? null
        : readCaptureDeviceLocation(
            item.kind === "text" ? undefined : check.flowType,
          );
    const artifactId = await withUploadSlot(async () => {
      await assertOwner();
      return transferEvidence(check, item, advance, read);
    });
    await saveCheckpoint(check, item);
    await assertOwner();
    if (item.media && item.upload?.status === "uploaded")
      // Cleanup failure leaves recoverable bytes; it must not stop analysis.
      await releaseCaptureOriginal(item.media.key, artifactId).catch(() => {});
    await evaluateArtifact(check, item, artifactId, advance);
  } catch (error) {
    if (error?.name === "AbortError" || !ownsItem(check, item)) return;
    const online = connectionAvailable();
    const saved =
      (isConnectionFailure(error) || !online) &&
      (await confirmLocalSave(check));
    if (!ownsItem(check, item)) return;
    advance({
      type: "failed",
      error,
      online,
      saved,
      startedAt,
      sample: Math.random(),
    });
    await confirmLocalSave(check);
  }
}

/** Resume independent matching after a human separation restores task identity. */
export function restartDuplicateChecks(itemId) {
  const item = itemById(itemId);
  if (item)
    checkDuplicates(
      itemId,
      item.analysis?.tasks || [],
      item.analysis?.sourceAnalysis?.analysisId,
    );
}
