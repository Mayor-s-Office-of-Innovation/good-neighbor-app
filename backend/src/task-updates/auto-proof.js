import { clearPerimeter } from "./auto-proof-dispatch.js";
import { randomUUID } from "node:crypto";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import {
  analysisKey,
  artifactKey,
  checkHeaderKey,
  GSI1_NAME,
  GSI2_NAME,
  taskUpdateTimelinePk,
  taskWorklistPk,
} from "../handlers/keys.js";
import { buildTaskUpdateTransition } from "../domain/task-updates.js";
import { readTask, writeTaskTransition } from "./task-update-store.js";
import {
  canAddResolutionProof,
  withResolutionProof,
} from "./resolution-proof.js";

/** @typedef {Record<string, any>} Row */
const DAY = 86400000;

/** @param {Row} task @param {Row} photo */
export function eligibleForProof(task, photo) {
  const completed = Date.parse(task.completedAt || task.resolvedAt);
  const elapsed = Date.parse(photo.capturedAt) - completed;
  return (
    canAddResolutionProof(task) &&
    !task.proofAddedAt &&
    !task.autoProofDeclined &&
    task.kind === "action" &&
    task.category === "Litter" &&
    task.checkId !== photo.checkId &&
    Array.isArray(task.sourceArtifactIds) &&
    task.sourceArtifactIds.length === 1 &&
    photo.capturedAtSource === "client" &&
    elapsed > 0 &&
    elapsed <= DAY
  );
}

/** @param {string} table @param {string} siteId @param {number[]} captures */
async function recentTasks(table, siteId, captures) {
  const start = new Date(Math.min(...captures) - DAY).toISOString();
  const ids = new Set();
  // Older custom actions kept the creation date on GSI2. Their task_completed
  // event is indexed by completion time even when the task predates the window.
  const queries = [
    {
      IndexName: GSI2_NAME,
      KeyConditionExpression: "gsi2pk = :work AND gsi2sk >= :start",
      ExpressionAttributeValues: {
        ":work": taskWorklistPk(siteId, "completed"),
        ":start": start,
      },
    },
    {
      IndexName: GSI1_NAME,
      KeyConditionExpression:
        "gsi1pk = :updates AND gsi1sk BETWEEN :start AND :end",
      FilterExpression: "#type = :completed",
      ExpressionAttributeNames: { "#type": "type" },
      ExpressionAttributeValues: {
        ":updates": taskUpdateTimelinePk(siteId),
        ":start": start,
        ":end": new Date(Math.max(...captures)).toISOString(),
        ":completed": "task_completed",
      },
    },
  ];
  for (const query of queries) {
    let cursor;
    do {
      /** @type {import("@aws-sdk/lib-dynamodb").QueryCommandOutput} */
      const page = await ddb.send(
        new QueryCommand({
          TableName: table,
          ...query,
          ProjectionExpression: "taskId",
          ExclusiveStartKey: cursor,
          ScanIndexForward: false,
        }),
      );
      for (const row of page.Items ?? [])
        if (row.taskId) ids.add(String(row.taskId));
      cursor = page.LastEvaluatedKey;
    } while (cursor);
  }
  return ids;
}

/**
 * Only a finished, successful photo analysis can supply proof. Read current
 * task snapshots from the site partition because worklist projections may lag.
 * @param {{table:string,siteId:string,checkId:string,get:(table:string,key:{pk:string,sk:string})=>Promise<Row|undefined>,loadImage:(row:Row)=>Promise<Row>,compare:(request:Row)=>Promise<Row>}} options
 */
export async function autoProof({
  table,
  siteId,
  checkId,
  get,
  loadImage,
  compare,
}) {
  const header = await get(table, checkHeaderKey(siteId, checkId));
  if (!clearPerimeter(header)) return;
  const pk = `SITE#${siteId}`;
  const photos = [];
  let cursor;
  do {
    /** @type {import("@aws-sdk/lib-dynamodb").QueryCommandOutput} */
    const page = await ddb.send(
      new QueryCommand({
        TableName: table,
        ConsistentRead: true,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: {
          ":pk": pk,
          ":prefix": `CHECK#${checkId}#ART#`,
        },
        ExclusiveStartKey: cursor,
      }),
    );
    for (const photo of page.Items ?? []) {
      if (
        !photo.s3Key ||
        photo.checkId !== checkId ||
        photo.capturedAtSource !== "client" ||
        !Number.isFinite(Date.parse(photo.capturedAt))
      )
        continue;
      const analysis = await get(
        table,
        analysisKey(siteId, checkId, photo.artifactId),
      );
      if (
        analysis?.status === "analyzed" &&
        Array.isArray(analysis.concerns) &&
        !analysis.concerns.length
      )
        photos.push(photo);
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  if (!photos.length) return;
  const captures = photos.map((p) => Date.parse(p.capturedAt));
  const prepared = new Map();
  // Bound inference time within the auto-proof worker's 15 minute timeout.
  let budget = 12;
  for (const taskId of await recentTasks(table, siteId, captures)) {
    const snapshot = await readTask(table, siteId, taskId);
    if (!snapshot || !photos.some((p) => eligibleForProof(snapshot, p)))
      continue;
    const task = await withResolutionProof(table, siteId, snapshot);
    if (task.proofAddedAt) continue;
    const original = await get(
      table,
      artifactKey(siteId, task.checkId, task.sourceArtifactIds[0]),
    );
    if (!original?.s3Key || !original.capturedAt) continue;
    if (budget <= 0) return;
    const before = (await loadImage(original)).image;
    if (!before) continue;
    for (const photo of photos) {
      if (!eligibleForProof(task, photo)) continue;
      if (budget <= 0) return;
      if (!prepared.has(photo.sk))
        prepared.set(photo.sk, (await loadImage(photo)).image);
      const after = prepared.get(photo.sk);
      if (!after || (before.base64 && before.base64 === after.base64)) continue;
      budget--;
      const result = await compare({
        mode: "image",
        purpose: "litter_resolution",
        source: { id: "before", image: before },
        candidates: [{ id: "after", image: after }],
      });
      if (
        result?.purpose !== "litter_resolution" ||
        result.candidate_id !== "after" ||
        result.proven !== true ||
        // The original endpoint shared the duplicate version and did not
        // screen images for embedded text. Never trust an unscreened positive.
        result.comparison_version !== "litter-resolution-ocr-v1" ||
        result.model?.provider !== "bedrock" ||
        typeof result.model.model_id !== "string" ||
        !result.model.model_id.trim() ||
        "status" in result ||
        "failed_candidates" in result
      )
        continue;
      const updateId = randomUUID();
      const transition = buildTaskUpdateTransition(
        task,
        { type: "resolution_proof", notes: [], photoKeys: [photo.artifactId] },
        { taskId, updateId, actorId: "system:auto-proof" },
      );
      if ("error" in transition) continue;
      await writeTaskTransition({
        tableName: table,
        siteId,
        taskId,
        occurredAt: transition.update.occurredAt,
        update: {
          ...transition.update,
          sourceCheckId: checkId,
          sourceCapturedAt: photo.capturedAt,
          autoProof: true,
        },
        task: { ...transition.task, autoProofUpdateId: updateId },
        expectedStatus: "completed",
        expectedUpdatedAt: task.updatedAt,
        expectedAppActionResults: task.appActionResults,
        proofPhotos: [original, photo],
      });
      break;
    }
  }
}
