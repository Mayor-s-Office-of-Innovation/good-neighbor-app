import { isSimulated311Ticket } from "./deliberate-311.js";
import { GOOD_NEIGHBOR_AGENCY } from "../integrations/sf311-client.js";

/** @typedef {Record<string, any>} Row */

// Never forward HUB bodies, request text, signed links, raw exception messages
// or the contents of notes. A job checkpoint can predate a later task result.
/** @param {Row} job */
function failure(job) {
  if (job.failureReason === "recovery_exhausted") return "exhausted";
  if (job.failureReason === "linked_review_closure") return "linked";
  if (["recovery_unconfirmed", "recovery_changed"].includes(job.failureReason))
    return "review";
  const results = (job.results || []).filter((/** @type {Row} */ r) =>
    ["failed", "partial"].includes(r.status),
  );
  const reasons = [
    job.failureReason,
    ...results.map((/** @type {Row} */ r) => r.reason),
  ];
  const tickets = results.flatMap(
    (/** @type {Row} */ r) => r.payload?.tickets || [],
  );
  const attachments = tickets.flatMap(
    (/** @type {Row} */ ticket) => ticket.attachments || [],
  );
  if (job.trigger === "city_note" || job.sk.includes("#note-"))
    return job.failureReason === "note_rejected"
      ? "noteRejected"
      : "noteUnknown";
  if (
    tickets.some(
      (/** @type {Row} */ t) => t.creationState === "pending" && !t.srNum,
    ) ||
    reasons.includes("sf311_creation_uncertain_requires_reconciliation")
  )
    return "creation";
  if (
    attachments.some((/** @type {Row} */ a) => a.status === "pending") ||
    reasons.includes("sf311_attachment_uncertain_requires_reconciliation")
  )
    return "attachmentUnknown";
  if (
    attachments.some((/** @type {Row} */ a) =>
      String(a.reason).includes("s3:ListBucket"),
    )
  )
    return "storage";
  if (reasons.includes("attachment_submission_failed")) return "attachment";
  if (reasons.some((reason) => ["22", "hub_22"].includes(String(reason))))
    return "location";
  if (reasons.some((reason) => ["21", "hub_21"].includes(String(reason))))
    return "required";
  if (results.some((/** @type {Row} */ r) => r.code === "close_311_ticket"))
    return "closure";
  return "unknown";
}

/** @param {Row} site @param {string} taskId @param {Row[]} jobs @param {Row | undefined} task */
export function recoveryCase(site, taskId, jobs, task) {
  const state = !task
    ? "missing"
    : task.supersessionReason === "issue_deleted"
      ? "deleted"
      : ["completed", "superseded", "open", "in_progress"].includes(task.status)
        ? task.status
        : "other";
  const timeline = jobs
    .map((job) => {
      const phase = job.sk.split("#")[2]?.split("-")[0];
      return {
        id: job.sk,
        phase: [
          "created",
          "filed",
          "resolved",
          "deleted",
          "note",
          "edited",
          "recovery",
        ].includes(phase)
          ? phase
          : "other",
        status: job.recoveryDisposition ? "archived" : job.status,
        outcome: recoveryOutcome(job),
        createdAt: job.createdAt,
        recordedAt: (job.results || [])
          .map((/** @type {Row} */ r) => r.recordedAt)
          .filter(Boolean)
          .sort()
          .at(-1),
        failure: failure(job),
      };
    })
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  // A task may also have a different manual filing. Only recommend closing
  // a confirmed agency-owned SR recorded on the affected job itself.
  const owned = jobs.some((job) =>
    job.results?.some((/** @type {Row} */ r) =>
      r.payload?.tickets?.some(
        (/** @type {Row} */ ticket) =>
          ticket.srNum &&
          String(ticket.responsibleAgency) === GOOD_NEIGHBOR_AGENCY &&
          !isSimulated311Ticket(ticket),
      ),
    ),
  );
  const references = new Map();
  for (const result of [
    ...jobs.flatMap((job) => job.results || []),
    ...(task?.appActionResults || []),
  ]) {
    for (const ref of [
      ...(result.payload?.tickets || []),
      ...(result.payload?.closures || []),
    ]) {
      if (isSimulated311Ticket(ref) || (!ref.sourceRequestId && !ref.srNum))
        continue;
      const reference = {
        serviceCode: ref.serviceCode,
        sourceRequestId: ref.sourceRequestId,
        srNum: ref.srNum,
      };
      references.set(JSON.stringify(reference), reference);
    }
  }
  // Keep one row per task. An older success cannot resolve a later failure.
  const outstanding = jobs.filter((job) => job.status !== "complete");
  const current = outstanding.length
    ? outstanding
    : jobs.filter((job) => !job.recoveryDisposition);
  const outcomes = current.map(recoveryOutcome).filter(Boolean);
  const latest = jobs.find(
    (job) =>
      job.recoveryDisposition &&
      job.recoveryId === task?.recoveryId &&
      job.recoveryId,
  );
  const local =
    !outstanding.length &&
    latest &&
    ["retire", "retireTest", "confirmedClosed", "link"].includes(
      latest.recoveryDisposition,
    );
  const outcome = local
    ? {
        status: "recorded",
        action: latest.recoveryDisposition,
        at: latest.recoveryDecidedAt,
      }
    : outcomes.find(
        (o) =>
          o?.status === "queued" ||
          o?.status === "running" ||
          o?.status === "stalled",
      ) ||
      outcomes.find((o) => o?.status === "unknown") ||
      outcomes.sort((a, b) =>
        String(b?.at || "").localeCompare(String(a?.at || "")),
      )[0] ||
      (!outstanding.length
        ? { status: "unknown", reason: "review" }
        : undefined);
  const failures = [...new Set(outstanding.map(failure))];
  const ended = ["completed", "deleted"].includes(state);
  const active = ["open", "in_progress"].includes(state);
  const numbers = new Set(
    [...references.values()].map((ref) => ref.srNum).filter(Boolean),
  );
  const hasSr = numbers.size > 0;
  let recommendation = "review";
  if (failures.length === 1 && numbers.size <= 1 && task) {
    const kind = failures[0];
    if (kind === "creation")
      recommendation = hasSr
        ? "match"
        : ended
          ? "verifyEnded"
          : active
            ? "verifyOpen"
            : "match";
    else if (kind === "location") recommendation = "location";
    else if (
      ["attachment", "attachmentUnknown", "storage", "closure"].includes(
        kind,
      ) &&
      hasSr
    )
      recommendation =
        owned && state === "deleted"
          ? "cancel"
          : owned && state === "completed"
            ? "resolve"
            : "inspect";
    else if (["noteUnknown", "noteRejected", "required"].includes(kind))
      recommendation = "update";
  }
  return {
    siteId: site.siteId,
    siteName: site.name || site.siteId,
    taskId,
    state,
    category: task?.category,
    issue: task?.userFriendlyLabel,
    checkId: task?.checkId,
    artifactIds: task?.sourceArtifactIds || [],
    timeline,
    activeJobIds: outstanding.map((job) => job.sk),
    outcome,
    failures,
    references: [...references.values()],
    recommendation,
  };
}

/** A disposition can mark a prior failed job complete. Require the exact
 * operation's checkpoint, never infer success from queue state alone.
 * @param {Row} job
 */
export function recoveryOutcome(job) {
  const action = job.recoveryAction;
  if (!["retry", "photo", "resolve", "cancel"].includes(action))
    return undefined;
  const base = {
    jobId: job.sk,
    action,
    ...(job.reconcilePhoto ? { reconcilePhoto: true } : {}),
  };
  if (
    !job.recoveryDisposition &&
    ["pending", "dispatched", "retry"].includes(job.status)
  ) {
    // The 311 worker has five minutes to run. A late delivery can still
    // arrive, so aging alone must never authorize a second attempt.
    const at = job.recoveryStartedAt || job.createdAt;
    const limit = job.recoveryStartedAt ? 6 : 30;
    if (Date.now() - Date.parse(at) >= limit * 60_000)
      return { ...base, status: "stalled", at, reason: "stalled" };
    return {
      ...base,
      status: job.recoveryStartedAt ? "running" : "queued",
      at: job.recoveryStartedAt || job.createdAt,
    };
  }
  const close = action === "cancel" || action === "resolve";
  const result = (job.results || []).find(
    (/** @type {Row} */ r) =>
      r.code === (close ? "close_311_ticket" : "create_311_ticket"),
  );
  const checkpoint = (
    close ? result?.payload?.closures : result?.payload?.tickets
  )?.find(
    (/** @type {Row} */ ref) =>
      job.expectedService &&
      ref.serviceCode === job.expectedService &&
      ref.srNum &&
      !isSimulated311Ticket(ref) &&
      (action === "retry"
        ? job.expectedSource && ref.sourceRequestId === job.expectedSource
        : ref.srNum === job.expectedSr),
  );
  const confirmed =
    checkpoint &&
    (close
      ? checkpoint.status === "closed" &&
        checkpoint.closedReasonCode === (action === "cancel" ? "3" : "1")
      : action === "retry" ||
        (job.expectedArtifact &&
          checkpoint.attachments?.some(
            (/** @type {Row} */ a) =>
              a.artifactId === job.expectedArtifact && a.status === "submitted",
          )));
  const at =
    job.recoveryFinishedAt ||
    (!job.failureReason ? result?.recordedAt : undefined);
  if (
    job.status === "complete" &&
    !job.recoveryDisposition &&
    !job.failureReason &&
    !job.suppressionReason &&
    job.recoveryStartedAt &&
    result?.status === "submitted" &&
    confirmed
  )
    return { ...base, status: "recovered", srNum: checkpoint.srNum, at };
  if (job.status === "failed" || job.recoveryDisposition) {
    const reason =
      job.failureReason === "recovery_unconfirmed"
        ? "unconfirmed"
        : job.failureReason === "recovery_changed"
          ? "changed"
          : failure({ ...job, results: result ? [result] : [] });
    return { ...base, status: "failed", reason, at, srNum: checkpoint?.srNum };
  }
  return { ...base, status: "unknown", reason: "review", at: undefined };
}
