import { randomUUID } from "node:crypto";
import { hasServiceRequestAttachment } from "../src/integrations/sf311-status.js";
import { cityHelpNoteExists } from "../src/task-updates/city-help-note.js";
import { summarizeAppActionResults } from "../src/analysis/guidance/app-actions.js";
import {
  taskKey,
  taskUpdateKey,
  taskUpdateTimelineGsi,
  taskUpdatePointerKey,
  taskWorklistDateGsi,
} from "../src/handlers/keys.js";

// Limit repairs to the exact saved intent. Never promote partial fan-out,
// unconfirmed creation, or another ticket's failure to success.
function repairedResults(results, record, srNum) {
  const next = structuredClone(results || []);
  let changed = false;
  for (const result of next) {
    if (
      result.code !== "create_311_ticket" ||
      result.reason !== "attachment_submission_failed" ||
      result.status !== "failed"
    )
      continue;
    const tickets = result.payload?.tickets || [];
    let matched = false;
    for (const ticket of tickets) {
      if (ticket.srNum !== srNum) continue;
      for (const photo of ticket.attachments || []) {
        if (
          photo.status !== "pending" ||
          !photo.urlHash ||
          !hasServiceRequestAttachment(record, srNum, photo.urlHash)
        )
          continue;
        photo.status = "submitted";
        photo.reconciled = true;
        delete photo.reason;
        matched = changed = true;
      }
    }
    if (
      matched &&
      tickets.every(
        (t) =>
          t.srNum &&
          t.creationState !== "pending" &&
          (t.attachments || []).every((a) => a.status === "submitted"),
      )
    ) {
      result.status = "submitted";
      delete result.reason;
    }
  }
  return changed ? next : null;
}

export function planRecovery({
  tableName,
  siteId,
  task,
  latestUpdate,
  lock,
  jobs,
  updates = new Map(),
  record,
  srNum,
}) {
  const now = new Date().toISOString();
  const { taskId } = task;
  const { pk } = taskKey(siteId, taskId);
  const items = [];
  const summary = {
    attachmentJobs: 0,
    notes: 0,
    taskRepaired: false,
    lockRepaired: false,
    timelineAdded: false,
  };
  function update(row, fields, checks) {
    const names = {},
      values = {};
    function bind([name, value], i, prefix) {
      const key = prefix + i;
      names["#" + key] = name;
      if (value === undefined) return "attribute_not_exists(#" + key + ")";
      values[":" + key] = value;
      return "#" + key + " = :" + key;
    }
    items.push({
      Update: {
        TableName: tableName,
        Key: { pk, sk: row.sk },
        UpdateExpression:
          "SET " +
          Object.entries(fields)
            .map((e, i) => bind(e, i, "f"))
            .join(", "),
        ConditionExpression: Object.entries(checks)
          .map((e, i) => bind(e, i, "c"))
          .join(" AND "),
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      },
    });
  }
  const repaired = repairedResults(task.appActionResults, record, srNum);
  let filing;
  for (const job of jobs) {
    if (
      job.status !== "failed" ||
      job.taskId !== taskId ||
      job.deliveryMode === "simulated"
    )
      continue;
    const results = repairedResults(job.results, record, srNum);
    if (results) {
      const complete = results.every((r) => r.status === "submitted");
      update(
        job,
        {
          results,
          status: complete ? "complete" : "failed",
          reconciledAt: now,
        },
        { status: "failed", results: job.results, taskId },
      );
      summary.attachmentJobs++;
      if (
        complete &&
        job.trigger === "user_confirmed" &&
        (!filing || job.createdAt < filing.createdAt)
      )
        filing = job;
    }
    const event = updates.get(job.sk);
    if (!event || job.failureReason !== "note_delivery_unknown") continue;
    const notes = structuredClone(event.cityNotes || [event]);
    let matched = false;
    for (const note of notes) {
      if (
        note.cityNoteStatus !== "unknown" ||
        note.cityNotePayload?.SRnum !== srNum ||
        !cityHelpNoteExists(record, note.cityNotePayload)
      )
        continue;
      note.cityNoteStatus = "sent";
      delete note.cityNoteLeaseExpiresAt;
      matched = true;
      summary.notes++;
    }
    if (!matched) continue;
    if (event.cityNotes)
      update(
        event,
        { cityNotes: notes },
        { taskId, cityNotes: event.cityNotes },
      );
    else
      update(
        event,
        { cityNoteStatus: "sent" },
        {
          taskId,
          cityNoteStatus: "unknown",
          cityNotePayload: event.cityNotePayload,
          cityNoteLeaseExpiresAt: undefined,
        },
      );
    if (notes.every((n) => ["sent", "suppressed"].includes(n.cityNoteStatus))) {
      items.push({
        Update: {
          TableName: tableName,
          Key: { pk, sk: job.sk },
          UpdateExpression:
            "SET #s = :done, reconciledAt = :now REMOVE failureReason",
          ConditionExpression:
            "#s = :failed AND failureReason = :reason AND taskId = :task",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: {
            ":done": "complete",
            ":now": now,
            ":failed": "failed",
            ":reason": "note_delivery_unknown",
            ":task": taskId,
          },
        },
      });
    }
  }
  if (repaired) {
    if (task.appActionStatus === "queued") throw Error("Task is queued");
    const fields = {
      appActionResults: repaired,
      appActionStatus: summarizeAppActionResults(repaired),
      updatedAt: now,
    };
    if (
      filing &&
      task.status === "in_progress" &&
      task.inProgressActionKind === "311_filed" &&
      fields.appActionStatus === "submitted" &&
      !task.notifiedAt
    ) {
      // Preserve the original filing date when confirming it days later.
      const occurredAt = new Date(filing.createdAt).toISOString();
      const updateId = randomUUID();
      fields.notifiedAt = occurredAt;
      // Never displace a newer, tied or unverifiable timeline entry.
      if (
        !task.latestUpdateId ||
        (latestUpdate?.updateId === task.latestUpdateId &&
          latestUpdate.taskId === taskId &&
          Date.parse(latestUpdate.occurredAt) < Date.parse(occurredAt))
      )
        Object.assign(fields, {
          latestUpdateId: updateId,
          latestUpdateLabel: "311 ticket filed",
        });
      if (task.canBeInProgress !== true)
        Object.assign(fields, {
          status: "completed",
          completedAt: now,
          resolvedAt: now,
          completionMethod: "311_filed",
          ...taskWorklistDateGsi(
            siteId,
            "completed",
            task.kind,
            task.severity ?? 0,
            now,
            taskId,
          ),
        });
      const key = taskUpdateKey(siteId, taskId, occurredAt, updateId);
      for (const Item of [
        {
          ...key,
          ...taskUpdateTimelineGsi(siteId, occurredAt, updateId),
          entityType: "task_update",
          taskId,
          updateId,
          type: "311_ticket_filed",
          label: "311 ticket filed",
          occurredAt,
          reconciledAt: now,
          actorId: filing.actorId ?? "site-team",
          documentationState:
            task.canBeInProgress === false
              ? "open_for_documentation"
              : "closed",
        },
        {
          ...taskUpdatePointerKey(siteId, taskId, updateId),
          entityType: "task_update_pointer",
          taskId,
          updateId,
          updateSk: key.sk,
        },
      ])
        items.push({
          Put: {
            TableName: tableName,
            Item,
            ConditionExpression: "attribute_not_exists(pk)",
          },
        });
      summary.timelineAdded = true;
    }
    update(task, fields, {
      taskId,
      status: task.status,
      updatedAt: task.updatedAt,
      appActionStatus: task.appActionStatus,
      appActionResults: task.appActionResults,
      latestUpdateId: task.latestUpdateId,
      notifiedAt: task.notifiedAt,
      inProgressActionKind: task.inProgressActionKind,
      canBeInProgress: task.canBeInProgress,
    });
    summary.taskRepaired = true;
  }
  // The worker merges the lock last. Repair its own evidence even if a
  // previous run already fixed the task and jobs. Never replace unrelated results.
  const sk = "SF311_LOCK#" + taskId;
  const results = repairedResults(lock?.results, record, srNum);
  if (results) {
    update(
      { sk },
      { results },
      { sf311Lease: undefined, results: lock.results },
    );
    summary.lockRepaired = true;
  } else if (items.length) {
    // A worker could have acquired and released its lease since the read.
    items.push({
      ConditionCheck: {
        TableName: tableName,
        Key: { pk, sk },
        ConditionExpression:
          "attribute_not_exists(sf311Lease) AND " +
          (lock?.results === undefined
            ? "attribute_not_exists(#results)"
            : "#results = :prior"),
        ExpressionAttributeNames: { "#results": "results" },
        ...(lock?.results === undefined
          ? {}
          : { ExpressionAttributeValues: { ":prior": lock.results } }),
      },
    });
  }
  return { items, summary };
}
