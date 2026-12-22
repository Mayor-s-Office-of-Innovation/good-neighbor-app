import {
  evidenceDeletionKey,
  evidenceIds,
  retractableTask,
} from "../analysis/guidance/evidence-deletion.js";
import { executeRecovery } from "./sf311-recovery.js";
import { definitiveSilentFailure } from "../domain/silent-311-results.js";
import {
  withSilent311Guard,
  Silent311Suppressed,
  isSilent311Task,
} from "../domain/silent-311.js";
import { ChangeMessageVisibilityCommand, SQSClient } from "@aws-sdk/client-sqs";
import { randomUUID } from "node:crypto";
import {
  GetCommand,
  UpdateCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { getConfig } from "../config.js";
import {
  taskKey,
  taskUpdateKey,
  taskUpdatePointerKey,
  taskUpdateTimelineGsi,
  taskWorklistDateGsi,
} from "../handlers/keys.js";
import { logServerError } from "../lib/log-server-error.js";
import { deliverCityHelpNote } from "../task-updates/city-help-note.js";
import {
  reportSf311Failure,
  reportSf311Results,
  sf311Failure,
} from "../integrations/sf311-observability.js";
import {
  executeAppActions,
  eligibleTicketsForClosure,
  is311SubmissionEnabled,
  mergeAppActionResults,
  sameAppAction,
  summarizeAppActionResults,
} from "../analysis/guidance/app-actions.js";

const sqs = new SQSClient({});
const permanentReasons = new Set([
  "missing_location",
  "insufficient_classifier_information",
  "missing_service_code",
  "no_service_codes",
  "responsible_agency_not_found",
]);
/**
 * A tapped filing gives up on the queue's last delivery, so the task ends
 * `failed` (and the card offers retry) instead of the message reaching the
 * DLQ with the task stuck `queued`. Keep in sync with the submissions
 * and dedicated 311 queues' `maxReceiveCount` in Terraform.
 */
export const MAX_FILING_ATTEMPTS = 5;

/** @param {string | undefined} receiveCount
 * @param {number} [leaseWaitSeconds]
 */
export function retryDelaySeconds(receiveCount, leaseWaitSeconds = 0) {
  const count = Number(receiveCount);
  const attempt = Number.isSafeInteger(count) && count > 0 ? count : 1;
  const backoff = Math.min(900, 30 * 2 ** Math.min(attempt - 1, 5));
  return Math.min(900, Math.max(backoff, leaseWaitSeconds));
}

/** Keep durable ticket/closure checkpoints even when a later operation fails.
 * @param {import("../analysis/guidance/app-actions.js").AppActionResult[]} prior
 * @param {import("../analysis/guidance/app-actions.js").AppActionResult} result
 */
export function mergeBackgroundResult(prior, result) {
  const previous = prior.find((entry) => sameAppAction(entry, result));
  const payload = { ...previous?.payload, ...result.payload };
  for (const key of ["tickets", "closures"]) {
    const entries = new Map();
    const before = /** @type {Record<string, any>[]} */ (
      previous?.payload?.[key] || []
    );
    const after = /** @type {Record<string, any>[]} */ (
      result.payload?.[key] || []
    );
    for (const entry of [...before, ...after]) {
      const existing = entries.get(entry.serviceCode);
      if (existing?.status === "closed" || (existing?.srNum && !entry.srNum))
        continue;
      entries.set(entry.serviceCode, entry);
    }
    if (entries.size) payload[key] = [...entries.values()];
  }
  return mergeAppActionResults(prior, { ...result, payload });
}

/** @type {import("aws-lambda").SQSHandler} */
export const handler = async (event) => {
  for (const record of event.Records) {
    const attempt = Number(record.attributes?.ApproximateReceiveCount) || 1;
    let message;
    try {
      message = JSON.parse(record.body);
      await runJob(message, {
        receiveCount: attempt,
      });
    } catch (error) {
      if (!(/** @type {{sf311Reported?: boolean}} */ (error)?.sf311Reported)) {
        reportSf311Failure("job", sf311Failure(error).reason, {
          terminal: attempt >= MAX_FILING_ATTEMPTS,
          attempt,
          messageId: record.messageId,
          jobId: message?.jobSk,
          siteId: message?.siteId,
          taskId: message?.taskId,
        });
      }
      // A preflight error on the last receive would otherwise leave the
      // outbox dispatched forever. Never overwrite a reservation or a result.
      if (
        attempt >= MAX_FILING_ATTEMPTS &&
        message?.jobPk === `SITE#${message?.siteId}` &&
        typeof message?.jobSk === "string" &&
        message.jobSk.startsWith(`SF311_JOB#${message.taskId}#recovery-`)
      ) {
        try {
          await ddb.send(
            new UpdateCommand({
              TableName: getConfig().dynamoTable,
              Key: { pk: message.jobPk, sk: message.jobSk },
              ConditionExpression:
                "attribute_exists(recoveryAction) AND attribute_not_exists(recoveryStartedAt) AND #s IN (:pending,:dispatched,:retry)",
              UpdateExpression:
                "SET #s = :failed, failureReason = :reason, recoveryFinishedAt = :now",
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: {
                ":pending": "pending",
                ":dispatched": "dispatched",
                ":retry": "retry",
                ":failed": "failed",
                ":reason": "recovery_exhausted",
                ":now": new Date().toISOString(),
              },
            }),
          );
        } catch (writeError) {
          if (
            !(
              writeError instanceof Error &&
              writeError.name === "ConditionalCheckFailedException"
            )
          )
            console.error("Could not record exhausted 311 recovery");
        }
      }
      // The dispatcher invokes us with one record and reports this rejection as
      // a partial batch failure. Never acknowledge a failed visibility update.
      const config = getConfig();
      // Old messages still drain on submissions. A dedicated-queue URL must
      // never be used with a receipt handle from the old queue.
      const queueUrl =
        config.sf311QueueUrl &&
        record.eventSourceARN?.endsWith(
          `:${config.sf311QueueUrl.split("/").pop()}`,
        )
          ? config.sf311QueueUrl
          : config.queueUrl;
      const leaseWait = /** @type {{retryAfterSeconds?: number}} */ (error)
        ?.retryAfterSeconds;
      await sqs.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: queueUrl,
          ReceiptHandle: record.receiptHandle,
          VisibilityTimeout: retryDelaySeconds(
            record.attributes?.ApproximateReceiveCount,
            leaseWait,
          ),
        }),
      );
      throw error;
    }
  }
};

/**
 * @param {{siteId: string, taskId: string, jobPk: string, jobSk: string}} message
 * @param {{ receiveCount?: number }} [delivery]
 */
export async function runJob(message, delivery = {}) {
  const { dynamoTable: tableName } = getConfig();
  const jobKey = { pk: message.jobPk, sk: message.jobSk };
  if (
    jobKey.pk !== `SITE#${message.siteId}` ||
    !jobKey.sk.startsWith(`SF311_JOB#${message.taskId}#`)
  )
    throw new Error("Invalid SF311 job");
  /** @param {{pk: string, sk: string}} Key */
  const read = async (Key) =>
    (
      await ddb.send(
        new GetCommand({ TableName: tableName, Key, ConsistentRead: true }),
      )
    ).Item;
  const job = await read(jobKey);
  if (!job || ["complete", "failed"].includes(job.status)) return;
  if (!is311SubmissionEnabled())
    throw new Error("SF311 processing is disabled");
  const key = taskKey(message.siteId, message.taskId);
  const lockKey = { pk: jobKey.pk, sk: `SF311_LOCK#${message.taskId}` };
  const token = randomUUID();
  const now = new Date();
  // Longer than the worker's 300-second maximum runtime. Independent of task
  // status so a user's completion can still proceed while City requests run.
  const expires = new Date(now.getTime() + 360_000).toISOString();
  const claimed = await ddb
    .send(
      new UpdateCommand({
        TableName: tableName,
        Key: lockKey,
        UpdateExpression:
          "SET sf311Lease = :token, sf311LeaseExpiresAt = :expires",
        ConditionExpression:
          "attribute_not_exists(sf311Lease) OR sf311LeaseExpiresAt < :now",
        ExpressionAttributeValues: {
          ":token": token,
          ":expires": expires,
          ":now": now.toISOString(),
        },
        ReturnValues: "ALL_NEW",
      }),
    )
    .catch(async (error) => {
      if (error?.name === "ConditionalCheckFailedException") {
        error.code = "sf311_lease_contended";
        const lock = await read(lockKey);
        const remaining = Date.parse(lock?.sf311LeaseExpiresAt) - Date.now();
        if (Number.isFinite(remaining) && remaining > 0)
          error.retryAfterSeconds = Math.ceil(remaining / 1000) + 1;
      }
      throw error;
    });
  let results =
    /** @type {import("../analysis/guidance/app-actions.js").AppActionResult[]} */ ([]);
  /** @param {import("../analysis/guidance/app-actions.js").AppActionResult} result */
  const checkpoint = async (result) => {
    const next = mergeBackgroundResult(results, result);
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: tableName,
              Key: lockKey,
              UpdateExpression: "SET results = :results",
              ConditionExpression: "sf311Lease = :token",
              ExpressionAttributeValues: { ":token": token, ":results": next },
            },
          },
          {
            Update: {
              TableName: tableName,
              Key: jobKey,
              UpdateExpression: "SET results = :results",
              ExpressionAttributeValues: { ":results": next },
            },
          },
        ],
      }),
    );
    results = next;
  };
  try {
    // An operator may have retired this delivery between the first read
    // and acquiring the lease. Never act on that stale snapshot.
    const currentJob = await read(jobKey);
    if (!currentJob || ["complete", "failed"].includes(currentJob.status))
      return;
    // Notes run under the same per-task lock as filings and closures, but
    // don't depend on the task's status.
    if (job.trigger === "city_note") {
      await sendQueuedCityNote({
        tableName,
        message,
        jobKey,
        job,
        read,
        attempt: delivery.receiveCount ?? 1,
      });
      return;
    }
    let task = await read(key);
    if (
      task &&
      !job.recoveryAction &&
      job.trigger !== "user_confirmed" &&
      isSilent311Task(task)
    )
      await withSilent311Guard(String(task.createdAt || ""), async () => {});
    if (!task || task.status === "completing" || task.status === "resolving")
      throw new Error("SF311 task unavailable");
    for (const result of [
      ...(task.appActionResults || []),
      ...(job.results || []),
      ...(claimed.Attributes?.results || []),
    ])
      results = mergeBackgroundResult(results, result);
    if (job.recoveryAction) {
      // Reserve one attempt under the lease. If a worker dies after sending,
      // the next delivery must never repeat a potentially accepted request.
      const held = {
        ConditionCheck: {
          TableName: tableName,
          Key: lockKey,
          ConditionExpression: "sf311Lease = :token",
          ExpressionAttributeValues: { ":token": token },
        },
      };
      const fail = async (/** @type {string} */ reason) => {
        await ddb.send(
          new TransactWriteCommand({
            TransactItems: [
              held,
              {
                Update: {
                  TableName: tableName,
                  Key: jobKey,
                  UpdateExpression:
                    "SET #s = :failed, failureReason = :why, recoveryFinishedAt = :finished",
                  ExpressionAttributeNames: { "#s": "status" },
                  ExpressionAttributeValues: {
                    ":failed": "failed",
                    ":why": reason,
                    ":finished": new Date().toISOString(),
                  },
                },
              },
            ],
          }),
        );
        reportSf311Failure("job", reason, {
          terminal: true,
          attempt: delivery.receiveCount ?? 1,
          jobId: message.jobSk,
          taskId: message.taskId,
          siteId: message.siteId,
        });
      };
      if (currentJob.recoveryStartedAt) {
        await fail("recovery_unconfirmed");
        return;
      }
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            held,
            {
              Update: {
                TableName: tableName,
                Key: jobKey,
                UpdateExpression: "SET recoveryStartedAt = :now",
                ConditionExpression:
                  "attribute_not_exists(recoveryStartedAt) AND #s IN (:pending,:dispatched,:retry)",
                ExpressionAttributeNames: { "#s": "status" },
                ExpressionAttributeValues: {
                  ":now": now.toISOString(),
                  ":pending": "pending",
                  ":dispatched": "dispatched",
                  ":retry": "retry",
                },
              },
            },
          ],
        }),
      );
      try {
        const result = await withSilent311Guard(task.createdAt, () =>
          executeRecovery({
            task: /** @type {Record<string,any>} */ (task),
            job: currentJob,
            results,
            checkpoint,
            read,
          }),
        );
        await checkpoint(result);
        const ok = result.status === "submitted";
        await ddb.send(
          new TransactWriteCommand({
            TransactItems: [
              held,
              {
                Update: {
                  TableName: tableName,
                  Key: key,
                  UpdateExpression:
                    "SET appActionResults = :results, appActionStatus = :summary",
                  ConditionExpression:
                    "recoveryId = :id AND #s = :prior AND appActionResults = :before",
                  ExpressionAttributeNames: { "#s": "status" },
                  ExpressionAttributeValues: {
                    ":id": job.recoveryId,
                    ":prior": task.status,
                    ":before": task.appActionResults,
                    ":results": results,
                    ":summary": summarizeAppActionResults(results),
                  },
                },
              },
              {
                Update: {
                  TableName: tableName,
                  Key: jobKey,
                  UpdateExpression:
                    "SET #s = :state, recoveryFinishedAt = :finished",
                  ExpressionAttributeNames: { "#s": "status" },
                  ExpressionAttributeValues: {
                    ":state": ok ? "complete" : "failed",
                    ":finished": new Date().toISOString(),
                  },
                },
              },
            ],
          }),
        );
        if (!ok)
          reportSf311Results([result], {
            terminal: true,
            attempt: delivery.receiveCount ?? 1,
            jobId: message.jobSk,
            taskId: message.taskId,
            siteId: message.siteId,
          });
      } catch (error) {
        await fail(
          error instanceof Silent311Suppressed ||
            (error instanceof Error && error.message === "recovery_changed")
            ? "recovery_changed"
            : "recovery_unconfirmed",
        );
      }
      return;
    }
    if (job.trigger === "user_confirmed") {
      await fileUserConfirmed({
        tableName,
        message,
        jobKey,
        lockKey,
        token,
        job,
        task,
        results,
        checkpoint,
        read,
        attempt: delivery.receiveCount ?? 1,
      });
      return;
    }
    if (task.sf311Retired) {
      await ddb.send(
        new UpdateCommand({
          TableName: tableName,
          Key: jobKey,
          UpdateExpression: "SET #s = :done",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":done": "complete" },
        }),
      );
      return;
    }
    const guardedTask = { ...task, ...(task.silent311Snapshot || {}) };
    /** @template T @param {() => Promise<T>} run */
    const guard = (run) =>
      isSilent311Task(guardedTask)
        ? withSilent311Guard(String(guardedTask.createdAt || ""), run)
        : run();
    await guard(async () => {});
    const silentActions =
      /** @type {import("../analysis/guidance/app-actions.js").AppAction[]} */ (
        guardedTask.appActions || []
      ).filter(
        (action) =>
          action.code === "create_311_ticket" &&
          action.payload?.executionTrigger === "task_created",
      );
    const alreadyFiled = silentActions.every((action) =>
      results.some(
        (result) =>
          result.status === "submitted" &&
          result.payload?.executionTrigger !== "user_confirmed" &&
          sameAppAction(
            {
              ...result,
              payload: {
                ...result.payload,
                executionTrigger: "task_created",
              },
            },
            action,
          ),
      ),
    );
    // Read after claiming the lease: cleanup uses that same lease to exclude
    // workers before superseding a task. A durable deletion intent also stops
    // queued work while cleanup is awaiting retry.
    const ids = evidenceIds(task);
    const evidenceRemoved =
      task.checkId &&
      ids.length === 1 &&
      retractableTask(task, ids[0]) &&
      (await read(evidenceDeletionKey(message.siteId, task.checkId, ids[0])));
    if (
      !["superseded", "deleted"].includes(task.status) &&
      !alreadyFiled &&
      (!task.actionOverride || jobKey.sk.endsWith("#created")) &&
      !evidenceRemoved
    ) {
      const created = await guard(async () =>
        executeAppActions(guardedTask.appActions || [], {
          tableName,
          siteId: message.siteId,
          taskId: message.taskId,
          task: guardedTask,
          priorResults: results,
          trigger: "task_created",
          onCheckpoint: checkpoint,
        }),
      );
      await guard(async () => {});
      for (const result of created) await checkpoint(result);
    }
    // A user may have finished the work while the City filing was underway.
    task = await read(key);
    if (!task || task.status === "completing")
      throw new Error("SF311 task changed; retry after completion");
    if (
      ((task.status === "completed" && task.completionMethod !== "311_filed") ||
        (task.status === "superseded" &&
          ["issue_deleted", "analysis_condition_rejected"].includes(
            task.supersessionReason,
          ))) &&
      eligibleTicketsForClosure(results).size
    ) {
      const closurePayload =
        task.status === "superseded" ? { closedReasonCode: "3" } : {};
      const closed = await guard(async () =>
        executeAppActions(
          [
            {
              code: "close_311_ticket",
              payload: closurePayload,
            },
          ],
          {
            tableName,
            siteId: message.siteId,
            taskId: message.taskId,
            task,
            priorResults: results,
            onCheckpoint: checkpoint,
          },
        ),
      );
      await guard(async () => {});
      for (const result of closed) await checkpoint(result);
    }
    // Re-read after remote calls; only merge integration fields, never replace
    // a task whose status/notes were concurrently changed by its user.
    task = await read(key);
    if (!task || task.status === "completing")
      throw new Error("SF311 task changed; retry after completion");
    let merged = task.appActionResults || [];
    for (const result of results)
      merged = mergeBackgroundResult(merged, result);
    // Retain every checkpoint, but evaluate only this background job's work.
    // A proven no-ticket failure becomes historical when its action is replaced.
    // Unknown or partial outcomes remain eligible for reconciliation/alerts.
    const jobResults = results.filter(
      (result) =>
        result.payload?.executionTrigger !== "user_confirmed" &&
        (silentActions.some((action) => sameAppAction(result, action)) ||
          !definitiveSilentFailure(result)),
    );
    const failures = jobResults.filter((result) =>
      ["failed", "partial"].includes(result.status),
    );
    // Only definitive validation failures are terminal. Partial/uncertain City
    // outcomes retain their checkpoints and continue through retry/reconciliation.
    const terminal =
      failures.length > 0 &&
      failures.every(
        (result) =>
          result.status === "failed" &&
          permanentReasons.has(result.reason || ""),
      );
    const retry = failures.length > 0 && !terminal;
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: tableName,
              Key: lockKey,
              ConditionExpression: "sf311Lease = :token",
              ExpressionAttributeValues: { ":token": token },
            },
          },
          {
            Update: {
              TableName: tableName,
              Key: key,
              UpdateExpression:
                "SET appActionResults = :results, appActionStatus = :actionStatus",
              ConditionExpression:
                "#status = :status AND " +
                (task.appActionStatus !== undefined
                  ? "appActionStatus = :priorStatus AND "
                  : "attribute_not_exists(appActionStatus) AND ") +
                (task.appActionResults
                  ? "appActionResults = :prior"
                  : "attribute_not_exists(appActionResults)"),
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: {
                ":status": task.status,
                ":results": merged,
                // An older silent job must not mark a newly queued deliberate
                // filing as submitted (which would make its worker abandon it).
                ":actionStatus":
                  task.inProgressActionKind === "311_filed"
                    ? task.appActionStatus
                    : summarizeAppActionResults(merged),
                ...(task.appActionStatus !== undefined
                  ? { ":priorStatus": task.appActionStatus }
                  : {}),
                ...(task.appActionResults
                  ? { ":prior": task.appActionResults }
                  : {}),
              },
            },
          },
          {
            Update: {
              TableName: tableName,
              Key: jobKey,
              UpdateExpression: "SET #status = :status, results = :results",
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: {
                ":status": terminal ? "failed" : retry ? "retry" : "complete",
                ":results": results,
              },
            },
          },
        ],
      }),
    );
    reportSf311Results(jobResults, {
      terminal: terminal || (delivery.receiveCount ?? 1) >= MAX_FILING_ATTEMPTS,
      attempt: delivery.receiveCount ?? 1,
      jobId: message.jobSk,
      taskId: message.taskId,
      siteId: message.siteId,
    });
    if (retry)
      throw Object.assign(
        new Error("SF311 action failed; retry from durable checkpoint"),
        { sf311Reported: true },
      );
  } catch (error) {
    if (!(error instanceof Silent311Suppressed)) throw error;
    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: jobKey,
        UpdateExpression:
          "SET #status = :complete, suppressionReason = :reason",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":complete": "complete",
          ":reason": "silent_filing_disabled",
        },
      }),
    );
  } finally {
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: tableName,
          Key: lockKey,
          UpdateExpression: "REMOVE sf311Lease, sf311LeaseExpiresAt",
          ConditionExpression: "sf311Lease = :token",
          ExpressionAttributeValues: { ":token": token },
        }),
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "ConditionalCheckFailedException"
      )
        console.error("SF311 lease release failed; lease will expire", {
          name: error instanceof Error ? error.name : "UnknownError",
        });
    }
  }
}

/**
 * A "City help is no longer needed" note queued by the task-updates handler.
 * Delivery itself (claim, send, reconcile, never blindly resend) lives in
 * `task-updates/city-help-note.js`; this reads the note's `cityNoteStatus`
 * afterwards to decide what happens to the job:
 * - `sent` or `suppressed` (or nothing to send): `complete`;
 * - `failed` (HUB rejected it): job `failed`, no retry;
 * - `pending` or `unknown`: throw so SQS redelivers with backoff. On the last
 *   delivery the job is `failed` and an alert fires. A `pending` note (never
 *   sent) becomes `failed`; an `unknown` one (may have arrived) stays as is
 *   for an operator to check.
 * @param {object} ctx
 * @param {string} ctx.tableName
 * @param {{siteId: string, taskId: string, jobSk: string}} ctx.message
 * @param {{pk: string, sk: string}} ctx.jobKey
 * @param {Record<string, any>} ctx.job
 * @param {(key: {pk: string, sk: string}) => Promise<Record<string, any> | undefined>} ctx.read
 * @param {number} ctx.attempt
 * @returns {Promise<void>}
 */
async function sendQueuedCityNote(ctx) {
  const { tableName, message, jobKey, job } = ctx;
  const { siteId, taskId } = message;
  /**
   * @param {string} status
   * @param {string} [reason]
   * @returns {Promise<unknown>}
   */
  const finishJob = (status, reason) =>
    ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: jobKey,
        UpdateExpression: reason
          ? "SET #status = :status, failureReason = :reason"
          : "SET #status = :status",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":status": status,
          ...(reason ? { ":reason": reason } : {}),
        },
      }),
    );
  const updateKey = job.updateSk
    ? { pk: jobKey.pk, sk: String(job.updateSk) }
    : job.updateId && job.updateOccurredAt
      ? taskUpdateKey(
          siteId,
          taskId,
          String(job.updateOccurredAt),
          String(job.updateId),
        )
      : undefined;
  const update = updateKey ? await ctx.read(updateKey) : undefined;
  if (!updateKey || !update || update.taskId !== taskId)
    return void (await finishJob("abandoned"));

  const delivered = await deliverCityHelpNote(tableName, siteId, update, {
    terminal: false,
    failOnRejection: true,
  });
  if (delivered) return void (await finishJob("complete"));
  const notes = Array.isArray(update.cityNotes) ? update.cityNotes : [update];
  const outstanding = notes.filter(
    (note) => !["sent", "suppressed", "failed"].includes(note.cityNoteStatus),
  );
  if (
    !outstanding.length &&
    notes.some((note) => note.cityNoteStatus === "failed")
  )
    return void (await finishJob("failed", "note_rejected"));
  if (ctx.attempt < MAX_FILING_ATTEMPTS)
    throw Object.assign(
      new Error("City note not confirmed; retry from its delivery record"),
      { sf311Reported: true },
    );

  const neverSent = outstanding.every(
    (note) => note.cityNoteStatus === "pending",
  );
  const reason = neverSent ? "note_not_sent" : "note_delivery_unknown";
  reportSf311Failure("note", neverSent ? "sf311_error" : reason, {
    terminal: true,
    attempt: ctx.attempt,
    jobId: message.jobSk,
    taskId,
    siteId,
  });
  // Only a note no attempt ever sent is safe to call failed.
  for (const [index, note] of notes.entries()) {
    if (note.cityNoteStatus !== "pending") continue;
    const prefix = Array.isArray(update.cityNotes)
      ? `cityNotes[${index}].`
      : "";
    await ddb
      .send(
        new UpdateCommand({
          TableName: tableName,
          Key: updateKey,
          UpdateExpression: `SET ${prefix}cityNoteStatus = :failed`,
          ConditionExpression: `${prefix}cityNoteStatus = :pending AND attribute_not_exists(${prefix}cityNoteLeaseExpiresAt)`,
          ExpressionAttributeValues: {
            ":failed": "failed",
            ":pending": "pending",
          },
        }),
      )
      .catch((error) => {
        if (error?.name !== "ConditionalCheckFailedException") throw error;
      });
  }
  await finishJob("failed", reason);
}

/**
 * A "File 311 ticket" tap queued by `analysis/guidance/sf311-filing-queue.js`.
 * Runs the task's user-confirmed actions, then records the outcome on the
 * task the way the old in-request path did:
 * - filed: timeline entry, and tasks that cannot be in progress complete
 *   with `completionMethod: "311_filed"`;
 * - retryable failure: back to `queued`, and the throw makes the handler
 *   back off and let SQS redeliver;
 * - permanent failure or last try: `failed`. The task stays `in_progress` so
 *   the card can offer a retry tap, which queues a new job.
 * @param {object} ctx
 * @param {string} ctx.tableName
 * @param {{siteId: string, taskId: string}} ctx.message
 * @param {{pk: string, sk: string}} ctx.jobKey
 * @param {{pk: string, sk: string}} ctx.lockKey
 * @param {string} ctx.token
 * @param {Record<string, any>} ctx.job
 * @param {Record<string, any>} ctx.task
 * @param {import("../analysis/guidance/app-actions.js").AppActionResult[]} ctx.results
 * @param {(result: import("../analysis/guidance/app-actions.js").AppActionResult) => Promise<void>} ctx.checkpoint
 * @param {(key: {pk: string, sk: string}) => Promise<Record<string, any> | undefined>} ctx.read
 * @param {number} ctx.attempt
 * @returns {Promise<void>}
 */
async function fileUserConfirmed(ctx) {
  const { tableName, message, jobKey, task } = ctx;
  const { siteId, taskId } = message;
  const key = taskKey(siteId, taskId);
  /** @param {Record<string, any> | undefined} item */
  const waiting = (item) =>
    item?.status === "in_progress" &&
    item.inProgressActionKind === "311_filed" &&
    item.appActionStatus === "queued";
  /** @param {string} status */
  const finishJob = (status) =>
    ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: jobKey,
        UpdateExpression: "SET #status = :status",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":status": status },
      }),
    );
  // The task moved on (resolved, or filed by an earlier job): nothing to do.
  if (!waiting(task)) return void (await finishJob("abandoned"));

  const executed = await executeAppActions(task.appActions || [], {
    tableName,
    siteId,
    taskId,
    task,
    priorResults: ctx.results,
    trigger: "user_confirmed",
    onCheckpoint: ctx.checkpoint,
  });
  for (const result of executed) await ctx.checkpoint(result);
  const filing = executed.find((result) => result.code === "create_311_ticket");
  const filed = filing?.status === "submitted";
  const retry =
    !filed &&
    filing?.status === "failed" &&
    !permanentReasons.has(filing.reason || "") &&
    // A City outcome we can't confirm needs an operator, not another try.
    !(filing.reason || "").endsWith("_requires_reconciliation") &&
    ctx.attempt < MAX_FILING_ATTEMPTS;

  // Re-read after the remote calls; the checkpoints above keep any filed
  // ticket even if the task changed meanwhile.
  const current = await ctx.read(key);
  if (!waiting(current)) return void (await finishJob("abandoned"));
  let merged = current?.appActionResults || [];
  for (const result of executed) merged = mergeBackgroundResult(merged, result);

  const now = new Date().toISOString();
  const updateId = randomUUID();
  const completes = filed && current?.canBeInProgress !== true;
  /** @type {Record<string, unknown>} */
  const set = {
    appActionResults: merged,
    appActionStatus: filed
      ? summarizeAppActionResults(merged)
      : retry
        ? "queued"
        : "failed",
    updatedAt: now,
    ...(filed
      ? {
          notifiedAt: now,
          latestUpdateId: updateId,
          latestUpdateLabel: "311 ticket filed",
        }
      : {}),
    ...(completes
      ? {
          status: "completed",
          completedAt: now,
          resolvedAt: now,
          completionMethod: "311_filed",
          ...taskWorklistDateGsi(
            siteId,
            "completed",
            String(current?.kind),
            Number(current?.severity ?? 0),
            now,
            taskId,
          ),
        }
      : {}),
  };
  /** @type {Record<string, string>} */
  const names = { "#status": "status" };
  /** @type {Record<string, unknown>} */
  const values = {
    ":inProgress": "in_progress",
    ":queued": "queued",
    ...(current?.appActionResults
      ? { ":prior": current.appActionResults }
      : {}),
  };
  const assignments = Object.entries(set).map(([attribute, value], index) => {
    names[`#a${index}`] = attribute;
    values[`:a${index}`] = value;
    return `#a${index} = :a${index}`;
  });
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          ConditionCheck: {
            TableName: tableName,
            Key: ctx.lockKey,
            ConditionExpression: "sf311Lease = :token",
            ExpressionAttributeValues: { ":token": ctx.token },
          },
        },
        {
          Update: {
            TableName: tableName,
            Key: key,
            UpdateExpression: `SET ${assignments.join(", ")}`,
            ConditionExpression:
              "#status = :inProgress AND appActionStatus = :queued AND " +
              (current?.appActionResults
                ? "appActionResults = :prior"
                : "attribute_not_exists(appActionResults)"),
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
          },
        },
        {
          Update: {
            TableName: tableName,
            Key: jobKey,
            UpdateExpression: "SET #status = :status, results = :results",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: {
              ":status": filed ? "complete" : retry ? "retry" : "failed",
              ":results": executed,
            },
          },
        },
        ...(filed
          ? [
              {
                Put: {
                  TableName: tableName,
                  Item: {
                    ...taskUpdateKey(siteId, taskId, now, updateId),
                    ...taskUpdateTimelineGsi(siteId, now, updateId),
                    entityType: "task_update",
                    taskId,
                    updateId,
                    type: "311_ticket_filed",
                    label: "311 ticket filed",
                    occurredAt: now,
                    actorId: String(ctx.job.actorId ?? "site-team"),
                    documentationState:
                      current?.canBeInProgress === false
                        ? "open_for_documentation"
                        : "closed",
                  },
                  ConditionExpression: "attribute_not_exists(pk)",
                },
              },
              {
                Put: {
                  TableName: tableName,
                  Item: {
                    ...taskUpdatePointerKey(siteId, taskId, updateId),
                    entityType: "task_update_pointer",
                    taskId,
                    updateId,
                    updateSk: taskUpdateKey(siteId, taskId, now, updateId).sk,
                  },
                  ConditionExpression: "attribute_not_exists(pk)",
                },
              },
            ]
          : []),
      ],
    }),
  );
  if (!filed) {
    const failureContext = {
      terminal: !retry,
      attempt: ctx.attempt,
      jobId: jobKey.sk,
      taskId,
      siteId,
    };
    if (filing && ["failed", "partial"].includes(filing.status))
      reportSf311Results([filing], failureContext);
    else
      reportSf311Failure(
        "create",
        filing?.reason ?? "app_action_failed",
        failureContext,
      );
    // Logged on every failed attempt, retried or not, so the reason HUB gave
    // is visible next to the worker's generic retry error.
    logServerError(
      "task app-action create_311_ticket",
      new Error(String(filing?.reason ?? "app action failed")),
      {
        extra: {
          integration: "sf311",
          eventType: "311_app_action_failed",
          taskId,
          siteId,
          ruleId: String(current?.ruleId ?? ""),
          trigger: "user_confirmed",
          completionMethod: "311_filed",
          attempt: ctx.attempt,
          willRetry: retry,
          ...(filing?.diagnostics?.status
            ? { sf311Status: filing.diagnostics.status }
            : {}),
          ...(filing?.diagnostics?.code
            ? { sf311Code: filing.diagnostics.code }
            : {}),
        },
      },
    );
  }
  if (retry)
    throw Object.assign(
      new Error("SF311 filing failed; retry from checkpoint"),
      { sf311Reported: true },
    );
}
