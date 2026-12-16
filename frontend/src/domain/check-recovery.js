import {
  checkItems,
  hasRegisteredArtifact,
  itemHasLiveEvidence,
  needsRegistrationRepair,
} from "./check-completion.js";

/**
 * @typedef {{ latitude?: number, longitude?: number }} Coordinates
 * @typedef {import("./check-completion.js").EvidenceItem & {
 *   location?: Coordinates, locationUnsent?: boolean, captureSaving?: boolean
 * }} RecoveryItem
 * @typedef {{ id: string, siteId: string, status: string, submittedAt?: string,
 *   scorecardDone?: boolean, items?: RecoveryItem[],
 *   finalizationRecovery?: {state?: string, nextAttemptAt?: number} }} RecoveryCheck
 * @typedef {{ nowMs: number, online: boolean, boundSiteId?: string }} RecoveryContext
 */

/**
 * The analyzer uses 0,0 to indicate a missing device location.
 * @param {Coordinates} value
 */
export function hasCoordinates(value) {
  return (
    !(value?.latitude === 0 && value?.longitude === 0) &&
    Number.isFinite(value?.latitude) &&
    Number.isFinite(value?.longitude) &&
    value.latitude >= -90 &&
    value.latitude <= 90 &&
    value.longitude >= -180 &&
    value.longitude <= 180
  );
}

/** @param {RecoveryItem} item */
export function hasUnsentLocation(item) {
  return Boolean(
    item?.locationUnsent &&
      hasCoordinates(item.location) &&
      hasRegisteredArtifact(item),
  );
}

/**
 * Shared by foreground capture and background recovery.
 * @param {RecoveryItem} item
 * @param {number} nowMs
 */
export function resumeAction(item, nowMs) {
  if (item?.captureSaving || item?.deletionPending) return "wait";
  const status = item?.analysis?.status;
  const recovery = item?.analysis?.recovery;
  if (["manual", "blocked"].includes(recovery?.state)) return "wait";
  if (recovery?.nextAttemptAt > nowMs) return "wait";
  if (needsRegistrationRepair(item)) return "repair";
  if (
    ["idle", "queued", "analyzing", "waiting"].includes(status) ||
    (status === "failed" && (!recovery || recovery.state === "scheduled"))
  )
    return "resume";
  return "wait";
}

/**
 * An evidence-settled event can wake scorecards only.
 * @param {RecoveryItem} item
 * @param {RecoveryContext & {siteId: string, uploads: boolean, active: boolean}} context
 */
export function evidenceWork(item, context) {
  const { online, boundSiteId, siteId, uploads, active, nowMs } = context;
  if (!online || !boundSiteId || boundSiteId !== siteId || !uploads || active)
    return { action: "wait", sendLocation: false };
  if (item.deletionPending) return { action: "delete", sendLocation: false };
  return {
    action: resumeAction(item, nowMs),
    sendLocation: hasUnsentLocation(item),
  };
}

/** @param {import("./check-completion.js").SessionCheck} check */
export function expectedArtifactCountForCheck(check) {
  return checkItems(check).filter(itemHasLiveEvidence).length;
}

/**
 * A reservation alone is insufficient. A registered terminal failure still
 * counts toward the server's coverage target.
 * @param {import("./check-completion.js").SessionCheck} check
 * @param {ReadonlySet<string>} [removing] Includes removals still being saved.
 */
export function readyForScorecard(check, removing) {
  return checkItems(check).every(
    (item) =>
      !removing?.has(item.id) &&
      !item.deletionPending &&
      (!itemHasLiveEvidence(item) ||
        (hasRegisteredArtifact(item) &&
          (item.analysis?.status === "analyzed" ||
            item.analysis?.recovery?.state === "blocked"))),
  );
}

/**
 * @param {RecoveryCheck | null} check
 * @param {RecoveryContext & {active: boolean, manual?: boolean, removing?: ReadonlySet<string>}} context
 */
export function scorecardWork(check, context) {
  const { online, nowMs, boundSiteId, active, manual } = context;
  if (
    !check?.id ||
    check.status !== "capture-complete" ||
    check.scorecardDone ||
    !boundSiteId ||
    check.siteId !== boundSiteId
  )
    return { action: "wait" };
  if (active) return { action: "reuse" };
  if (!readyForScorecard(check, context.removing)) return { action: "wait" };
  const expectedArtifacts = expectedArtifactCountForCheck(check);
  if (!expectedArtifacts)
    return { action: "finish", clear: checkItems(check).length === 0 };
  const recovery = check.finalizationRecovery;
  if (
    !online ||
    recovery?.state === "blocked" ||
    (recovery?.state === "manual") !== Boolean(manual) ||
    (!manual && recovery?.nextAttemptAt > nowMs)
  )
    return { action: "wait" };
  return {
    action: "request",
    expectedArtifacts,
    originSiteId: check.siteId,
    completedAt: check.submittedAt,
  };
}

// A weak signal may never produce an online event. Keep probing once a minute.
export const WAITING_RETRY_MS = 60_000;

/**
 * Choose the earliest useful wake-up across the bound site's held checks.
 * @param {RecoveryCheck[]} checks
 * @param {RecoveryContext} context
 * @returns {number | null} Milliseconds until the next pass, or no timer.
 */
export function nextRecoveryDelay(checks, { boundSiteId, online, nowMs }) {
  if (!boundSiteId) return null;
  let delay = null;
  function pending(deadline = undefined) {
    delay = Math.min(
      delay ?? WAITING_RETRY_MS,
      online && deadline !== undefined
        ? Math.max(1000, deadline - nowMs)
        : WAITING_RETRY_MS,
    );
  }
  for (const check of checks) {
    if (check?.siteId !== boundSiteId) continue;
    for (const item of checkItems(check)) {
      const recovery = item.analysis?.recovery;
      if (item.deletionPending) pending();
      else if (recovery?.state === "scheduled")
        pending(recovery.nextAttemptAt ?? 0);
      else if (
        item.analysis?.status === "waiting" ||
        needsRegistrationRepair(item) ||
        hasUnsentLocation(item)
      )
        pending();
    }
    const finalization = check.finalizationRecovery;
    if (
      check.status === "capture-complete" &&
      !check.scorecardDone &&
      !["manual", "blocked"].includes(finalization?.state)
    )
      pending(finalization?.nextAttemptAt);
  }
  return delay;
}
