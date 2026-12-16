import { logServerError } from "../lib/log-server-error.js";
import {
  filedTicket,
  isSimulated311Ticket,
  simulated311Detail,
} from "../domain/deliberate-311.js";
import { withResolutionProofForTasks } from "../task-updates/resolution-proof.js";
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { getConfig } from "../config.js";
import {
  policyJsonResponse as jsonResponse,
  parseLimit,
  readJsonBody,
} from "../http.js";
import { deriveSiteId } from "../lib/principal.js";
import { GSI2_NAME, artifactKey, taskKey, taskWorklistPk } from "./keys.js";
import { mediaPathsFor } from "../lib/media-cookie.js";
import { ticketDetail } from "../integrations/sf311-cache.js";
import {
  batchGetAll,
  withConditionDismissals,
} from "../analysis/guidance/guidance-store.js";
import { activeCatalog } from "../analysis/guidance/catalog-registry.js";

// A task's GSI2 sort key is date-first (`${createdAt}#${kind}#${severity}#${taskId}`)
// so the index serves date-range task lists efficiently (see the data model doc,
// GSI2 + AP10). That gives up the index's severity ordering, so AP10's "most
// severe first" is restored by sorting in memory here.
//
// A caller `limit` is applied AFTER the sort (a slice), never as a DynamoDB Limit:
// a Limit truncates by the index order (newest-first), so the globally most-severe
// task could fall outside the page and vanish. Sorting the whole partition first,
// then slicing, returns the genuinely most-severe N. The per-site/status partition
// is small, so reading it whole is cheap — bounded only by DynamoDB's 1 MB page (see
// the LastEvaluatedKey guard below).

const DEFAULT_STATUS = "open";

/**
 * Order a worklist page most-severe first, newest first within a severity.
 * @param {Record<string, any>[]} tasks
 * @returns {Record<string, any>[]}
 */
const byWorklistPriority = (tasks) =>
  [...tasks].sort(
    (a, b) =>
      (b.severity ?? 0) - (a.severity ?? 0) ||
      String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")),
  );

/**
 * GET /v1/tasks?status=open&limit= — the site's action items at one status,
 * most-severe first (AP10). `siteId` is derived server-side; the client can
 * only ever read its own site's worklist. The work is in `loadTaskWorklist`,
 * which GET /v1/home shares.
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2WithJWTAuthorizer}
 */
export const listTasks = async (event) => {
  const { dynamoTable } = getConfig();
  const siteId = deriveSiteId(event);
  const status = event.queryStringParameters?.status || DEFAULT_STATUS;
  const limit = parseLimit(event.queryStringParameters?.limit);
  const tasks = await loadTaskWorklist(dynamoTable, siteId, status, limit);
  return jsonResponse(200, { tasks });
};

/**
 * One status's finished worklist: GSI2 rows (the per-status worklist index
 * carried only by TASK items, so no filtering), re-read from the current
 * items, dismissals applied, ranked most-severe first, sliced to `limit`,
 * then evidence and resolution proof attached.
 * @param {string} dynamoTable
 * @param {string} siteId
 * @param {string} status
 * @param {number} [limit] post-sort slice; never a DynamoDB Limit (see above)
 * @returns {Promise<Record<string, any>[]>}
 */
export async function loadTaskWorklist(dynamoTable, siteId, status, limit) {
  const result = await ddb.send(
    new QueryCommand({
      TableName: dynamoTable,
      IndexName: GSI2_NAME,
      KeyConditionExpression: "gsi2pk = :pk",
      ExpressionAttributeValues: { ":pk": taskWorklistPk(siteId, status) },
      ScanIndexForward: false, // newest first; severity ordering applied below
      // No DynamoDB Limit — see the header comment. `limit` is a post-sort slice.
    }),
  );

  // The partition exceeded one 1 MB page, so we did NOT read every open task: the
  // severity ranking below is over a partial set and could omit the most-severe
  // task. Visible-not-silent — if this fires, the remediation is a second task
  // index sorted severity-first (rather than overloading GSI2's sort key) or
  // real pagination; do not paper over it by paging here.
  if (result.LastEvaluatedKey) {
    console.warn(
      `loadTaskWorklist: ${taskWorklistPk(siteId, status)} exceeded one page; ` +
        "severity ranking is incomplete.",
    );
  }

  // GSI membership may lag completion or dismissal on another device.
  const current = await batchGetAll({
    tableName: dynamoTable,
    keys: [
      ...new Set((result.Items ?? []).map((row) => String(row.taskId))),
    ].map((id) => taskKey(siteId, id)),
  });
  const visible = await withConditionDismissals(dynamoTable, siteId, {
    assessment: null,
    conditions: [],
    tasks: current,
  });
  const ranked = byWorklistPriority(
    visible.tasks.filter((row) => row.status === status),
  );
  const selected = limit ? ranked.slice(0, limit) : ranked;
  return withResolutionProofForTasks(
    dynamoTable,
    siteId,
    await withEvidenceKinds(dynamoTable, siteId, selected),
  );
}

/** @param {string} tableName @param {string} siteId @param {Record<string, any>[]} tasks */
async function withEvidenceKinds(tableName, siteId, tasks) {
  const sources = tasks.map((task) => {
    const legacy =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
        String(task.assessmentId || ""),
      )?.[1];
    return [
      ...new Set([...(task.sourceArtifactIds || []), legacy].filter(Boolean)),
    ];
  });
  const keys = new Map();
  tasks.forEach((task, i) => {
    if (!task.checkId) return;
    for (const id of sources[i]) {
      const key = artifactKey(siteId, task.checkId, id);
      keys.set(key.sk, key);
    }
  });
  if (!keys.size) return tasks;
  const artifacts = await batchGetAll({ tableName, keys: [...keys.values()] });
  const byKey = new Map(artifacts.map((a) => [a.sk, a]));
  return tasks.map((task, i) => {
    const candidates = sources[i]
      .map((id) => byKey.get(artifactKey(siteId, task.checkId, id).sk))
      .filter(Boolean);
    const artifact =
      candidates.find((a) =>
        String(a?.contentType || "").startsWith("image/"),
      ) || candidates[0];
    if (!artifact) return task;
    const kind = String(artifact.contentType || "").startsWith("image/")
      ? "photo"
      : artifact.contentType === "text/plain"
        ? "text"
        : undefined;
    if (!kind) return task;
    return {
      ...task,
      evidence: {
        artifactId: artifact.artifactId,
        kind,
        text: artifact.text || "",
        placeName: artifact.placeName || "",
        georeferencedAddress: artifact.georeferencedAddress || "",
        // Plain viewer paths when media rides signed cookies (lib/media-cookie.js);
        // absent otherwise, and the card falls back to the presign route.
        ...mediaPathsFor(artifact, { siteId, checkId: task.checkId }),
      },
    };
  });
}

/** @param {Record<string, any>} task @param {string} srNum */
function taskHasTicket(task, srNum) {
  return Boolean(filedTicket(task, srNum));
}

/** @param {Record<string, any>} task */
function taskWithResponseWindow(task) {
  if (
    task.maxAcceptableResponseHours !== undefined ||
    (typeof task.policyVersion === "string" &&
      task.policyVersion.startsWith("policy-"))
  )
    return task;
  const currentRule = activeCatalog().rules.find(
    (rule) => rule.ruleId === task.ruleId,
  );
  return currentRule
    ? {
        ...task,
        maxAcceptableResponseHours: currentRule.maxAcceptableResponseHours,
      }
    : task;
}

/** Authenticated, site-scoped and PII-free detail for one app-created 311 request. */
/** @type {import("aws-lambda").APIGatewayProxyHandlerV2WithJWTAuthorizer} */
export const get311RequestDetail = async (event) => {
  const config = getConfig();
  const siteId = deriveSiteId(event);
  const taskId = String(event.pathParameters?.taskId ?? "").trim();
  const srNum = String(event.pathParameters?.srNum ?? "").trim();
  if (!taskId || !srNum)
    return jsonResponse(400, { error: "taskId and srNum are required" });
  const result = await ddb.send(
    new GetCommand({
      TableName: config.dynamoTable,
      Key: taskKey(siteId, taskId),
    }),
  );
  const task = result.Item;
  if (!task || !taskHasTicket(task, srNum))
    return jsonResponse(404, { error: "311 request not found" });
  const ticket = filedTicket(task, srNum);
  if (isSimulated311Ticket(ticket))
    return jsonResponse(200, {
      request: simulated311Detail(taskWithResponseWindow(task), ticket),
    });
  const request = await ticketDetail(
    config,
    siteId,
    taskWithResponseWindow(task),
    srNum,
  );
  return request
    ? jsonResponse(200, { request })
    : jsonResponse(404, { error: "311 request has no status data yet" });
};

/** Fetch normalized status summaries for multiple site-owned requests with bounded HUB concurrency. */
/** @type {import("aws-lambda").APIGatewayProxyHandlerV2WithJWTAuthorizer} */
export const get311RequestDetails = async (event) => {
  let body;
  try {
    body = readJsonBody(event);
  } catch {
    return jsonResponse(400, { error: "invalid JSON body" });
  }
  const input =
    body && typeof body === "object"
      ? /** @type {Record<string, unknown>} */ (body)
      : {};
  const requests = Array.isArray(input.requests) ? input.requests : [];
  if (!requests.length || requests.length > 50) {
    return jsonResponse(400, { error: "requests must contain 1 to 50 items" });
  }
  const normalized = requests.map((item) => {
    const request =
      item && typeof item === "object"
        ? /** @type {Record<string, unknown>} */ (item)
        : {};
    return {
      taskId: String(request.taskId ?? "").trim(),
      srNum: String(request.srNum ?? "").trim(),
    };
  });
  if (normalized.some(({ taskId, srNum }) => !taskId || !srNum)) {
    return jsonResponse(400, { error: "every request needs taskId and srNum" });
  }

  const config = getConfig();
  const siteId = deriveSiteId(event);
  const tasks = await Promise.all(
    normalized.map(({ taskId }) =>
      ddb
        .send(
          new GetCommand({
            TableName: config.dynamoTable,
            Key: taskKey(siteId, taskId),
          }),
        )
        .then((result) => result.Item),
    ),
  );
  if (
    tasks.some(
      (task, index) => !task || !taskHasTicket(task, normalized[index].srNum),
    )
  ) {
    return jsonResponse(404, { error: "311 request not found" });
  }

  // Leave room for the last 10-second HUB request within the API timeout.
  const deadline = Date.now() + 15_000;
  const results = new Array(normalized.length);
  /** @type {typeof normalized} */
  const deferred = [];
  /** @type {typeof normalized} */
  const unavailable = [];
  /** @type {Array<() => void>} */
  const waiting = [];
  let slots = 8;
  function release() {
    const next = waiting.shift();
    if (next) next();
    else slots++;
  }
  await Promise.all(
    normalized.map(async (pair, index) => {
      async function acquire() {
        if (slots) slots--;
        else
          await new Promise((resolve) =>
            waiting.push(() => resolve(undefined)),
          );
        if (Date.now() >= deadline) {
          deferred.push(pair);
          release();
          return undefined;
        }
        return release;
      }
      const { taskId, srNum } = pair;
      const task = taskWithResponseWindow(tasks[index] || {});
      const ticket = filedTicket(task, srNum);
      try {
        const request = isSimulated311Ticket(ticket)
          ? simulated311Detail(task, ticket)
          : await ticketDetail(config, siteId, task, srNum, acquire);
        if (request) results[index] = { taskId, request };
      } catch (error) {
        unavailable.push(pair);
        // Keep the failure location without logging upstream messages or payloads.
        const safe = new Error("City ticket status unavailable");
        const name =
          error instanceof Error && /^[\w.-]{1,80}$/.test(error.name)
            ? error.name
            : "Error";
        if (error instanceof Error)
          safe.stack = `${name}: ${safe.message}\n${(error.stack || "")
            .split("\n")
            .filter((line) => /^\s+at /.test(line))
            .join("\n")}`;
        logServerError("311 ticket lookup", safe, { extra: { name } });
      }
    }),
  );
  const completed = results.filter(Boolean);
  if (
    !completed.length &&
    unavailable.length &&
    unavailable.length + deferred.length === normalized.length
  )
    return jsonResponse(503, { error: "City ticket status unavailable" });
  return jsonResponse(200, {
    requests: completed,
    ...(deferred.length ? { deferred } : {}),
    ...(unavailable.length ? { unavailable } : {}),
  });
};
