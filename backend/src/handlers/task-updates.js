import { withPolicyText } from "../analysis/guidance/catalog-registry.js";
import { openFiledTicketNumbers } from "../domain/open-filed-tickets.js";
import { isSilent311Ticket } from "../domain/silent-311.js";
import { filedTicket, isSimulated311Ticket } from "../domain/deliberate-311.js";
import { storeDisplayImage, InvalidPhoto } from "../media/display.js";
import {
  canAddResolutionProof,
  withResolutionProof,
} from "../task-updates/resolution-proof.js";
import {
  cityHelpTicket,
  logCityNoteFailure,
  prepareCityHelpNote,
} from "../task-updates/city-help-note.js";
import { randomUUID } from "node:crypto";
import { getConfig } from "../config.js";
import { policyJsonResponse as jsonResponse, readJsonBody } from "../http.js";
import { eventTimestamp } from "../lib/instants.js";
import { deriveActorId, deriveSiteId } from "../lib/principal.js";
import { headObject, setObjectTags } from "../s3.js";
import { is311SubmissionEnabled } from "../analysis/guidance/app-actions.js";
import {
  buildTaskUpdateTransition,
  canUpdateTask,
  withinTaskUpdateWindow,
  presencePeriod,
  presencePromptDue,
  responseExpectedAt,
} from "../domain/task-updates.js";
import {
  ensureCityNoteJob,
  readCheckHeader,
  readLegacyUpdateById,
  readTask,
  readTaskUpdateMediaRegistration,
  readTimeline,
  readUpdateById,
  readUpdatePointer,
  writeDocumentedUpdate,
  writeTaskTransition,
  writeTaskUpdateMedia,
} from "../task-updates/task-update-store.js";

const MAX_PHOTOS = 6;
const MAX_NOTES = 3;
const MAX_TEXT = 4000;
const MAX_OBJECT_BYTES = 10 * 1024 * 1024;
const ALLOWED_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
]);

/** @param {any} event @returns {Record<string, any> | null} */
function bodyOf(event) {
  try {
    const value = readJsonBody(event);
    return value && typeof value === "object" ? value : {};
  } catch {
    return null;
  }
}

/** @param {any} event */
function idempotencyId(event) {
  const raw =
    event.headers?.["idempotency-key"] ||
    event.headers?.["Idempotency-Key"] ||
    randomUUID();
  return (
    String(raw)
      .replace(/[^a-zA-Z0-9_-]/g, "")
      .slice(0, 96) || randomUUID()
  );
}

/** @param {any} event */
/** @param {unknown} value @param {number} max @returns {string[] | null} */
function textList(value, max) {
  if (!Array.isArray(value) || value.length > max) return null;
  const values = value.map((item) => String(item || "").trim());
  return values.every((item) => item && item.length <= MAX_TEXT)
    ? values
    : null;
}

/** @param {unknown} value @returns {string[] | null} */
function photoList(value) {
  if (!Array.isArray(value) || value.length > MAX_PHOTOS) return null;
  const values = value.map((item) => String(item || "").trim());
  return values.every((item) => item && item.length <= 512) ? values : null;
}

/** @param {Record<string, any>} task @param {Record<string, any>[]} updates */
function detail(task, updates) {
  return {
    task: {
      ...task,
      canUpdate: canUpdateTask(task),
      canRequestCityHelp: Boolean(cityHelpTicket(task)),
      responseExpectedAt: responseExpectedAt(task),
      presencePeriod: presencePeriod(task.inProgressAt),
      presencePromptDue: presencePromptDue(task),
    },
    updates,
  };
}

/** GET /v1/tasks/{taskId}/updates @param {any} event */
export const getTaskUpdates = async (event) => {
  const { dynamoTable } = getConfig();
  const siteId = deriveSiteId(event);
  const taskId = String(event.pathParameters?.taskId || "");
  if (!taskId) return jsonResponse(400, { error: "Missing taskId" });
  const [task, timelinePage] = await Promise.all([
    readTask(dynamoTable, siteId, taskId),
    readTimeline(dynamoTable, siteId, taskId, {
      cursor: String(event.queryStringParameters?.nextToken || ""),
    }),
  ]);
  if (!timelinePage) return jsonResponse(400, { error: "Invalid nextToken" });
  if (!task) return jsonResponse(404, { error: "Task not found" });
  const check = await readCheckHeader(
    dynamoTable,
    siteId,
    String(task.checkId || ""),
  );
  return jsonResponse(200, {
    ...detail(
      {
        ...(
          await withPolicyText(dynamoTable, [
            await withResolutionProof(dynamoTable, siteId, task),
          ])
        )[0],
        canUploadPhotos: ["in_progress", "completed"].includes(check?.status),
      },
      // Retain the audit trail, but never present withdrawn media as proof.
      timelinePage.items.map((update) =>
        update.autoProof && task.autoProofUpdateId !== update.updateId
          ? { ...update, photoKeys: [] }
          : update,
      ),
    ),
    nextToken: timelinePage.nextToken,
    issueOrigin:
      check?.flowType === "single-problem" ? "single-problem" : "perimeter",
  });
};

/** POST /v1/tasks/{taskId}/updates
 * @param {any} event
 * @param {boolean} [retry]
 * @returns {Promise<ReturnType<typeof jsonResponse>>}
 */
export const createTaskUpdate = async (event, retry = true) => {
  const input = bodyOf(event);
  if (!input) return jsonResponse(400, { error: "Invalid JSON body" });
  const { dynamoTable } = getConfig();
  const siteId = deriveSiteId(event);
  const taskId = String(event.pathParameters?.taskId || "");
  const task = await readTask(dynamoTable, siteId, taskId);
  if (!task) return jsonResponse(404, { error: "Task not found" });
  const updateId = idempotencyId(event);
  const priorUpdate = await readUpdatePointer(
    dynamoTable,
    siteId,
    taskId,
    updateId,
  );
  if (priorUpdate) {
    await ensureCityNoteJob(dynamoTable, siteId, priorUpdate);
    return jsonResponse(200, {
      task: detail(task, [priorUpdate]).task,
      update: priorUpdate,
    });
  }
  const undo = input.type === "undo_auto_proof";
  const proof = input.type === "resolution_proof" || undo;
  if (proof && !undo) {
    const current = await withResolutionProof(dynamoTable, siteId, task);
    if (!canAddResolutionProof(task) || current.proofAddedAt)
      return jsonResponse(409, {
        error: "Task cannot accept resolution proof",
      });
  }
  const appendToResolved =
    task.status === "completed" &&
    task.completionMethod !== "311_filed" &&
    input.type === "note_photo_update" &&
    withinTaskUpdateWindow(task);
  if (!proof && !appendToResolved && !canUpdateTask(task)) {
    const legacyRetry = await readLegacyUpdateById(
      dynamoTable,
      siteId,
      taskId,
      updateId,
    );
    if (legacyRetry) {
      await ensureCityNoteJob(dynamoTable, siteId, legacyRetry);
      return jsonResponse(200, {
        task: detail(task, [legacyRetry]).task,
        update: legacyRetry,
      });
    }
    return jsonResponse(409, { error: "Task is not in progress" });
  }

  const resolving = [
    "issue_resolved",
    "presence_resolved",
    "additional_action_resolved",
  ].includes(input.type);
  const resolutionTickets = resolving
    ? [...new Set(openFiledTicketNumbers(task))].filter((number) => {
        const ticket = filedTicket(task, number);
        return (
          ticket &&
          !isSimulated311Ticket(ticket) &&
          String(ticket.responsibleAgency || "") !== "76" &&
          !isSilent311Ticket(task, number)
        );
      })
    : [];
  if (resolutionTickets.length && !is311SubmissionEnabled(process.env))
    return jsonResponse(503, { error: "City updates are unavailable" });
  const srNum = cityHelpTicket(task);
  const simulated = srNum && isSimulated311Ticket(filedTicket(task, srNum));
  const informational = ["note_photo_update", "additional_action"].includes(
    input.type,
  );
  if (
    informational &&
    srNum &&
    !appendToResolved &&
    typeof input.cityHelpNeeded !== "boolean"
  )
    return jsonResponse(400, {
      error: "Choose whether City help is still needed",
    });
  if (input.cityHelpNeeded !== undefined && (!informational || !srNum))
    return jsonResponse(400, {
      error: "City help choice requires a filed 311 request",
    });
  if (
    !appendToResolved &&
    input.cityHelpNeeded === false &&
    !simulated &&
    !is311SubmissionEnabled(process.env)
  )
    return jsonResponse(503, { error: "City updates are unavailable" });

  // Legacy completion evidence may only be discoverable via latestUpdateId.
  // Carry its proof summary into the same write that replaces that pointer.
  const transitionTask = appendToResolved
    ? await withResolutionProof(dynamoTable, siteId, task)
    : task;
  const transition = buildTaskUpdateTransition(transitionTask, input, {
    taskId,
    updateId,
    actorId: deriveActorId(event),
  });
  if ("error" in transition)
    return jsonResponse(transition.statusCode, { error: transition.error });
  const { update, task: updated } = transition;
  const now = update.occurredAt;
  if (proof && !undo) {
    for (const artifactId of update.photoKeys || []) {
      const { media, pointer } = await readTaskUpdateMediaRegistration({
        tableName: dynamoTable,
        siteId,
        checkId: task.checkId,
        taskId,
        artifactId,
      });
      if (
        !media ||
        !pointer ||
        pointer.taskId !== taskId ||
        media.artifactId !== artifactId
      )
        return jsonResponse(400, { error: "Invalid proof media" });
    }
  }
  if (informational && srNum && !appendToResolved) {
    update.cityHelpNeeded = input.cityHelpNeeded;
    if (input.cityHelpNeeded === false && !simulated) {
      try {
        update.cityNotePayload = await prepareCityHelpNote(
          dynamoTable,
          siteId,
          srNum,
          now,
        );
        update.cityNoteStatus = "pending";
      } catch (error) {
        logCityNoteFailure("preparation", error, update);
        return jsonResponse(503, { error: "City update cannot be prepared" });
      }
    }
  }
  if (resolutionTickets.length) {
    try {
      update.cityNotes = [];
      for (const number of resolutionTickets) {
        update.cityNotes.push({
          cityNotePayload: await prepareCityHelpNote(
            dynamoTable,
            siteId,
            number,
            now,
            true,
          ),
          cityNoteStatus: "pending",
        });
      }
    } catch (error) {
      logCityNoteFailure("preparation", error, update);
      return jsonResponse(503, { error: "City update cannot be prepared" });
    }
  }
  // The compare-and-swap below prevents a late worker or another user from
  // overwriting recovery. Preserve all ticket references and filing failures.
  if (!proof && !appendToResolved && task.status !== "in_progress") {
    updated.inProgressAt ||= task.notifiedAt || task.updatedAt || now;
    if (updated.status === "in_progress") {
      delete updated.completedAt;
      delete updated.resolvedAt;
      delete updated.completionMethod;
    }
  }
  delete updated.completionLeaseExpiresAt;
  delete updated.resolutionUpdateId;
  delete updated.resolutionStartedAt;
  delete updated.resolutionLeaseExpiresAt;
  try {
    await writeTaskTransition({
      tableName: dynamoTable,
      siteId,
      taskId,
      occurredAt: now,
      update,
      task: updated,
      expectedStatus: task.status,
      ...(["completing", "resolving"].includes(task.status)
        ? {
            expectedLease: {
              attribute:
                task.status === "completing"
                  ? "completionLeaseExpiresAt"
                  : "resolutionLeaseExpiresAt",
              value:
                task.status === "completing"
                  ? task.completionLeaseExpiresAt
                  : task.resolutionLeaseExpiresAt,
            },
          }
        : {}),
      expectedUpdatedAt: task.updatedAt,
      expectedAppActionResults: task.appActionResults,
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "TransactionCanceledException"
    ) {
      const legacyRetry = await readLegacyUpdateById(
        dynamoTable,
        siteId,
        taskId,
        updateId,
      );
      if (legacyRetry) {
        await ensureCityNoteJob(dynamoTable, siteId, legacyRetry);
        return jsonResponse(200, {
          task: detail(task, [legacyRetry]).task,
          update: legacyRetry,
        });
      }
      // Rebuild validation and the transition from a fresh snapshot once. No
      // City request has been sent by this attempt before the transaction.
      if (retry) return createTaskUpdate(event, false);
      return jsonResponse(409, { error: "Task update conflict" });
    }
    throw error;
  }
  return jsonResponse(201, { task: detail(updated, [update]).task, update });
};

/** POST /v1/tasks/{taskId}/updates/{updateId}/document @param {any} event */
export const documentTaskUpdate = async (event) => {
  const input = bodyOf(event);
  if (!input) return jsonResponse(400, { error: "Invalid JSON body" });
  const notes = textList(input.notes || [], MAX_NOTES);
  const photoKeys = photoList(input.photoKeys || []);
  if (!notes || !photoKeys)
    return jsonResponse(400, { error: "Invalid documentation" });
  const { dynamoTable } = getConfig();
  const siteId = deriveSiteId(event);
  const taskId = String(event.pathParameters?.taskId || "");
  const updateId = String(event.pathParameters?.updateId || "");
  const existing = await readUpdateById(dynamoTable, siteId, taskId, updateId);
  if (!existing) return jsonResponse(404, { error: "Update not found" });
  if (existing.actorId !== deriveActorId(event))
    return jsonResponse(403, { error: "Update belongs to another session" });
  /** @param {Record<string, any>} saved */
  const replay = (saved) => {
    const sameContent =
      JSON.stringify(saved.notes || []) === JSON.stringify(notes) &&
      JSON.stringify(saved.photoKeys || []) === JSON.stringify(photoKeys);
    return sameContent
      ? jsonResponse(200, { update: saved })
      : jsonResponse(409, {
          error: "Documentation is already closed",
          code: "DocumentationConflict",
        });
  };
  if (existing.documentationState === "closed") return replay(existing);
  if (existing.documentationState !== "open_for_documentation")
    return jsonResponse(409, { error: "Update cannot be documented" });
  const updated = {
    ...existing,
    notes,
    photoKeys,
    documentationState: "closed",
    documentedAt: new Date().toISOString(),
  };
  try {
    await writeDocumentedUpdate(dynamoTable, updated);
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "TransactionCanceledException"
    ) {
      // A second tab may have closed the event after our consistent read.
      const latest = await readUpdateById(
        dynamoTable,
        siteId,
        taskId,
        updateId,
      );
      if (latest?.documentationState === "closed") return replay(latest);
      if (latest?.cityNotes)
        return jsonResponse(409, { error: "Task update conflict" });
    }
    throw error;
  }
  return jsonResponse(200, { update: updated });
};

/** POST /v1/tasks/{taskId}/update-media @param {any} event */
export const registerTaskUpdateMedia = async (event) => {
  const input = bodyOf(event);
  if (!input) return jsonResponse(400, { error: "Invalid JSON body" });
  const { dynamoTable, uploadBucket } = getConfig();
  const siteId = deriveSiteId(event);
  const taskId = String(event.pathParameters?.taskId || "");
  const task = await readTask(dynamoTable, siteId, taskId);
  if (!task) return jsonResponse(404, { error: "Task not found" });
  if (!canUpdateTask(task) && task.status !== "completed")
    return jsonResponse(409, { error: "Task cannot accept update media" });
  const artifactId = String(input.artifactId || "");
  const checkId = String(input.checkId || "");
  const s3Key = String(input.s3Key || "");
  const contentType = String(input.contentType || "");
  const contentLength = Number(input.contentLength);
  if (
    !artifactId ||
    !checkId ||
    checkId !== String(task.checkId || "") ||
    s3Key !== `checks/${siteId}/${checkId}/${artifactId}` ||
    !ALLOWED_CONTENT_TYPES.has(contentType) ||
    !Number.isInteger(contentLength) ||
    contentLength <= 0 ||
    contentLength > MAX_OBJECT_BYTES
  )
    return jsonResponse(400, { error: "Invalid update media" });
  let capturedAt;
  try {
    capturedAt = eventTimestamp(input.capturedAt);
  } catch {
    return jsonResponse(400, { error: "invalid_captured_at" });
  }
  let object;
  try {
    object = await headObject({ bucket: uploadBucket, key: s3Key });
  } catch (error) {
    if (
      error instanceof Error &&
      ["NotFound", "NoSuchKey"].includes(error.name)
    )
      return jsonResponse(409, { error: "media_upload_missing" });
    throw error;
  }
  if (
    object.contentType !== contentType ||
    object.contentLength !== contentLength ||
    object.metadata?.["declared-bytes"] !== String(contentLength)
  ) {
    await setObjectTags({
      bucket: uploadBucket,
      key: s3Key,
      tags: { state: "rejected" },
    });
    return jsonResponse(422, { error: "media_metadata_mismatch" });
  }
  let displayS3Key;
  try {
    displayS3Key = await storeDisplayImage({
      bucket: uploadBucket,
      key: s3Key,
      contentType,
      contentLength,
    });
  } catch (error) {
    if (error instanceof InvalidPhoto)
      return jsonResponse(422, { error: "invalid_photo" });
    throw error;
  }
  let alreadyRegistered = false;
  try {
    await writeTaskUpdateMedia({
      tableName: dynamoTable,
      siteId,
      checkId,
      taskId,
      artifactId,
      s3Key,
      contentType,
      contentLength,
      displayS3Key,
      capturedAt,
    });
  } catch (error) {
    if (
      error instanceof Error &&
      [
        "ConditionalCheckFailedException",
        "TransactionCanceledException",
      ].includes(error.name)
    ) {
      const existing = await readTaskUpdateMediaRegistration({
        tableName: dynamoTable,
        siteId,
        checkId,
        taskId,
        artifactId,
      });
      const media = existing.media;
      const pointer = existing.pointer;
      const exactRetry =
        media?.taskId === taskId &&
        media?.checkId === checkId &&
        media?.artifactId === artifactId &&
        media?.s3Key === s3Key &&
        media?.contentType === contentType &&
        Number(media?.contentLength) === contentLength &&
        pointer?.taskId === taskId &&
        pointer?.checkId === checkId &&
        pointer?.artifactId === artifactId &&
        pointer?.mediaSk === media?.sk;
      if (!exactRetry) {
        return jsonResponse(409, { error: "task_update_media_conflict" });
      }
      alreadyRegistered = true;
    } else {
      throw error;
    }
  }
  // Clears the presign's `state=pending` tag so the 1-day pending rule leaves
  // the object alone; the bucket-wide 30-day rule owns it from here.
  await setObjectTags({
    bucket: uploadBucket,
    key: s3Key,
    tags: { state: "registered" },
  });
  // The durable media INSERT is dispatched to the background thumbnail worker.
  return jsonResponse(alreadyRegistered ? 200 : 201, {
    artifactId,
    status: "registered",
  });
};
