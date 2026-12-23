import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { getConfig, getDynamoTableName } from "../config.js";
import { supervisorOnly } from "../lib/admin-auth.js";
import { queryAllItems } from "../lib/query-all-items.js";
import { pacificToday, pacificDayStartIso } from "../lib/pacific-dates.js";
import { blocksRecovery } from "../domain/sf311-recovery.js";
import { inactiveSf311Lease } from "../domain/sf311-lease.js";
import { readSilent311Control } from "../domain/silent-311.js";
import {
  canRecover,
  linkAuditKeys,
  recoveryEligibility,
} from "./sf311-recovery.js";
import { batchGet } from "../lib/status-batch-get.js";
import { recoveryCase } from "../domain/sf311-inbox.js";
import { health } from "../domain/system-status.js";
import { displayKeyFor } from "../lib/media-display.js";
import { presignGet } from "../s3.js";
import { jsonResponse } from "../http.js";

/** @param {Record<string, any>} key */
async function get(key) {
  return (
    await ddb.send(
      new GetCommand({
        TableName: getDynamoTableName(),
        Key: key,
        ConsistentRead: true,
      }),
    )
  ).Item;
}
/** @param {string} siteId @param {string} from @param {string} to */
async function events(siteId, from, to) {
  return (
    await queryAllItems({
      TableName: getDynamoTableName(),
      ConsistentRead: true,
      KeyConditionExpression: "pk = :pk AND sk BETWEEN :from AND :to",
      ExpressionAttributeValues: {
        ":pk": `STATUS#${siteId}`,
        ":from": from,
        ":to": `${to}~`,
      },
    })
  ).Items;
}
/** @param {Record<string, any>} site @param {string} start @param {string} now */
async function summarize(site, start, now) {
  const rows = await events(site.siteId, start, now);
  const seenIssues = new Set();
  const today = rows.filter((row) => {
    if (row.kind === "issues") {
      if (seenIssues.has(row.issueId)) return false;
      seenIssues.add(row.issueId);
    }
    return row.at >= start;
  });
  const submissions = today.filter((row) => row.kind === "submissions");
  const analyses = await batchGet(
    submissions.map((row) => ({
      pk: `SITE#${site.siteId}`,
      sk: `CHECK#${row.checkId}#ANALYSIS#${row.artifactId}`,
    })),
  );
  const byArtifact = new Map(
    analyses.map((row) => [`${row.checkId}:${row.artifactId}`, row]),
  );
  const hours = Math.floor((Date.parse(now) - Date.parse(start)) / 3600000) + 1;
  const submissionHours = Array(hours).fill(0),
    successHours = Array(hours).fill(0),
    completeHours = Array(hours).fill(0);
  let succeeded = 0,
    failed = 0;
  for (const row of submissions) {
    const hour = Math.floor((Date.parse(row.at) - Date.parse(start)) / 3600000);
    submissionHours[hour]++;
    const state = byArtifact.get(`${row.checkId}:${row.artifactId}`)?.status;
    if (state === "analyzed") {
      succeeded++;
      successHours[hour]++;
      completeHours[hour]++;
    }
    if (state === "failed") {
      failed++;
      completeHours[hour]++;
    }
  }
  const counts = Object.fromEntries(
    [
      "submissions",
      "checks",
      "issues",
      "actions",
      "deletions",
      "duplicates",
    ].map((kind) => [kind, today.filter((row) => row.kind === kind).length]),
  );
  const groups = Object.fromEntries(
    ["issues", "actions", "deletions"].map((kind) => {
      /** @type {Record<string, number>} */ const grouped = {};
      for (const row of today.filter((row) => row.kind === kind))
        grouped[row.category] = (grouped[row.category] || 0) + 1;
      return [kind, grouped];
    }),
  );
  return {
    siteId: site.siteId,
    name: site.name,
    providerName: site.providerName,
    counts,
    groups,
    active: submissions.length > 0,
    submissionHours,
    analysisHours: completeHours.map((total, i) =>
      total ? (successHours[i] / total) * 100 : null,
    ),
    succeeded,
    failed,
    pending: submissions.length - succeeded - failed,
    analysis: health(succeeded, succeeded + failed, 90, 75),
    checks: {
      finished: today.filter(
        (row) => row.kind === "checks" && row.status === "completed",
      ).length,
      unfinished: today.filter(
        (row) => row.kind === "checks" && row.status !== "completed",
      ).length,
    },
  };
}

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const getSystemStatus = (event) =>
  supervisorOnly(event, async () => {
    const now = new Date().toISOString(),
      start = pacificDayStartIso(pacificToday(new Date(now)));
    const readiness = await get({ pk: "SYSTEM#STATUS", sk: "#META" });
    if (!readiness?.ready)
      return jsonResponse(503, { error: "status_not_initialized" });
    const directory = (
      await queryAllItems({
        TableName: getDynamoTableName(),
        ConsistentRead: true,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": "STATUS_SITES" },
      })
    ).Items;
    // Older directory snapshots lack provider names until the next site update.
    const legacy = directory.filter((site) => site.providerName === undefined);
    const metadata = await batchGet(
      legacy.map((site) => ({ pk: `SITE#${site.siteId}`, sk: "#META" })),
    );
    const providers = new Map(
      metadata.map((row) => [row.pk, row.providerName]),
    );
    for (const site of legacy)
      site.providerName = providers.get(`SITE#${site.siteId}`) || "";

    const sites = [];
    // Bounded fan-out; all query pages are included before publishing any totals.
    for (let i = 0; i < directory.length; i += 5)
      sites.push(
        ...(await Promise.all(
          directory.slice(i, i + 5).map((site) => summarize(site, start, now)),
        )),
      );
    const succeeded = sites.reduce((n, s) => n + s.succeeded, 0),
      failed = sites.reduce((n, s) => n + s.failed, 0);
    return jsonResponse(200, {
      now,
      start,
      trackingSince: readiness.trackingSince,
      sites,
      network: health(
        sites.filter((s) => s.active).length,
        sites.length,
        75,
        25,
      ),
      analysis: health(succeeded, succeeded + failed, 90, 75),
      pending: sites.reduce((n, s) => n + s.pending, 0),
      duplicatesAvailable: process.env.DUPLICATE_DETECTION_ENABLED === "true",
    });
  });

/** @param {string} siteId @param {string} checkId @param {string} artifactId @param {boolean} [full] */
async function media(siteId, checkId, artifactId, full = false) {
  const artifact = await get({
    pk: `SITE#${siteId}`,
    sk: `CHECK#${checkId}#ART#${artifactId}`,
  });
  if (!artifact) return { unavailable: true };
  // A HEIC photo is shown as its JPEG display copy; browsers cannot show the original.
  const shown = displayKeyFor(artifact);
  const key = full ? shown : artifact.thumbS3Key || shown;
  return {
    text: artifact.text || "",
    ...(key
      ? {
          url: await presignGet({
            bucket: getConfig().uploadBucket,
            key,
            expiresIn: 300,
          }),
          urlExpiresAt: new Date(Date.now() + 300000).toISOString(),
        }
      : {}),
    checkId,
    artifactId,
  };
}

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const getStatusEntries = (event) =>
  supervisorOnly(event, async () => {
    const { siteId = "", kind = "" } = event.pathParameters || {};
    if (!["submissions", "duplicates"].includes(kind))
      return jsonResponse(400, { error: "invalid_kind" });
    if (!(await get({ pk: "STATUS_SITES", sk: siteId })))
      return jsonResponse(404, { error: "not_found" });
    const start = pacificDayStartIso(pacificToday()),
      now = new Date().toISOString();
    let cursor;
    try {
      const raw = event.queryStringParameters?.cursor;
      cursor = raw
        ? JSON.parse(Buffer.from(raw, "base64url").toString())
        : undefined;
      if (
        cursor &&
        (cursor.pk !== `STATUS#${siteId}` ||
          typeof cursor.sk !== "string" ||
          cursor.sk < start ||
          cursor.sk > `${now}~`)
      )
        throw new Error();
    } catch {
      return jsonResponse(400, { error: "invalid_cursor" });
    }
    const rows = [];
    /** @type {Record<string, any> | undefined} */
    let nextCursor = cursor;
    // Bound read work even when the kind filter rejects every evaluated item.
    for (let queries = 0; queries < 5 && rows.length < 30; queries++) {
      /** @type {import("@aws-sdk/lib-dynamodb").QueryCommandOutput} */
      const page = await ddb.send(
        new QueryCommand({
          TableName: getDynamoTableName(),
          ConsistentRead: true,
          KeyConditionExpression: "pk = :pk AND sk BETWEEN :from AND :to",
          FilterExpression: "kind = :kind",
          ExpressionAttributeValues: {
            ":pk": `STATUS#${siteId}`,
            ":from": start,
            ":to": `${now}~`,
            ":kind": kind,
          },
          Limit: 30 - rows.length,
          ScanIndexForward: false,
          ExclusiveStartKey: nextCursor,
        }),
      );
      rows.push(...(page.Items || []));
      nextCursor = page.LastEvaluatedKey;
      if (!nextCursor) break;
    }
    const entries = [];
    for (const row of rows) {
      if (kind === "submissions")
        entries.push({
          id: row.sk,
          at: row.at,
          ...(await media(siteId, row.checkId, row.artifactId)),
        });
      else
        entries.push({
          id: row.sk,
          at: row.at,
          taskId: row.taskId,
          eventKey: row.sk,
          originalTaskId: row.originalTaskId,
        });
    }
    return jsonResponse(200, {
      entries,
      cursor: nextCursor
        ? Buffer.from(JSON.stringify(nextCursor)).toString("base64url")
        : null,
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const getStatusMedia = (event) =>
  supervisorOnly(event, async () => {
    const {
      siteId = "",
      checkId = "",
      artifactId = "",
    } = event.pathParameters || {};
    return jsonResponse(
      200,
      await media(
        siteId,
        checkId,
        artifactId,
        event.queryStringParameters?.thumbnail !== "true",
      ),
    );
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const getStatusDuplicate = (event) =>
  supervisorOnly(event, async () => {
    const { siteId = "", taskId = "" } = event.pathParameters || {};
    const eventKey = event.queryStringParameters?.entry || "";
    const snapshot = eventKey
      ? await get({ pk: `STATUS#${siteId}`, sk: eventKey })
      : null;
    if (
      !snapshot ||
      snapshot.kind !== "duplicates" ||
      snapshot.taskId !== taskId
    )
      return jsonResponse(404, { error: "not_found" });
    const task = await get({ pk: `SITE#${siteId}`, sk: `TASK#${taskId}` });
    const original = await get({
      pk: `SITE#${siteId}`,
      sk: `TASK#${snapshot.originalTaskId}`,
    });
    const checkId = snapshot.checkId || task?.checkId;
    const artifactId = snapshot.artifactId || task?.sourceArtifactIds?.[0];
    const conditionId = snapshot.conditionId || task?.conditionId;
    const [matchedCheck, matchedArtifact] = snapshot.matchedObservationId
      ? snapshot.matchedObservationId.split(":")
      : [original?.checkId, original?.sourceArtifactIds?.[0]];
    const separated = !!(await get({
      pk: `SITE#${siteId}`,
      sk: `DUP_OVERRIDE#${JSON.stringify([checkId, artifactId, conditionId])}`,
    }));
    const pair = await Promise.all(
      [
        [checkId, artifactId],
        [matchedCheck, matchedArtifact],
      ].map(([check, artifact]) =>
        check && artifact
          ? media(siteId, check, artifact, true)
          : { unavailable: true },
      ),
    );
    return jsonResponse(200, { pair, separated });
  });

/** @param {Record<string, any>} site @param {Record<string,any> | undefined} control */
async function siteRecovery(site, control, taskId = "") {
  const pk = `SITE#${site.siteId}`;
  const { Items } = await queryAllItems({
    TableName: getDynamoTableName(),
    ConsistentRead: true,
    KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
    FilterExpression:
      "attribute_not_exists(#status) OR #status <> :complete OR attribute_exists(recoveryAction) OR attribute_exists(recoveryDisposition)" +
      (control ? " OR attribute_exists(#results)" : ""),
    ExpressionAttributeNames: {
      "#status": "status",
      "#results": "results",
      "#trigger": "trigger",
    },
    ExpressionAttributeValues: {
      ":pk": pk,
      ":prefix": taskId ? `SF311_JOB#${taskId}#` : "SF311_JOB#",
      ":complete": "complete",
    },
    ProjectionExpression:
      "sk, #status, createdAt, #results, failureReason, #trigger, recoveryAction, reconcilePhoto, recoveryStartedAt, recoveryFinishedAt, expectedService, expectedSource, expectedSr, expectedArtifact, suppressionReason, recoveryDisposition, recoveryDecidedAt, recoveryId",
  });
  /** @type {Map<string, Record<string, any>[]>} */
  const grouped = new Map();
  for (const job of Items) {
    const id = job.sk.split("#")[1];
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id)?.push(job);
  }
  // Keep ordinary completed and in-flight siblings for eligibility only.
  const cases = [...grouped]
    .map(([id, rows]) => ({
      id,
      rows,
      jobs: rows.filter(
        (j) =>
          ["retry", "failed"].includes(j.status) ||
          j.recoveryAction ||
          j.recoveryDisposition,
      ),
    }))
    .filter((c) => c.jobs.length);
  const records = await batchGet(
    cases.flatMap(({ id, rows }) => [
      { pk, sk: `TASK#${id}` },
      ...(control ? linkAuditKeys(rows) : []),
      ...(control ? [{ pk, sk: `SF311_LOCK#${id}` }] : []),
    ]),
  );
  const byKey = new Map(records.map((row) => [row.sk, row]));
  const now = new Date().toISOString();
  return cases.map(({ id, rows, jobs }) => {
    const task = byKey.get(`TASK#${id}`);
    const item = recoveryCase(site, id, jobs, task);
    if (!control) return item;
    const lock = byKey.get(`SF311_LOCK#${id}`) || {};
    const unavailableReason =
      !inactiveSf311Lease(lock, now) || rows.some(blocksRecovery)
        ? "busy"
        : task && task.taskId !== id
          ? "records"
          : recoveryEligibility(task, rows, lock, control, site.siteId, byKey)
              .unavailableReason;
    return { ...item, unavailableReason };
  });
}

// Page the directory, keeping a task and all its failed jobs together. Never
// receive queue messages or infer queue membership from saved retry state.
/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const get311Recovery = (event) =>
  supervisorOnly(event, async () => {
    const cursor = event.queryStringParameters?.cursor;
    if (cursor && !/^[a-zA-Z0-9_-]{1,256}$/.test(cursor))
      return jsonResponse(400, { error: "invalid_cursor" });
    if (!(await get({ pk: "SYSTEM#STATUS", sk: "#META" }))?.ready)
      return jsonResponse(503, { error: "status_not_initialized" });
    const { siteId, taskId } = event.queryStringParameters || {};
    const permitted = canRecover(event);
    // A successful delivery only resolves its own job. Re-read siblings
    // through the same projection as the inbox before moving the case.
    if (siteId !== undefined || taskId !== undefined) {
      if (
        cursor ||
        !siteId ||
        !taskId ||
        ![siteId, taskId].every((id) => /^[a-zA-Z0-9_-]{1,256}$/.test(id))
      )
        return jsonResponse(400, { error: "invalid_case" });
      const site = await get({ pk: "STATUS_SITES", sk: siteId });
      if (site?.siteId !== siteId)
        return jsonResponse(404, { error: "missing_site" });
      const control = permitted ? await readSilent311Control() : undefined;
      return jsonResponse(200, {
        canRecover: permitted,
        cases: await siteRecovery(site, control, taskId),
        sitesRead: 1,
        cursor: null,
      });
    }
    const page = await ddb.send(
      new QueryCommand({
        TableName: getDynamoTableName(),
        ConsistentRead: true,
        Limit: 5,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": "STATUS_SITES" },
        ...(cursor
          ? { ExclusiveStartKey: { pk: "STATUS_SITES", sk: cursor } }
          : {}),
      }),
    );
    const sites = page.Items || [];
    const control = permitted ? await readSilent311Control() : undefined;
    return jsonResponse(200, {
      canRecover: permitted,
      cases: (
        await Promise.all(sites.map((site) => siteRecovery(site, control)))
      ).flat(),
      cursor: page.LastEvaluatedKey?.sk || null,
      sitesRead: sites.length,
    });
  });
