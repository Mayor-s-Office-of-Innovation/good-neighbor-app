import { sf311Job } from "../analysis/guidance/sf311-job.js";
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import {
  analysisKey,
  checkHeaderKey,
  taskKey,
  taskUpdateKey,
  taskUpdateMediaKey,
  taskUpdateMediaPointerKey,
  taskUpdatePointerKey,
  taskUpdateTimelineGsi,
  taskTimelineGsiFor,
  taskUpdatePrefix,
  taskWorklistDateGsi,
} from "../handlers/keys.js";

/** @param {string} tableName @param {string} siteId @param {string} taskId */
export async function readTask(tableName, siteId, taskId) {
  const result = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: taskKey(siteId, taskId),
      ConsistentRead: true,
    }),
  );
  return result.Item || null;
}

/** @param {string} tableName @param {string} siteId @param {string} checkId */
export async function readCheckHeader(tableName, siteId, checkId) {
  if (!checkId) return null;
  const result = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: checkHeaderKey(siteId, checkId),
      ConsistentRead: true,
    }),
  );
  return result.Item || null;
}

/** @param {string} tableName @param {string} siteId @param {string} taskId */
export async function readTimeline(
  tableName,
  siteId,
  taskId,
  { limit = 50, cursor = "" } = {},
) {
  let exclusiveStartKey;
  if (cursor) {
    try {
      const sk = Buffer.from(cursor, "base64url").toString("utf8");
      if (!sk.startsWith(taskUpdatePrefix(taskId))) throw new Error();
      exclusiveStartKey = { pk: `SITE#${siteId}`, sk };
    } catch {
      return null;
    }
  }
  const result = await ddb.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: {
        ":pk": `SITE#${siteId}`,
        ":prefix": taskUpdatePrefix(taskId),
      },
      ScanIndexForward: false,
      Limit: Math.min(Math.max(Number(limit) || 50, 1), 100),
      ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
    }),
  );
  return {
    items: result.Items || [],
    nextToken: result.LastEvaluatedKey?.sk
      ? Buffer.from(String(result.LastEvaluatedKey.sk)).toString("base64url")
      : null,
  };
}

/** @param {string} tableName @param {string} siteId @param {string} taskId @param {string} updateId */
export async function readUpdateById(tableName, siteId, taskId, updateId) {
  const direct = await readUpdatePointer(tableName, siteId, taskId, updateId);
  if (direct) return direct;
  return readLegacyUpdateById(tableName, siteId, taskId, updateId);
}

/**
 * Compatibility lookup for events written before direct pointers existed.
 *
 * @param {string} tableName
 * @param {string} siteId
 * @param {string} taskId
 * @param {string} updateId
 */
export async function readLegacyUpdateById(
  tableName,
  siteId,
  taskId,
  updateId,
) {
  /** @type {Record<string, any> | undefined} */
  let exclusiveStartKey;
  do {
    const result = /** @type {any} */ (
      await ddb.send(
        new QueryCommand({
          TableName: tableName,
          ConsistentRead: true,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          FilterExpression: "updateId = :updateId",
          ExpressionAttributeValues: {
            ":pk": `SITE#${siteId}`,
            ":prefix": taskUpdatePrefix(taskId),
            ":updateId": updateId,
          },
          ...(exclusiveStartKey
            ? { ExclusiveStartKey: exclusiveStartKey }
            : {}),
        }),
      )
    );
    if (result.Items?.[0]) return result.Items[0];
    exclusiveStartKey = result.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return null;
}

/**
 * Direct pointer lookup without the legacy timeline fallback.
 * @param {string} tableName @param {string} siteId @param {string} taskId @param {string} updateId
 */
export async function readUpdatePointer(tableName, siteId, taskId, updateId) {
  const pointer = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: taskUpdatePointerKey(siteId, taskId, updateId),
      ConsistentRead: true,
    }),
  );
  if (pointer.Item?.updateSk) {
    const direct = await ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: `SITE#${siteId}`, sk: pointer.Item.updateSk },
        ConsistentRead: true,
      }),
    );
    return direct.Item || null;
  }
  return null;
}

/** The immutable timeline payload and delivery job commit together.
 * @param {string} tableName @param {string} siteId @param {Record<string, any>} update
 * @returns {NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>}
 */
function cityNoteJob(tableName, siteId, update) {
  const notes = update.cityNotes || [update];
  if (
    !notes.some(
      (/** @type {Record<string, any>} */ note) =>
        note.cityNotePayload &&
        !["sent", "suppressed", "failed"].includes(note.cityNoteStatus) &&
        !String(note.cityNotePayload.SRnum || "").startsWith("SIM-"),
    )
  )
    return [];
  return [
    {
      Put: {
        TableName: tableName,
        Item: {
          pk: `SITE#${siteId}`,
          sk: `SF311_JOB#${update.taskId}#note-${update.updateId}`,
          entityType: "SF311_OUTBOX",
          status: "pending",
          trigger: "city_note",
          siteId,
          taskId: update.taskId,
          updateSk: taskUpdateKey(
            siteId,
            update.taskId,
            update.occurredAt,
            update.updateId,
          ).sk,
          createdAt: update.occurredAt,
        },
        ConditionExpression: "attribute_not_exists(pk)",
      },
    },
  ];
}

/** Recover pre-outbox notes on idempotent API retries without resetting a job.
 * @param {string} tableName @param {string} siteId @param {Record<string, any>} update
 */
export async function ensureCityNoteJob(tableName, siteId, update) {
  for (const entry of cityNoteJob(tableName, siteId, update)) {
    if (!entry.Put) continue;
    try {
      await ddb.send(new PutCommand(entry.Put));
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "ConditionalCheckFailedException"
      )
        throw error;
    }
  }
}

/**
 * Claim an in-progress resolution before invoking non-idempotent integrations.
 * An expired claim may be recovered; an active claim remains exclusive.
 * @param {{ tableName: string, siteId: string, task: Record<string, any>, updateId: string, now: string, leaseExpiresAt: string }} input
 */
export async function claimTaskResolution(input) {
  const worklist = taskWorklistDateGsi(
    input.siteId,
    "in_progress",
    String(input.task.kind || ""),
    Number(input.task.severity || 0),
    input.now,
    String(input.task.taskId),
  );
  const result = await ddb.send(
    new UpdateCommand({
      TableName: input.tableName,
      Key: taskKey(input.siteId, String(input.task.taskId)),
      UpdateExpression:
        "SET #status = :resolving, resolutionUpdateId = :updateId, resolutionStartedAt = if_not_exists(resolutionStartedAt, :now), resolutionLeaseExpiresAt = :lease, updatedAt = :now, gsi2pk = :gsi2pk, gsi2sk = :gsi2sk",
      ConditionExpression:
        "(#status = :inProgress AND updatedAt = :priorUpdatedAt) OR (#status = :resolving AND resolutionLeaseExpiresAt <= :now)",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":inProgress": "in_progress",
        ":resolving": "resolving",
        ":priorUpdatedAt": input.task.updatedAt,
        ":updateId": input.updateId,
        ":now": input.now,
        ":lease": input.leaseExpiresAt,
        ":gsi2pk": worklist.gsi2pk,
        ":gsi2sk": worklist.gsi2sk,
      },
      ReturnValues: "ALL_NEW",
    }),
  );
  return result.Attributes;
}

/**
 * Persist closure progress and return a failed/partial resolution to the
 * in-progress worklist so the user can retry it.
 * @param {{ tableName: string, siteId: string, taskId: string, task: Record<string, any>, leaseExpiresAt: string, appActionResults: unknown[], appActionStatus: string, now: string }} input
 */
export async function releaseTaskResolution(input) {
  const worklist = taskWorklistDateGsi(
    input.siteId,
    "in_progress",
    String(input.task.kind || ""),
    Number(input.task.severity || 0),
    input.now,
    input.taskId,
  );
  const result = await ddb.send(
    new UpdateCommand({
      TableName: input.tableName,
      Key: taskKey(input.siteId, input.taskId),
      UpdateExpression:
        "SET #status = :inProgress, appActionResults = :results, appActionStatus = :appActionStatus, updatedAt = :now, gsi2pk = :gsi2pk, gsi2sk = :gsi2sk REMOVE resolutionUpdateId, resolutionStartedAt, resolutionLeaseExpiresAt",
      ConditionExpression:
        "#status = :resolving AND resolutionLeaseExpiresAt = :lease",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":inProgress": "in_progress",
        ":resolving": "resolving",
        ":results": input.appActionResults,
        ":appActionStatus": input.appActionStatus,
        ":now": input.now,
        ":lease": input.leaseExpiresAt,
        ":gsi2pk": worklist.gsi2pk,
        ":gsi2sk": worklist.gsi2sk,
      },
      ReturnValues: "ALL_NEW",
    }),
  );
  return result.Attributes;
}

/**
 * Atomically append an update and replace its task snapshot.
 * @param {{ tableName: string, siteId: string, taskId: string, occurredAt: string, update: Record<string, any>, task: Record<string, any>, proofPhotos?: Record<string, any>[], expectedStatus: string, expectedUpdatedAt?: string, expectedAppActionResults?: unknown, expectedLease?: { attribute: string, value: string } }} input
 */
export async function writeTaskTransition(input) {
  const statusOnly =
    input.expectedUpdatedAt === undefined && input.expectedLease === undefined;
  const updateKey = taskUpdateKey(
    input.siteId,
    input.taskId,
    input.occurredAt,
    input.update.updateId,
  );
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        ...(input.proofPhotos ?? []).map((photo) => ({
          ConditionCheck: {
            TableName: input.tableName,
            Key: { pk: photo.pk, sk: photo.sk },
            ConditionExpression: "s3Key = :key AND capturedAt = :capture",
            ExpressionAttributeValues: {
              ":key": photo.s3Key,
              ":capture": photo.capturedAt,
            },
          },
        })),
        // A reanalysis or correction during inference invalidates the match.
        ...(input.update.autoProof
          ? [
              {
                ConditionCheck: {
                  TableName: input.tableName,
                  Key: checkHeaderKey(input.siteId, input.update.sourceCheckId),
                  ConditionExpression:
                    "#status = :done AND flowType = :flow AND issueCount = :zero AND photoCount > :zero",
                  ExpressionAttributeNames: { "#status": "status" },
                  ExpressionAttributeValues: {
                    ":done": "completed",
                    ":flow": "perimeter",
                    ":zero": 0,
                  },
                },
              },
              {
                ConditionCheck: {
                  TableName: input.tableName,
                  Key: analysisKey(
                    input.siteId,
                    input.update.sourceCheckId,
                    input.update.photoKeys[0],
                  ),
                  ConditionExpression:
                    "#status = :analyzed AND concerns = :empty",
                  ExpressionAttributeNames: { "#status": "status" },
                  ExpressionAttributeValues: {
                    ":analyzed": "analyzed",
                    ":empty": [],
                  },
                },
              },
            ]
          : []),
        ...cityNoteJob(input.tableName, input.siteId, {
          ...input.update,
          taskId: input.taskId,
          occurredAt: input.occurredAt,
        }),
        ...(!["resolution_proof", "undo_auto_proof"].includes(
          input.update.type,
        ) &&
        !(
          input.expectedStatus === "completed" &&
          input.update.type === "note_photo_update"
        ) &&
        input.task.status === "completed" &&
        input.task.completionMethod !== "311_filed"
          ? sf311Job(
              input.tableName,
              input.siteId,
              input.task,
              `resolved-${input.update.updateId}`,
            )
          : []),
        {
          Put: {
            TableName: input.tableName,
            Item: {
              ...updateKey,
              ...taskUpdateTimelineGsi(
                input.siteId,
                input.occurredAt,
                input.update.updateId,
              ),
              ...input.update,
            },
            ConditionExpression: "attribute_not_exists(pk)",
          },
        },
        {
          Put: {
            TableName: input.tableName,
            Item: {
              ...taskUpdatePointerKey(
                input.siteId,
                input.taskId,
                input.update.updateId,
              ),
              entityType: "task_update_pointer",
              taskId: input.taskId,
              updateId: input.update.updateId,
              updateSk: updateKey.sk,
            },
            ConditionExpression: "attribute_not_exists(pk)",
          },
        },
        {
          Put: {
            TableName: input.tableName,
            Item: {
              ...input.task,
              ...taskTimelineGsiFor(input.siteId, input.task),
              ...taskWorklistDateGsi(
                input.siteId,
                String(input.task.status || ""),
                String(input.task.kind || ""),
                Number(input.task.severity || 0),
                String(input.task.updatedAt || input.occurredAt),
                input.taskId,
              ),
            },
            ConditionExpression:
              (input.expectedLease
                ? "#status = :expected AND #lease = :lease" +
                  (input.expectedUpdatedAt === undefined
                    ? ""
                    : " AND updatedAt = :prior")
                : statusOnly
                  ? "#status = :expected AND attribute_not_exists(updatedAt)"
                  : "#status = :expected AND updatedAt = :prior") +
              (input.update.type === "resolution_proof"
                ? " AND (attribute_not_exists(proofAddedAt) OR attribute_type(proofAddedAt, :nullType))"
                : "") +
              (Object.hasOwn(input, "expectedAppActionResults")
                ? input.expectedAppActionResults
                  ? " AND appActionResults = :priorResults"
                  : " AND attribute_not_exists(appActionResults)"
                : ""),
            ExpressionAttributeNames: {
              "#status": "status",
              ...(input.expectedLease
                ? { "#lease": input.expectedLease.attribute }
                : {}),
            },
            ExpressionAttributeValues: {
              ":expected": input.expectedStatus,
              ...(input.update.type === "resolution_proof"
                ? { ":nullType": "NULL" }
                : {}),
              ...(input.expectedAppActionResults
                ? { ":priorResults": input.expectedAppActionResults }
                : {}),
              ...(input.expectedLease
                ? {
                    ":lease": input.expectedLease.value,
                    ...(input.expectedUpdatedAt === undefined
                      ? {}
                      : { ":prior": input.expectedUpdatedAt }),
                  }
                : statusOnly
                  ? {}
                  : { ":prior": input.expectedUpdatedAt }),
            },
          },
        },
      ],
    }),
  );
}

/** @param {string} tableName @param {Record<string, any>} update */
export async function writeDocumentedUpdate(tableName, update) {
  const siteId = String(update.pk).slice("SITE#".length);
  const hasContent =
    update.notes?.some((/** @type {unknown} */ note) => String(note).trim()) ||
    update.photoKeys?.length;
  for (let attempt = 0; ; attempt++) {
    const task =
      hasContent &&
      [
        "issue_resolved",
        "presence_resolved",
        "additional_action_resolved",
        "task_completed",
        "311_ticket_filed",
        "escalation_action_taken",
      ].includes(update.type)
        ? await readTask(tableName, siteId, update.taskId)
        : null;
    const completion =
      task?.status === "completed" &&
      [
        "issue_resolved",
        "presence_resolved",
        "additional_action_resolved",
        "task_completed",
        ...(task.canBeInProgress === false
          ? ["311_ticket_filed", "escalation_action_taken"]
          : []),
      ].includes(update.type);
    const resolutionTime = task?.resolvedAt || task?.completedAt;
    const sameResolution =
      task?.latestUpdateId === update.updateId ||
      (resolutionTime &&
        update.occurredAt &&
        Date.parse(resolutionTime) === Date.parse(update.occurredAt));
    // Late manual documentation supersedes automatic evidence. A stale
    // Undo must never remove the user's proof.
    const preserveProof =
      completion &&
      sameResolution &&
      (!task.proofAddedAt || task.autoProofUpdateId);
    const version = new Date(
      Math.max(Date.now(), (Date.parse(task?.updatedAt) || 0) + 1),
    ).toISOString();
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: tableName,
                Item: update,
                ConditionExpression:
                  "documentationState = :open" +
                  (update.cityNotes ? " AND cityNotes = :cityNotes" : ""),
                ExpressionAttributeValues: {
                  ":open": "open_for_documentation",
                  ...(update.cityNotes
                    ? { ":cityNotes": update.cityNotes }
                    : {}),
                },
              },
            },
            ...(preserveProof
              ? [
                  {
                    Update: {
                      TableName: tableName,
                      Key: taskKey(siteId, update.taskId),
                      UpdateExpression:
                        "SET proofAddedAt = :proof, updatedAt = :next, gsi2pk = :workPk, gsi2sk = :workSk REMOVE autoProofUpdateId",
                      ConditionExpression:
                        "#status = :completed AND " +
                        (task.updatedAt === undefined
                          ? "attribute_not_exists(updatedAt)"
                          : "updatedAt = :prior"),
                      ExpressionAttributeNames: { "#status": "status" },
                      ExpressionAttributeValues: {
                        ":completed": "completed",
                        ":proof": update.documentedAt,
                        ":next": version,
                        ":workPk": taskWorklistDateGsi(
                          siteId,
                          task.status,
                          task.kind,
                          Number(task.severity || 0),
                          version,
                          update.taskId,
                        ).gsi2pk,
                        ":workSk": taskWorklistDateGsi(
                          siteId,
                          task.status,
                          task.kind,
                          Number(task.severity || 0),
                          version,
                          update.taskId,
                        ).gsi2sk,
                        ...(task.updatedAt === undefined
                          ? {}
                          : { ":prior": task.updatedAt }),
                      },
                    },
                  },
                ]
              : []),
          ],
        }),
      );
      return;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "TransactionCanceledException" ||
        !preserveProof ||
        attempt >= 2
      )
        throw error;
      // Re-read the task after a concurrent note/proof/resolution; the event's
      // open-state guard still prevents a second documentation write.
    }
  }
}

/** @param {{ tableName: string, siteId: string, checkId: string, taskId: string, artifactId: string, s3Key: string, contentType: string, contentLength: number, capturedAt: string, displayS3Key?: string }} input */
export async function writeTaskUpdateMedia(input) {
  const mediaKey = taskUpdateMediaKey(
    input.siteId,
    input.taskId,
    input.artifactId,
  );
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: input.tableName,
            Item: {
              ...mediaKey,
              entityType: "task_update_media",
              checkId: input.checkId,
              artifactId: input.artifactId,
              s3Key: input.s3Key,
              contentType: input.contentType,
              contentLength: input.contentLength,
              ...(input.displayS3Key
                ? { displayS3Key: input.displayS3Key }
                : {}),
              capturedAt: input.capturedAt,
              purpose: "task_update",
              taskId: input.taskId,
            },
            ConditionExpression: "attribute_not_exists(sk)",
          },
        },
        {
          Put: {
            TableName: input.tableName,
            Item: {
              ...taskUpdateMediaPointerKey(
                input.siteId,
                input.checkId,
                input.artifactId,
              ),
              entityType: "task_update_media_pointer",
              checkId: input.checkId,
              taskId: input.taskId,
              artifactId: input.artifactId,
              mediaSk: mediaKey.sk,
            },
            ConditionExpression: "attribute_not_exists(sk)",
          },
        },
      ],
    }),
  );
}

/**
 * @param {{tableName:string, siteId:string, checkId:string, taskId:string, artifactId:string}} input
 */
export async function readTaskUpdateMediaRegistration(input) {
  const mediaKey = taskUpdateMediaKey(
    input.siteId,
    input.taskId,
    input.artifactId,
  );
  const pointerKey = taskUpdateMediaPointerKey(
    input.siteId,
    input.checkId,
    input.artifactId,
  );
  const [media, pointer] = await Promise.all([
    ddb.send(
      new GetCommand({
        TableName: input.tableName,
        Key: mediaKey,
        ConsistentRead: true,
      }),
    ),
    ddb.send(
      new GetCommand({
        TableName: input.tableName,
        Key: pointerKey,
        ConsistentRead: true,
      }),
    ),
  ]);
  return { media: media.Item ?? null, pointer: pointer.Item ?? null };
}
