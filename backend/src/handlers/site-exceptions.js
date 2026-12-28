import {
  exceptionMode,
  exceptionSiteAllowed,
} from "../analysis/exception-rollout.js";
import { sealImage, openImage } from "../analysis/exception-media.js";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { getConfig } from "../config.js";
import { jsonResponse, readJsonBody } from "../http.js";
import { deriveActorId, deriveSiteId } from "../lib/principal.js";
import { displayKeyFor } from "../lib/media-display.js";
import { getObjectBytes } from "../s3.js";
import {
  analysisKey,
  artifactKey,
  assessmentKey,
  conditionKey,
  taskKey,
} from "./keys.js";
import { deleteTaskGroup } from "../analysis/duplicates/deletion.js";
import { applyAssessmentConditionDelta } from "../analysis/guidance/guidance-store.js";
import {
  isGraffiti,
  validRegion,
  selectionBounds,
  selectionImage,
  siteKey,
  readRow,
  page,
  prepareReference,
} from "../analysis/site-exceptions.js";

/** @typedef {Record<string,any>} Row */
/** Keep removal accessible even when a historical image cannot be opened.
 * @param {string} site @param {string} id @param {string} kind @param {Uint8Array} bytes */
async function displayImage(site, id, kind, bytes) {
  try {
    return dataUrl(await openImage(site, id, kind, bytes));
  } catch {
    return null;
  }
}
const unavailable = () => jsonResponse(409, { code: "source_changed" });
/** @param {Uint8Array} bytes */
const dataUrl = (bytes) =>
  "data:image/jpeg;base64," + Buffer.from(bytes).toString("base64");
/** @param {string} site @param {string} id */
const imageKey = (site, id) => siteKey(site, "EXCEPTION_IMAGE#" + id);
/** @param {string} site @param {string} id */
const metaKey = (site, id) => siteKey(site, "EXCEPTION#" + id);
/** @param {string} site @param {Row} item */
const activeKey = (site, item) =>
  siteKey(
    site,
    "EXCEPTION_ACTIVE#Graffiti#" + item.createdAt + "#" + item.exceptionId,
  );
/** @param {any} event */
export async function saveException(event) {
  const { dynamoTable: table, uploadBucket } = getConfig();
  const site = deriveSiteId(event),
    actor = deriveActorId(event);
  if (!["active", "shadow"].includes(exceptionMode(site)))
    return jsonResponse(200, { eligible: false });
  /** @type {any} */
  let b;
  try {
    b = readJsonBody(event);
  } catch {
    return jsonResponse(400, {});
  }
  if (
    !b ||
    ![b.checkId, b.artifactId, b.conditionId].every(
      (v) =>
        typeof v === "string" &&
        v.length &&
        v.length <= 256 &&
        !v.includes("#"),
    ) ||
    (b.taskId !== undefined &&
      (typeof b.taskId !== "string" || !b.taskId || b.taskId.includes("#"))) ||
    (b.mode !== undefined && b.mode !== "selected") ||
    !validRegion(b.region) ||
    (b.reason !== undefined &&
      !["", "approved", "belongs", "incorrect", "other"].includes(b.reason)) ||
    (b.explanation !== undefined &&
      (typeof b.explanation !== "string" || b.explanation.length > 500))
  )
    return jsonResponse(400, {});
  const { checkId, artifactId, conditionId, taskId, operationId: id } = b;
  const preview = b.preview === true;
  if (!preview && (typeof id !== "string" || !/^[-a-f0-9]{36}$/.test(id)))
    return jsonResponse(400, {});
  if (
    !preview &&
    ((taskId &&
      (!Array.isArray(b.expectedTaskIds) ||
        b.expectedTaskIds.length > 100 ||
        b.expectedTaskIds.some(
          (/** @type {any} */ v) => typeof v !== "string",
        ))) ||
      (!taskId && (b.mode || b.expectedTaskIds)))
  )
    return jsonResponse(400, {});
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        actor,
        checkId,
        artifactId,
        conditionId,
        taskId,
        b.mode,
        b.expectedTaskIds,
        b.groupVersion,
        b.reason,
        b.explanation,
        b.region,
      ]),
    )
    .digest("hex");
  async function replay() {
    const prior = await readRow(table, metaKey(site, id));
    return prior
      ? prior.fingerprint === fingerprint
        ? jsonResponse(200, { exceptionId: id, status: prior.status })
        : unavailable()
      : null;
  }
  if (!preview) {
    const prior = await replay();
    if (prior) return prior;
  }
  const sourceKey = artifactKey(site, checkId, artifactId),
    reviewKey = analysisKey(site, checkId, artifactId);
  const [artifact, analysis, pointer] = await Promise.all([
    readRow(table, sourceKey),
    readRow(table, reviewKey),
    readRow(
      table,
      siteKey(
        site,
        "GUIDANCE_CURRENT#" + JSON.stringify([checkId, artifactId]),
      ),
    ),
  ]);
  const concern = analysis?.concerns?.find(
    (/** @type {Row} */ c) => c.conditionId === conditionId,
  );
  const ineligible = () =>
    preview ? jsonResponse(200, { eligible: false }) : unavailable();
  if (
    !artifact?.s3Key ||
    artifact.text ||
    analysis?.status !== "analyzed" ||
    !concern ||
    !isGraffiti(concern.category) ||
    !pointer?.assessmentId
  )
    return ineligible();
  const aid = pointer.assessmentId;
  const ck = conditionKey(site, aid, conditionId),
    ak = assessmentKey(site, aid);
  const [condition, assessment, task] = await Promise.all([
    readRow(table, ck),
    readRow(table, ak),
    taskId ? readRow(table, taskKey(site, taskId)) : null,
  ]);
  if (
    !assessment ||
    assessment.checkId !== checkId ||
    assessment.supersededByAssessmentId ||
    !condition?.source?.artifactIds?.includes(artifactId) ||
    condition.source.artifactIds.length !== 1 ||
    !isGraffiti(condition.canonicalCategory) ||
    (taskId
      ? !task ||
        // Unchanged tasks keep their original assessment ID across revisions.
        task.checkId !== checkId ||
        task.conditionId !== conditionId ||
        task.sourceArtifactIds?.length !== 1 ||
        task.sourceArtifactIds[0] !== artifactId ||
        task.status !== "open" ||
        !condition.taskIds?.includes(taskId) ||
        !isGraffiti(task.category)
      : condition.status !== "needs_answer")
  )
    return ineligible();
  let jpeg;
  try {
    jpeg = await prepareReference(
      (
        await getObjectBytes({
          bucket: uploadBucket,
          key: displayKeyFor(artifact),
        })
      ).bytes,
    );
  } catch {
    return preview
      ? jsonResponse(200, { eligible: false, imageUnavailable: true })
      : unavailable();
  }
  const sourceVersion = createHash("sha256")
    .update(jpeg)
    .update(
      JSON.stringify([
        analysis.analysisId,
        aid,
        condition.updatedAt,
        task?.updatedAt,
      ]),
    )
    .digest("hex");
  if (preview)
    return jsonResponse(200, {
      eligible: true,
      image: dataUrl(jpeg),
      sourceVersion,
      shadow: exceptionMode(site) === "shadow",
    });
  if (sourceVersion !== b.sourceVersion) return unavailable();
  if (b.region != null && !(await selectionBounds(jpeg, b.region)))
    return jsonResponse(400, { code: "empty_region" });
  const thumbnail = await sharp(jpeg)
    .resize(160, 160, { fit: "inside", withoutEnlargement: true })
    .jpeg()
    .toBuffer();
  const now = new Date().toISOString();
  const meta = {
    ...metaKey(site, id),
    exceptionId: id,
    version: 1,
    category: "Graffiti",
    status: "active",
    createdBy: actor,
    createdAt: now,
    matchCount: 0,
    originalDescription: concern.explanation,
    region: b.region || undefined,
    reason: b.reason || undefined,
    explanation: b.explanation?.trim() || undefined,
    sourceCheckId: checkId,
    sourceArtifactId: artifactId,
    sourceConditionId: conditionId,
    fingerprint,
  };
  /** @param {Row} Item */
  const insert = (Item) => ({
    Put: {
      TableName: table,
      Item,
      ConditionExpression: "attribute_not_exists(sk)",
    },
  });
  // Separate ciphertext row keeps each derivative below DynamoDB's 400 KiB limit.
  const crop = b.region
    ? Buffer.from((await selectionImage(jpeg, b.region)).base64, "base64")
    : null;
  const [sealedPhoto, sealedThumb, sealedCrop] = await Promise.all([
    sealImage(site, id, "jpeg", jpeg),
    sealImage(site, id, "thumbnail", thumbnail),
    crop && crop.length <= 380000
      ? sealImage(site, id, "selection", crop)
      : null,
  ]);
  const optionalCrop = sealedCrop
    ? insert({ ...siteKey(site, "EXCEPTION_CROP#" + id), jpeg: sealedCrop })
    : undefined;
  /** @type {any[]} */
  const writes = [
    insert(meta),
    ...(!taskId && optionalCrop ? [optionalCrop] : []),
    insert({
      ...activeKey(site, meta),
      ...(sealedCrop ? { preparedSelection: true } : {}),
      category: meta.category,
      exceptionId: id,
      version: 1,
      status: "active",
      originalDescription: meta.originalDescription,
      region: meta.region,
      reason: meta.reason,
      explanation: meta.explanation,
    }),
    insert({
      ...imageKey(site, id),
      jpeg: sealedPhoto,
      thumbnail: sealedThumb,
    }),
    {
      ConditionCheck: {
        TableName: table,
        Key: sourceKey,
        ConditionExpression: "s3Key = :key",
        ExpressionAttributeValues: { ":key": artifact.s3Key },
      },
    },
    {
      ConditionCheck: {
        TableName: table,
        Key: reviewKey,
        ConditionExpression: "analysisId = :id AND concerns = :c",
        ExpressionAttributeValues: {
          ":id": analysis.analysisId,
          ":c": analysis.concerns,
        },
      },
    },
  ];
  try {
    if (taskId) {
      writes.push({
        ConditionCheck: {
          TableName: table,
          Key: ak,
          ConditionExpression:
            "attribute_exists(sk) AND attribute_not_exists(supersededByAssessmentId)",
        },
      });
      writes.push({
        ConditionCheck: {
          TableName: table,
          Key: ck,
          ConditionExpression: "contains(taskIds, :taskId)",
          ExpressionAttributeValues: { ":taskId": taskId },
        },
      });
      await deleteTaskGroup(table, site, {
        taskId,
        checkId,
        artifactId,
        conditionId,
        mode: b.mode,
        expectedTaskIds: b.expectedTaskIds,
        groupVersion: b.groupVersion,
        exception: {
          writes,
          optionalCrop,
          operationId: id,
          updatedAt: task?.updatedAt,
        },
      });
    } else {
      const next = {
        ...condition,
        status: "rejected",
        needsAnswer: null,
        updatedAt: now,
      };
      const updated = applyAssessmentConditionDelta({
        assessment,
        priorCondition: condition,
        nextCondition: next,
        taskItem: null,
        now,
      });
      if (
        updated.status === "tasks_created" &&
        !assessment.summary?.conditionsResolvedToTasks
      )
        updated.status = "no_tasks";
      writes.push(
        insert({
          ...siteKey(
            site,
            "ISSUE_DELETION#" + checkId + ":" + artifactId + ":" + conditionId,
          ),
          state: "confirmed",
          deletedAt: now,
          deletionOrigin: "app",
          category: "Graffiti",
          exceptionId: id,
        }),
        {
          Put: {
            TableName: table,
            Item: next,
            ConditionExpression: "#s = :waiting",
            ExpressionAttributeNames: { "#s": "status" },
            ExpressionAttributeValues: { ":waiting": "needs_answer" },
          },
        },
        {
          Put: {
            TableName: table,
            Item: updated,
            ConditionExpression:
              "assessmentRevision = :r AND attribute_not_exists(supersededByAssessmentId)",
            ExpressionAttributeValues: { ":r": assessment.assessmentRevision },
          },
        },
      );
      await ddb.send(new TransactWriteCommand({ TransactItems: writes }));
    }
    return jsonResponse(201, { exceptionId: id, status: "active" });
  } catch (error) {
    const prior = await replay();
    if (prior) return prior;
    const err = /** @type {any} */ (error);
    if (err.statusCode === 409 || err.name === "TransactionCanceledException")
      return jsonResponse(409, { code: err.code || "source_changed" });
    throw error;
  }
}

/** @param {any} event */
export async function siteExceptions(event) {
  const { dynamoTable: table } = getConfig(),
    site = deriveSiteId(event),
    actor = deriveActorId(event);
  if (!exceptionSiteAllowed(site)) return jsonResponse(404, {});
  const id = event.pathParameters?.exceptionId;
  const q = event.queryStringParameters ?? {};
  if (!id) {
    // Removed exceptions must not consume page slots in the active list.
    const result = await page(
      table,
      site,
      q.history ? "EXCEPTION#" : "EXCEPTION_ACTIVE#Graffiti#",
      15,
      q.after,
    );
    const rows = q.history
      ? result.items
      : await Promise.all(
          result.items.map((row) =>
            readRow(table, metaKey(site, row.exceptionId)),
          ),
        );
    const items = await Promise.all(
      rows
        .filter((r) => r !== undefined)
        .filter(
          (r) =>
            (!q.mine || r.createdBy === actor) &&
            (!q.category || r.category === q.category) &&
            (q.history || r.status === "active"),
        )
        .map(async (r) => {
          const media = await readRow(table, imageKey(site, r.exceptionId));
          return {
            exceptionId: r.exceptionId,
            category: r.category,
            createdAt: r.createdAt,
            matchCount: r.matchCount,
            lastMatchedAt: r.lastMatchedAt,
            status: r.status,
            thumbnail: media?.thumbnail
              ? await displayImage(
                  site,
                  r.exceptionId,
                  "thumbnail",
                  media.thumbnail,
                )
              : null,
          };
        }),
    );
    return jsonResponse(200, { items, next: result.next });
  }
  if (!/^[-a-f0-9]{36}$/.test(id)) return jsonResponse(400, {});
  const meta = await readRow(table, metaKey(site, id));
  if (!meta) return jsonResponse(404, {});
  if (event.requestContext.http.method === "DELETE") {
    if (meta.status === "active")
      try {
        await ddb.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: table,
                  Key: metaKey(site, id),
                  ConditionExpression: "#s = :active",
                  UpdateExpression:
                    "SET #s = :removed,removedBy = :actor,removedAt = :now ADD #v :one",
                  ExpressionAttributeNames: { "#s": "status", "#v": "version" },
                  ExpressionAttributeValues: {
                    ":active": "active",
                    ":removed": "removed",
                    ":actor": actor,
                    ":now": new Date().toISOString(),
                    ":one": 1,
                  },
                },
              },
              { Delete: { TableName: table, Key: imageKey(site, id) } },
              {
                Delete: {
                  TableName: table,
                  Key: siteKey(site, "EXCEPTION_CROP#" + id),
                },
              },
              { Delete: { TableName: table, Key: activeKey(site, meta) } },
            ],
          }),
        );
      } catch (error) {
        if ((await readRow(table, metaKey(site, id)))?.status !== "removed")
          throw error;
      }
    return jsonResponse(200, { removed: true });
  }
  const media =
    meta.status === "active" ? await readRow(table, imageKey(site, id)) : null;
  if (q.thumbnail)
    return jsonResponse(200, {
      image: media?.thumbnail
        ? await displayImage(site, id, "thumbnail", media.thumbnail)
        : null,
      explanation: meta.explanation,
    });
  const matches = await page(
    table,
    site,
    "EXCEPTION_MATCH#" + id + "#",
    10,
    q.after,
  );
  const detail = Object.fromEntries(
    [
      "exceptionId",
      "status",
      "category",
      "originalDescription",
      "region",
      "explanation",
      "reason",
      "createdBy",
      "createdAt",
      "removedBy",
      "removedAt",
      "matchCount",
      "lastMatchedAt",
    ].map((k) => [k, meta[k]]),
  );
  // Device subjects are audit identifiers. Expose only site-local aliases to peers.
  for (const field of ["createdBy", "removedBy"])
    if (detail[field])
      detail[field] = createHash("sha256")
        .update(JSON.stringify([site, detail[field]]))
        .digest("hex")
        .slice(0, 8);
  return jsonResponse(200, {
    ...detail,
    image: media?.jpeg
      ? await displayImage(site, id, "jpeg", media.jpeg)
      : null,
    matches: matches.items.map((m) => ({
      checkId: m.checkId,
      artifactId: m.artifactId,
      matchedAt: m.matchedAt,
    })),
    next: matches.next,
  });
}
