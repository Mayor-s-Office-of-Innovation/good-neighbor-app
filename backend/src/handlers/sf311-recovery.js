import { batchGet } from "../lib/status-batch-get.js";
import { recoveryOutcome } from "../domain/sf311-inbox.js";
import { randomUUID } from "node:crypto";
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  createSf311Client,
  GOOD_NEIGHBOR_AGENCY,
} from "../integrations/sf311-client.js";
import { getConfig, getDynamoTableName } from "../config.js";
import { ddb } from "../db.js";
import { jsonResponse } from "../http.js";
import { adminPrincipal, supervisorOnly } from "../lib/admin-auth.js";
import { queryAllItems } from "../lib/query-all-items.js";
import { inactiveSf311Lease } from "../domain/sf311-lease.js";
import {
  is311SubmissionEnabled,
  summarizeAppActionResults,
} from "../analysis/guidance/app-actions.js";
import { readSilent311Control } from "../domain/silent-311.js";
import {
  blocksRecovery,
  recoveryOptions,
  recoveryVersion,
  revisedResults,
  queuedDecisions,
} from "../domain/sf311-recovery.js";

/** @typedef {Record<string, any>} Row */
/** @param {import("aws-lambda").APIGatewayProxyEventV2} event */
export function canRecover(event) {
  const p = adminPrincipal(event);
  return Boolean(
    p.subject &&
      p.groups.includes("compliance-supervisor") &&
      p.groups.includes("sf311-recovery"),
  );
}

/** An open-task link completes the original jobs without a closure follow-up.
 * They share one immutable audit record, keyed by decision time and ID.
 * @param {Row[]} rows */
export function linkAuditKeys(rows) {
  if (
    !rows.some((j) => ["retry", "failed"].includes(j.status)) ||
    rows.some((j) => j.failureReason === "linked_review_closure")
  )
    return [];
  const keys = new Set(
    rows
      .filter(
        (j) =>
          j.status === "complete" &&
          j.recoveryDisposition === "link" &&
          j.recoveryDecidedAt &&
          j.recoveryId,
      )
      .map((j) => j.recoveryDecidedAt + "#" + j.recoveryId),
  );
  return [...keys].map((sk) => ({ pk: "SF311_RECOVERY", sk }));
}

/** @param {Row | undefined} task @param {Row[]} rows @param {Row} lock @param {Row} control @param {string} siteId @param {Map<string,Row>} [audits] */
export function recoveryEligibility(
  task,
  rows,
  lock,
  control,
  siteId,
  audits = new Map(),
) {
  const jobs = rows.filter((j) => ["retry", "failed"].includes(j.status));
  const history = rows.filter((j) => j.status === "complete");
  const testSite = (process.env.SF311_TEST_SITE_IDS || "")
    .split(",")
    .includes(siteId);
  const links = linkAuditKeys(rows)
    .map((key) => audits.get(key.sk))
    .filter(
      (/** @type {Row|undefined} */ audit) =>
        audit?.siteId === siteId &&
        audit?.taskId === task?.taskId &&
        audit?.action === "link" &&
        audit.confirmed === true &&
        history.some(
          (j) =>
            j.recoveryDisposition === "link" &&
            j.recoveryDecidedAt + "#" + j.recoveryId === audit.sk &&
            Array.isArray(audit.jobIds) &&
            audit.jobIds.includes(j.sk),
        ),
    );
  const { ticket, actions } = recoveryOptions(
    task,
    jobs,
    lock,
    testSite,
    history,
    links,
  );
  const enabled =
    is311SubmissionEnabled() &&
    control.enabled &&
    (!control.epochStartedAt ||
      Date.parse(task?.createdAt) > Date.parse(control.epochStartedAt));
  const allowed = actions.filter(
    (a) => enabled || !queuedDecisions.includes(a),
  );

  let unavailableReason;
  if (!allowed.some((action) => action !== "defer")) {
    if (actions.length > allowed.length) unavailableReason = "disabled";
    else if (!task) unavailableReason = "missing";
    else if (
      task.status === "superseded" &&
      task.supersessionReason !== "issue_deleted"
    )
      unavailableReason = "superseded";
    else if (jobs.some((j) => j.failureReason === "recovery_unconfirmed"))
      unavailableReason = "unconfirmed";
    else if (
      jobs.some(
        (j) => j.trigger || j.sk.includes("#note-") || j.sk.includes("#filed-"),
      ) ||
      task.inProgressActionKind === "311_filed"
    )
      unavailableReason = "manual";
    else if (ticket?.srNum) unavailableReason = "photo";
    else unavailableReason = "records";
  }
  return { jobs, ticket, allowed, unavailableReason };
}

/** @param {Row} row @param {string[]} fields */
function unchanged(row, fields) {
  /** @type {Record<string,string>} */ const names = {};
  /** @type {Row} */ const values = {};
  const conditions = fields.map((field, i) => {
    names["#f" + i] = field;
    if (row[field] === undefined) return `attribute_not_exists(#f${i})`;
    values[":v" + i] = row[field];
    return `#f${i} = :v${i}`;
  });
  return {
    ConditionExpression: conditions.join(" AND "),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  };
}
const conflict = () => jsonResponse(409, { error: "recovery_changed" });
const invalid = () => jsonResponse(400, { error: "invalid_recovery" });

/** @param {{siteId:string, jobId:string}[]} targets */
async function readOutcomes(targets) {
  const keys = targets.map(({ siteId, jobId }) => ({
    pk: "SITE#" + siteId,
    sk: jobId,
  }));
  const jobs = await batchGet(keys);
  return keys.map((key) => {
    const job = jobs.find((j) => j.pk === key.pk && j.sk === key.sk);
    return (
      (job && recoveryOutcome(job)) || { jobId: key.sk, status: "unknown" }
    );
  });
}

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const recover311 = (event) =>
  supervisorOnly(event, async (body) => {
    // Same access as the inbox. Only sanitized outcomes are returned.
    if (body?.mode === "status") {
      const targets = body.targets;
      if (
        !Array.isArray(targets) ||
        !targets.length ||
        targets.length > 25 ||
        !targets.every(
          (target) =>
            typeof target?.siteId === "string" &&
            /^[a-zA-Z0-9_-]{1,256}$/.test(target.siteId) &&
            typeof target.jobId === "string" &&
            /^SF311_JOB#[a-zA-Z0-9_-]{1,256}#recovery-[a-f0-9-]{36}$/.test(
              target.jobId,
            ),
        ) ||
        new Set(targets.map((t) => t.siteId + "#" + t.jobId)).size !==
          targets.length
      )
        return invalid();
      return jsonResponse(200, { outcomes: await readOutcomes(targets) });
    }
    if (!canRecover(event))
      return jsonResponse(403, { error: "recovery_permission_required" });
    const TableName = getDynamoTableName();
    const actor = adminPrincipal(event).subject;
    if (!body || typeof body !== "object") return invalid();
    const { mode, siteId, taskId } = body;
    if (mode === "history") {
      const scoped = siteId !== undefined || taskId !== undefined;
      if (
        scoped &&
        ![siteId, taskId].every(
          (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,256}$/.test(id),
        )
      )
        return invalid();
      const cursor = body.cursor;
      if (
        cursor !== undefined &&
        (typeof cursor !== "string" ||
          !/^[0-9T:.Z#-]+[a-f0-9-]{36}$/.test(cursor))
      )
        return invalid();
      const page = await ddb.send(
        new QueryCommand({
          TableName,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: {
            ":pk": "SF311_RECOVERY",
            ...(scoped ? { ":site": siteId, ":task": taskId } : {}),
          },
          ...(scoped
            ? { FilterExpression: "siteId = :site AND taskId = :task" }
            : {}),
          ConsistentRead: true,
          ScanIndexForward: false,
          Limit: scoped ? 100 : 25,
          ...(cursor
            ? { ExclusiveStartKey: { pk: "SF311_RECOVERY", sk: cursor } }
            : {}),
        }),
      );
      const entries = page.Items || [];
      const queued = entries.filter((entry) => entry.queued);
      const outcomes = await readOutcomes(
        queued.map((entry) => ({
          siteId: entry.siteId,
          jobId:
            entry.recoveryJobId ||
            `SF311_JOB#${entry.taskId}#recovery-${entry.sk.split("#")[1]}`,
        })),
      );
      queued.forEach((entry, i) => {
        entry.outcome = outcomes[i];
      });
      return jsonResponse(200, {
        entries,
        cursor: page.LastEvaluatedKey?.sk,
      });
    }
    if (
      !["options", "preview", "apply"].includes(String(mode)) ||
      typeof siteId !== "string" ||
      typeof taskId !== "string" ||
      ![siteId, taskId].every((id) => /^[a-zA-Z0-9_-]{1,256}$/.test(id))
    )
      return invalid();
    const pk = "SITE#" + siteId;
    const taskKey = { pk, sk: "TASK#" + taskId },
      lockKey = { pk, sk: "SF311_LOCK#" + taskId };
    /** @param {{pk:string,sk:string}} Key */
    const read = async (Key) =>
      (await ddb.send(new GetCommand({ TableName, Key, ConsistentRead: true })))
        .Item;
    const [task, storedLock, rows] = await Promise.all([
      read(taskKey),
      read(lockKey),
      queryAllItems({
        TableName,
        ConsistentRead: true,
        KeyConditionExpression: "pk = :pk AND begins_with(sk,:prefix)",
        ExpressionAttributeValues: {
          ":pk": pk,
          ":prefix": `SF311_JOB#${taskId}#`,
        },
      }),
    ]);
    const lock = storedLock || {};
    const now = new Date().toISOString();
    const lease = inactiveSf311Lease(lock, now);
    if (!lease || rows.Items.some(blocksRecovery)) return conflict();
    if (task && task.taskId !== taskId) return conflict();
    const control = await readSilent311Control();
    const audits = await batchGet(linkAuditKeys(rows.Items));
    const { jobs, ticket, allowed, unavailableReason } = recoveryEligibility(
      task,
      rows.Items,
      lock,
      control,
      siteId,
      new Map(audits.map((row) => [row.sk, row])),
    );
    if (!jobs.length) return conflict();
    const version = recoveryVersion([
      actor,
      siteId,
      taskId,
      task,
      lock,
      rows.Items,
      allowed,
      control,
    ]);
    const summary = {
      actions: allowed,
      unavailableReason,
      version,
      siteId,
      taskId,
      jobIds: jobs.map((j) => j.sk),
      state: task?.status || "missing",
      sourceRequestId: ticket?.sourceRequestId,
      serviceCode: ticket?.serviceCode,
      srNum: ticket?.srNum,
      reconcilePhoto: ticket?.attachments?.some(
        (/** @type {Row} */ a) => a.status === "pending",
      ),
      artifactId: ticket?.attachments?.find(
        (/** @type {Row} */ a) => a.status !== "submitted",
      )?.artifactId,
    };
    if (mode === "options") return jsonResponse(200, summary);
    const { action } = body;
    if (
      version !== body.version ||
      typeof action !== "string" ||
      !allowed.includes(action)
    )
      return conflict();
    const srNum = action === "link" ? body.srNum : "";
    if (
      typeof srNum !== "string" ||
      (action === "link" && !/^[1-9][0-9]{5,19}$/.test(srNum))
    )
      return invalid();
    const queued = queuedDecisions.includes(action);
    const confirmation = recoveryVersion([version, action, srNum]);
    if (mode === "preview")
      return jsonResponse(200, {
        ...summary,
        action,
        srNum: srNum || ticket?.srNum,
        queued,
        confirmation,
      });
    if (mode !== "apply" || body.confirmation !== confirmation)
      return conflict();
    if (action === "link") {
      // Ordinary and legacy filings predate the manual link registry.
      // Require positive identity evidence from HUB, never the display cache.
      let record;
      try {
        record = await createSf311Client({
          config: getConfig(),
        }).getServiceRequest(srNum);
      } catch {
        return jsonResponse(503, { error: "sr_lookup_unavailable" });
      }
      if (
        !record ||
        !ticket ||
        record.SRNum !== srNum ||
        record.SourceRequestID !== ticket.sourceRequestId ||
        record.NatureofRequest !== ticket.serviceCode ||
        String(record.SourceAgency) !== GOOD_NEIGHBOR_AGENCY ||
        String(record.ResponsibleAgency) !== GOOD_NEIGHBOR_AGENCY
      )
        return jsonResponse(422, { error: "sr_identity_unconfirmed" });
    }
    const id = randomUUID();
    const recoveryJobId = `SF311_JOB#${taskId}#recovery-${id}`;
    const reconcilePhoto =
      action === "photo" && summary.reconcilePhoto === true;
    const audit = {
      pk: "SF311_RECOVERY",
      sk: now + "#" + id,
      at: now,
      actor,
      siteId,
      taskId,
      action,
      confirmed: true,
      jobIds: summary.jobIds,
      reconcilePhoto,
      recoveryJobId: queued ? recoveryJobId : undefined,
      artifactId: action === "photo" ? summary.artifactId : undefined,
      sourceRequestId: ticket?.sourceRequestId,
      srNum: srNum || ticket?.srNum,
      serviceCode: ticket?.serviceCode,
      queued,
    };
    /** @type {NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>} */
    const writes = [
      {
        Put: {
          TableName,
          Item: audit,
          ConditionExpression: "attribute_not_exists(pk)",
        },
      },
    ];
    const defer = action === "defer";
    const results = defer
      ? undefined
      : revisedResults(/** @type {Row} */ (task), action, srNum, now);
    const prior = unchanged(lock, ["results", "recoveryId"]);
    writes.push({
      Update: {
        TableName,
        Key: lockKey,
        ...prior,
        ConditionExpression:
          prior.ConditionExpression + " AND " + lease.ConditionExpression,
        UpdateExpression:
          "SET recoveryId = :id" + (defer ? "" : ", results = :results"),
        ExpressionAttributeValues: {
          ...prior.ExpressionAttributeValues,
          ...lease.ExpressionAttributeValues,
          ":id": id,
          ...(defer ? {} : { ":results": results }),
        },
      },
    });
    if (!defer && task) {
      const check = unchanged(task, [
        "status",
        "taskId",
        "checkId",
        "createdAt",
        "sf311Retired",
        "recoveryId",
        "updatedAt",
        "appActionResults",
        "appActionStatus",
        "appActions",
        "silent311Snapshot",
        "completionMethod",
        "supersessionReason",
        "inProgressActionKind",
        "sourceArtifactIds",
        "actionOverride",
      ]);
      writes.push({
        Update: {
          TableName,
          Key: taskKey,
          ...check,
          UpdateExpression:
            "SET appActionResults = :results, appActionStatus = :state, recoveryId = :id" +
            (action.startsWith("retire") ? ", sf311Retired = :retired" : ""),
          ExpressionAttributeValues: {
            ...check.ExpressionAttributeValues,
            ":results": results,
            ":state": summarizeAppActionResults(results),
            ":id": id,
            ...(action.startsWith("retire") ? { ":retired": true } : {}),
          },
        },
      });
      for (const job of jobs) {
        const guard = unchanged(job, ["status", "results", "failureReason"]);
        writes.push({
          Update: {
            TableName,
            Key: { pk, sk: job.sk },
            ...guard,
            UpdateExpression:
              "SET #f0 = :done, recoveryId = :id, recoveryDisposition = :action, recoveryDecidedAt = :now",
            ExpressionAttributeValues: {
              ...guard.ExpressionAttributeValues,
              ":done": "complete",
              ":id": id,
              ":action": action,
              ":now": now,
            },
          },
        });
      }
      if (action === "link") {
        writes.push({
          Put: {
            TableName,
            Item: {
              pk: "SF311_LINK#" + srNum,
              sk: "#META",
              siteId,
              taskId,
              recoveryId: id,
            },
            ConditionExpression: "attribute_not_exists(pk)",
          },
        });
      }
      const followup =
        action === "link" && ["completed", "superseded"].includes(task.status);
      if (queued || followup) {
        writes.push({
          Put: {
            TableName,
            ConditionExpression: "attribute_not_exists(pk)",
            Item: {
              pk,
              sk: recoveryJobId,
              entityType: "SF311_OUTBOX",
              status: queued ? "pending" : "failed",
              taskId,
              siteId,
              createdAt: now,
              recoveryId: id,
              recoveryAction: action,
              reconcilePhoto,
              expectedState: task.status,
              expectedResults: recoveryVersion(results),
              expectedTask: recoveryVersion({
                ...task,
                appActionResults: results,
                appActionStatus: summarizeAppActionResults(results),
                recoveryId: id,
              }),
              expectedService: ticket?.serviceCode,
              expectedSr: ticket?.srNum,
              expectedSource: ticket?.sourceRequestId,
              expectedArtifact: summary.artifactId,
              results,
              ...(followup ? { failureReason: "linked_review_closure" } : {}),
            },
          },
        });
      }
    }
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: writes }));
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      )
        return conflict();
      throw error;
    }
    return jsonResponse(200, {
      id,
      queued,
      action,
      reconcilePhoto,
      recoveryJobId: queued ? recoveryJobId : undefined,
      queuedAt: queued ? now : undefined,
    });
  });
