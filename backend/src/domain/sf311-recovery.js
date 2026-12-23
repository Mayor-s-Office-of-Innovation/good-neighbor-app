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

/** @param {Row} ticket @param {Row} other */
function sameCreation(ticket, other) {
  return Boolean(
    other &&
      !isSimulated311Ticket(other) &&
      other.sourceRequestId === ticket.sourceRequestId &&
      other.serviceCode === ticket.serviceCode &&
      (other.responsibleAgency == null ||
        String(other.responsibleAgency) === GOOD_NEIGHBOR_AGENCY),
  );
}

/** Only one unambiguous silent filing may be changed at a time. Retain
 * unrelated or conflicting checkpoints for investigation instead of guessing.
 * @param {Row | undefined} task @param {Row[]} jobs @param {Row} lock
 * @param {boolean} [testSite] @param {Row[]} [history] @param {(Row|undefined)[]} [links] */
export function recoveryOptions(
  task,
  jobs,
  lock,
  testSite = false,
  history = [],
  links = [],
) {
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
    !Array.isArray(filing.payload?.tickets) ||
    filing.payload.tickets.length !== 1
  )
    return review;
  const ticket = filing.payload.tickets[0];
  if (
    !ticket ||
    isSimulated311Ticket(ticket) ||
    String(ticket.responsibleAgency) !== GOOD_NEIGHBOR_AGENCY ||
    !/^\d+(?:\.\d+)+$/.test(ticket.serviceCode) ||
    !ticket.sourceRequestId
  )
    return review;
  // Completed checkpoints can predate a link or attachment update. Compare
  // creation identity only, without requiring the old delivery state to match.
  for (const job of history) {
    for (const result of job.results || []) {
      if (result.code !== "create_311_ticket") continue;
      const prior = result.payload?.tickets ?? [];
      if (
        !Array.isArray(prior) ||
        prior.length > 1 ||
        (result.externalId && String(result.externalId) !== ticket.srNum)
      )
        return review;
      for (const t of prior) {
        if (!sameCreation(ticket, t) || (t.srNum && t.srNum !== ticket.srNum))
          return review;
      }
    }
  }
  const records = [
    ...task.appActionResults,
    ...jobs.flatMap((j) => j.results || []),
    ...(lock.results || []),
  ];
  let multipleCodes = false;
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
    const tickets = r.payload?.tickets ?? [];
    if (!Array.isArray(tickets) || tickets.length > 1) return review;
    const codes = r.payload?.resolvedServiceCodes;
    if (codes?.length > 1) {
      if (!Array.isArray(codes) || !codes.includes(ticket.serviceCode))
        return review;
      multipleCodes = true;
    }
    if (
      !sameAppAction(r, filing) ||
      (r.externalId && String(r.externalId) !== String(ticket.srNum))
    )
      return review;
    for (const t of tickets) {
      if (
        !sameCreation(ticket, t) ||
        t.srNum !== ticket.srNum ||
        t.creationState !== ticket.creationState ||
        recoveryVersion(t.attachments || []) !==
          recoveryVersion(ticket.attachments || [])
      )
        return review;
    }
  }
  // The classifier saves its full plan before the first City call. Only the
  // recorded pending attempt can be linked; never replay the remaining codes.
  if (multipleCodes && ticket.srNum) {
    // Closure attempts replace recoveryId and complete the link follow-up.
    // Its saved filing remains evidence for this specific ticket and SR.
    const linked =
      links.some(
        (audit) =>
          audit &&
          audit.srNum === ticket.srNum &&
          audit.serviceCode === ticket.serviceCode &&
          audit.sourceRequestId === ticket.sourceRequestId,
      ) ||
      [...jobs, ...history].some(
        (j) =>
          j.failureReason === "linked_review_closure" &&
          j.recoveryAction === "link" &&
          j.results?.some((/** @type {Row} */ result) => {
            if (result.code !== "create_311_ticket") return false;
            const saved = result.payload?.tickets?.[0];
            return sameCreation(ticket, saved) && saved.srNum === ticket.srNum;
          }),
      );
    if (!linked || (!ended && !deleted) || ticket.creationState) return review;
  } else if (multipleCodes) {
    if (ticket.creationState !== "pending") return review;
    return { actions: [...actions, "link"], ticket };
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
