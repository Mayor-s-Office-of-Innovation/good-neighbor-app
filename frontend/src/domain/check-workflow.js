import { checkItems } from "./check-completion.js";
import {
  evidenceWork,
  expectedArtifactCountForCheck,
} from "./check-recovery.js";
import { transitionScorecard } from "./scorecard.js";

/**
 * @typedef {import("./check-recovery.js").RecoveryCheck} Check
 * @typedef {import("./check-recovery.js").RecoveryItem} Item
 * @typedef {import("./check-recovery.js").RecoveryContext & {
 *   activeItems?: ReadonlySet<string>, scorecardActive?: boolean, removalPending?: boolean
 * }} Context
 * @typedef {{item: Item, action: "delete" | "analyze" | "location"}} EvidenceEffect
 */

/**
 * Finish records the original submission time even when every item is offline.
 * Later attempts count the surviving items again before contacting the server.
 * @param {Check} check
 * @param {{submissionKind: "check" | "problem_report", expectedArtifacts?: number}} options
 * @param {number} nowMs
 */
export function finishCapture(check, options, nowMs) {
  return {
    status: "capture-complete",
    submittedAt: check.submittedAt || new Date(nowMs).toISOString(),
    submissionKind: options.submissionKind,
    expectedArtifacts:
      options.expectedArtifacts ?? expectedArtifactCountForCheck(check),
  };
}

/**
 * Plan one pass from the latest device record. Only a full pass may start
 * evidence work. Settlement and a manual scorecard retry must never restart
 * the upload or deletion that just failed.
 * @param {Check | null} check
 * @param {"resume" | "settled" | "manual"} event
 * @param {Context} context
 */
export function transitionCheck(check, event, context) {
  /** @type {EvidenceEffect[]} */
  const evidence = [];
  if (check && event === "resume") {
    for (const item of checkItems(check)) {
      const work = evidenceWork(item, {
        ...context,
        siteId: check.siteId,
        uploads: true,
        active: context.activeItems?.has(item.id) ?? false,
      });
      if (work.action === "delete") evidence.push({ item, action: "delete" });
      if (work.action === "resume" || work.action === "repair")
        evidence.push({ item, action: "analyze" });
      if (work.sendLocation) evidence.push({ item, action: "location" });
    }
  }
  const scorecard = transitionScorecard(
    null,
    {
      type: "wake",
      manual: event === "manual",
      active: context.scorecardActive,
    },
    { ...context, check },
  );
  return { evidence, scorecard };
}
