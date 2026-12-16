import { scorecardWork } from "./check-recovery.js";
import { nextRecovery } from "./evidence-retry.js";

/**
 * @typedef {import("./check-recovery.js").ScorecardRecovery} Recovery
 * @typedef {import("./check-recovery.js").RecoveryContext & {
 *   check: import("./check-recovery.js").RecoveryCheck | null,
 *   removalPending?: boolean
 * }} Context
 * @typedef {{ action:"checkpoint" | "poll" | "complete", checkId:string,
 *   originSiteId:string, expectedArtifacts:number, completedAt?:string,
 *   recovery:Recovery }} Attempt
 * @typedef {{name?:string, status?:number, retryAfterMs?:number, body?:{code?:string}}} Failure
 * @typedef {{type:"wake", manual?:boolean, active?:boolean} | {type:"succeeded"} |
 *   {type:"failed", error:Failure, sample:number}} ScorecardEvent
 * @typedef {Attempt | {action:"wait" | "reuse" | "abort"} |
 *   {action:"finish", clear:boolean} | {action:"recover", recovery:Recovery}} Step
 */

/**
 * One attempt performs one effect at a time. Only its recovery record goes
 * to storage. On reload a fresh wake starts from the saved check, never
 * from an assumption that a previous poll or request succeeded.
 * @param {Attempt | null} state
 * @param {ScorecardEvent} event
 * @param {Context} context
 * @returns {Step}
 */
export function transitionScorecard(state, event, context) {
  const { check } = context;
  if (event.type === "wake") {
    const work = scorecardWork(check, {
      ...context,
      active: Boolean(state || event.active),
      manual: event.manual,
    });
    if (work.action !== "request") return work;
    return {
      ...work,
      action: "checkpoint",
      checkId: check.id,
      recovery: {
        ...check.finalizationRecovery,
        ...(event.manual ? { attempts: 0 } : {}),
        state: "working",
        nextAttemptAt: undefined,
      },
    };
  }
  if (!state) return { action: "wait" };
  if (event.type === "failed") {
    const { error, sample } = event;
    const previous = state.recovery;
    const pending = error?.body?.code === "analyses_pending";
    if (
      !context.online ||
      (!error?.status && !pending) ||
      error?.name === "AbortError" ||
      error?.name === "SiteBindingChangedError"
    )
      return { action: "recover", recovery: { ...previous, state: "waiting" } };
    // The local poll timeout also has status zero. It has its own cadence
    // and does not consume the retry budget.
    if (pending)
      return {
        action: "recover",
        recovery: {
          ...previous,
          state: "scheduled",
          nextAttemptAt: context.nowMs + 15_000,
        },
      };
    return {
      action: "recover",
      recovery: nextRecovery(
        previous,
        "complete",
        error,
        context.nowMs,
        sample,
      ),
    };
  }
  if (state.action === "complete") return { action: "finish", clear: false };

  // Re-read eligibility after both the durable checkpoint and the poll.
  const latest = scorecardWork(check, { ...context, active: false });
  if (
    check?.id !== state.checkId ||
    latest.action !== "request" ||
    latest.originSiteId !== state.originSiteId ||
    latest.expectedArtifacts !== state.expectedArtifacts ||
    latest.completedAt !== state.completedAt
  )
    return { action: "abort" };
  return {
    ...state,
    action: state.action === "checkpoint" ? "poll" : "complete",
  };
}
