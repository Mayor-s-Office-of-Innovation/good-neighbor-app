import { createHash } from "node:crypto";
import { sameAppAction } from "../analysis/guidance/app-actions.js";
import {
  GOOD_NEIGHBOR_AGENCY,
  sourceRequestId,
} from "../integrations/sf311-client.js";
import { isSimulated311Ticket } from "./deliberate-311.js";

/** @typedef {Record<string, any>} Row */
/** DynamoDB maps are unordered. Keep list order significant for checkpoints.
 * @param {unknown} data */
export function recoveryVersion(data) {
  return createHash("sha256")
    .update(
      JSON.stringify(data, (_, v) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    )
    .digest("hex");
}

/** Abandoned note and user-filing jobs have finished without delivery.
 * Unknown states still block a new operation.
 * @param {Row} job */
export function blocksRecovery(job) {
  return !["retry", "failed", "complete", "abandoned"].includes(job.status);
}

export const queuedDecisions = ["retry", "photo", "resolve", "cancel"];

/** Only one unambiguous silent filing may be changed at a time. Retain
 * unrelated or conflicting checkpoints for investigation instead of guessing.
 * @param {Row | undefined} task @param {Row[]} jobs @param {Row} lock */
export function recoveryOptions(task, jobs, lock, testSite = false) {
  const actions = ["defer"];
  const review = {
    actions,
    ticket: /** @type {Row | undefined} */ (undefined),
  };
  if (
    !task ||
    !jobs.length ||
    jobs.length > 90 ||
    task.sf311Retired ||
    task.inProgressActionKind === "311_filed" ||
    jobs.some(
      (j) =>
        j.failureReason === "recovery_unconfirmed" ||
        j.trigger ||
        j.sk.includes("#note-") ||
        j.sk.includes("#filed-"),
    )
  )
    return review;
  const ended =
    task.status === "completed" && task.completionMethod !== "311_filed";
  const deleted =
    task.status === "superseded" && task.supersessionReason === "issue_deleted";
  const open = ["open", "in_progress"].includes(task.status);
  if (!ended && !deleted && !open) return review;
  const filings = (task.appActionResults || []).filter(
    (/** @type {Row} */ r) => r.code === "create_311_ticket",
  );
  const filing = filings[0];
  if (
    filings.length !== 1 ||
    filing.payload?.executionTrigger !== "task_created" ||
    filing.payload?.tickets?.length !== 1 ||
    filing.payload.resolvedServiceCodes?.length > 1
  )
    return review;
  const ticket = filing.payload.tickets[0];
  if (
    isSimulated311Ticket(ticket) ||
    String(ticket.responsibleAgency) !== GOOD_NEIGHBOR_AGENCY ||
    !/^\d+(?:\.\d+)+$/.test(ticket.serviceCode) ||
    !ticket.sourceRequestId
  )
    return review;
  const records = [
    ...task.appActionResults,
    ...jobs.flatMap((j) => j.results || []),
    ...(lock.results || []),
  ];
  for (const r of records) {
    if (
      r.code === "close_311_ticket" &&
      r.payload?.closures?.some(
        (/** @type {Row} */ c) =>
          c.srNum !== ticket.srNum || c.status === "closed",
      )
    )
      return review;
    if (r.code !== "create_311_ticket") continue;
    if (
      !sameAppAction(r, filing) ||
      (r.externalId && String(r.externalId) !== String(ticket.srNum))
    )
      return review;
    for (const t of r.payload?.tickets || []) {
      if (
        isSimulated311Ticket(t) ||
        t.serviceCode !== ticket.serviceCode ||
        t.sourceRequestId !== ticket.sourceRequestId ||
        t.srNum !== ticket.srNum ||
        t.creationState !== ticket.creationState ||
        recoveryVersion(t.attachments || []) !==
          recoveryVersion(ticket.attachments || [])
      )
        return review;
    }
  }
  if (!ticket.srNum) {
    if (!["pending", "rejected"].includes(ticket.creationState)) return review;
    if (ticket.creationState === "pending") actions.push("link");
    if (ended || deleted) actions.push("retire");
    if (testSite && open && ticket.creationState === "rejected")
      actions.push("retireTest");
    const current = task.silent311Snapshot || task;
    if (
      open &&
      ticket.creationState === "rejected" &&
      !task.actionOverride &&
      current.appActions?.some((/** @type {any} */ action) =>
        sameAppAction(action, filing),
      ) &&
      sourceRequestId({
        taskId: task.taskId,
        serviceCode: ticket.serviceCode,
      }) === ticket.sourceRequestId
    )
      actions.push("retry");
  } else {
    if (ended || deleted)
      actions.push(deleted ? "cancel" : "resolve", "confirmedClosed");
    const missing = (ticket.attachments || []).filter(
      (/** @type {Row} */ a) => a.status !== "submitted",
    );
    if (
      open &&
      missing.length === 1 &&
      ["failed", "pending"].includes(missing[0].status) &&
      task.checkId &&
      missing[0].artifactId &&
      task.sourceArtifactIds?.includes(missing[0].artifactId)
    )
      actions.push("photo");
  }
  return { actions, ticket };
}

/** Update the canonical task and lock consistently. Original job results
 * remain unchanged as historical evidence.
 * @param {Row} task @param {string} action @param {string} srNum @param {string} now */
export function revisedResults(task, action, srNum, now) {
  const results = structuredClone(task.appActionResults);
  const filing = results.find(
    (/** @type {Row} */ r) => r.code === "create_311_ticket",
  );
  const ticket = filing.payload.tickets[0];
  if (action === "confirmedClosed") {
    const closed = {
      code: "close_311_ticket",
      status: "submitted",
      recordedAt: now,
      payload: {
        closures: [
          {
            serviceCode: ticket.serviceCode,
            srNum: ticket.srNum,
            status: "closed",
            verifiedByOperator: true,
          },
        ],
      },
    };
    return [
      ...results.filter(
        (/** @type {Row} */ r) => r.code !== "close_311_ticket",
      ),
      closed,
    ];
  }
  if (["link", "retire", "retireTest", "retry"].includes(action)) {
    delete filing.diagnostics;
    delete filing.reason;
    filing.recordedAt = now;
    if (action === "link") {
      ticket.srNum = srNum;
      delete ticket.creationState;
      filing.externalId = srNum;
      filing.status = "submitted";
    } else {
      if (action === "retry" && ticket.creationState !== "rejected")
        throw new Error("recovery_changed");
      filing.status = action === "retry" ? "failed" : "skipped";
      filing.reason =
        action === "retry" ? "creation_rejected" : "retired_without_filing";
    }
  }
  return results;
}
