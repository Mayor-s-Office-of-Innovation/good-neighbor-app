import { withPolicyText } from "../analysis/guidance/catalog-registry.js";
import { sharedActionTarget } from "../analysis/duplicates/links.js";
import { randomUUID } from "node:crypto";
import { eventTimestamp, parseInstant } from "../lib/instants.js";
import { getConfig } from "../config.js";
import { policyJsonResponse as jsonResponse, readJsonBody } from "../http.js";
import { deriveActorId, deriveSiteId } from "../lib/principal.js";
import {
  answerCondition,
  withConditionDismissals,
  completeTaskWithAppActions,
  getAssessmentGuidance,
  getPublishedAssessmentGuidance,
  storeEvaluatedAssessment,
} from "../analysis/guidance/guidance-store.js";
import { normalizeTranslations as normalizeTranslationsMap } from "../analysis/translations.js";
import {
  enqueueTranslateArtifact,
  translateItemsFor,
} from "../analysis/translate-enqueue.js";

import {
  readCheckHeader,
  readUpdateById,
} from "../task-updates/task-update-store.js";

const MAX_ASSESSMENT_BYTES = 64 * 1024;

/**
 * @param {unknown} body
 * @returns {{ assessmentId: string, previousAssessmentId?: string, checkId?: string, reportedAt: string, rubricVersion?: string, grade?: string | null, rawAssessment: Record<string, unknown>, conditions: NormalizedConditionInput[] }}
 * @typedef {object} NormalizedConditionInput
 * @property {string} [conditionId]
 * @property {string} category
 * @property {number} severity
 * @property {string} [severityLabel]
 * @property {string} [userFriendlyLabel]
 * @property {string} [description]
 * @property {NormalizedTranslations} [translations]
 * @property {string[]} [sourceArtifactIds]
 * @property {number[]} [evidenceIndices]
 * @property {{ latitude: unknown, longitude: unknown, positionDescriptor: unknown }} source
 */
function normalizeAssessmentBody(body) {
  if (!body || typeof body !== "object") {
    throw new Error("Expected JSON object body");
  }
  const input = /** @type {Record<string, unknown>} */ (body);
  const rawAssessment = /** @type {Record<string, unknown>} */ (
    input.rawAssessment && typeof input.rawAssessment === "object"
      ? input.rawAssessment
      : input
  );

  const assessment =
    input.assessment && typeof input.assessment === "object"
      ? /** @type {Record<string, unknown>} */ (input.assessment)
      : undefined;
  const metadata =
    assessment?.metadata && typeof assessment.metadata === "object"
      ? /** @type {Record<string, unknown>} */ (assessment.metadata)
      : {};
  const general =
    assessment?.general_conditions &&
    typeof assessment.general_conditions === "object"
      ? /** @type {Record<string, unknown>} */ (assessment.general_conditions)
      : {};

  const explicitConditions = Array.isArray(input.conditions)
    ? /** @type {unknown[]} */ (input.conditions)
    : undefined;
  const analyzerConditions = Array.isArray(
    assessment?.identified_conditions_of_concern,
  )
    ? /** @type {unknown[]} */ (assessment.identified_conditions_of_concern)
    : undefined;

  const sourceConditions = explicitConditions ?? analyzerConditions;
  if (!sourceConditions) {
    throw new Error(
      "Expected conditions[] or assessment.identified_conditions_of_concern[]",
    );
  }

  const conditions = sourceConditions.map((condition, index) => {
    const item = /** @type {Record<string, unknown>} */ (condition);
    const category = item.category;
    const severity = item.severity ?? item.rating;
    if (typeof category !== "string" || typeof severity !== "number") {
      throw new Error(`Invalid condition at index ${index}`);
    }
    return {
      conditionId:
        typeof item.conditionId === "string" ? item.conditionId : undefined,
      category,
      severity,
      severityLabel:
        typeof item.severity_label === "string"
          ? item.severity_label
          : typeof item.severityLabel === "string"
            ? item.severityLabel
            : undefined,
      userFriendlyLabel:
        typeof item.user_friendly_label === "string"
          ? item.user_friendly_label
          : typeof item.userFriendlyLabel === "string"
            ? item.userFriendlyLabel
            : undefined,
      description:
        typeof item.description === "string"
          ? item.description
          : typeof item.explanation === "string"
            ? item.explanation
            : undefined,
      sourceArtifactIds: Array.isArray(item.sourceArtifactIds)
        ? item.sourceArtifactIds.filter((id) => typeof id === "string")
        : [],
      evidenceIndices: Array.isArray(item.evidence_indices)
        ? item.evidence_indices.filter((id) => typeof id === "number")
        : Array.isArray(item.evidenceIndices)
          ? item.evidenceIndices.filter((id) => typeof id === "number")
          : [],
      ...(normalizeTranslations(item.translations)
        ? { translations: normalizeTranslations(item.translations) }
        : {}),
      source: {
        latitude: metadata.latitude,
        longitude: metadata.longitude,
        positionDescriptor: metadata.position_descriptor,
      },
    };
  });

  // The value is analyzer output relayed by the client, which cannot correct
  // it on retry. Store receipt time rather than lose the assessment.
  const now = new Date();
  let reportedAt = now.toISOString();
  for (const value of [input.reportedAt, metadata.reported_at]) {
    if (!parseInstant(value)) continue;
    reportedAt = eventTimestamp(value, now);
    break;
  }

  return {
    assessmentId:
      typeof input.assessmentId === "string"
        ? input.assessmentId
        : randomUUID(),
    previousAssessmentId:
      typeof input.previousAssessmentId === "string"
        ? input.previousAssessmentId
        : undefined,
    checkId: typeof input.checkId === "string" ? input.checkId : undefined,
    reportedAt,
    rubricVersion:
      typeof input.rubricVersion === "string" ? input.rubricVersion : undefined,
    grade:
      typeof input.grade === "string"
        ? input.grade
        : typeof general.label === "string"
          ? general.label
          : null,
    rawAssessment,
    conditions,
  };
}

/**
 * @typedef {import("../analysis/translations.js").TranslationsMap} NormalizedTranslations
 */

/**
 * Accept the per-condition `translations` field in either shape — the
 * analyzer's single block (`{ language, … }`) or our per-locale map — and
 * return the map, or undefined. Malformed shapes are dropped rather than
 * rejected: translations are display sugar, so bad input degrades to the
 * canonical English fields instead of failing the assessment.
 * @param {unknown} value
 * @returns {NormalizedTranslations | undefined}
 */
function normalizeTranslations(value) {
  return normalizeTranslationsMap(value);
}

/**
 * Ask the background translate worker to fill the locales the stored
 * CONDITION#/TASK# copies still lack — one message per source artifact, since
 * the worker scopes its reads by `${checkId}-${artifactId}`. Covers edited,
 * added, and describe-instead conditions, whose text the analyze-time job
 * never saw; a condition whose map is already complete sends nothing.
 * Best-effort: translations are display sugar, so a failed enqueue is logged
 * and the assessment that just stored still returns 201.
 * @param {object} params
 * @param {string} params.queueUrl
 * @param {string} params.siteId
 * @param {string} [params.checkId]
 * @param {Record<string, unknown>[]} params.conditionItems
 * @returns {Promise<void>}
 */
async function enqueueConditionTranslations({
  queueUrl,
  siteId,
  checkId,
  conditionItems,
}) {
  if (!checkId) return;
  /** @type {Map<string, Record<string, unknown>[]>} */
  const byArtifact = new Map();
  for (const item of conditionItems) {
    const source = /** @type {{ artifactIds?: unknown } | undefined} */ (
      item.source
    );
    const artifactId = Array.isArray(source?.artifactIds)
      ? source.artifactIds[0]
      : undefined;
    if (typeof artifactId !== "string" || !artifactId) continue;
    const group = byArtifact.get(artifactId) ?? [];
    group.push(item);
    byArtifact.set(artifactId, group);
  }
  for (const [artifactId, items] of byArtifact) {
    try {
      await enqueueTranslateArtifact({
        queueUrl,
        siteId,
        checkId,
        artifactId,
        items: translateItemsFor(items),
      });
    } catch (err) {
      console.warn("Translate enqueue failed; conditions keep English only", {
        checkId,
        artifactId,
        error: err instanceof Error ? err.name : "UnknownError",
      });
    }
  }
}

/**
 * POST /v1/assessments:evaluate
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2WithJWTAuthorizer}
 */
export const evaluateAssessment = async (event) => {
  const { dynamoTable, queueUrl } = getConfig();
  const siteId = deriveSiteId(event);

  // Measure the decoded JSON bytes, not Content-Length or base64 transport size.
  const requestBytes = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").length
    : Buffer.byteLength(event.body || "", "utf8");
  const oversized = requestBytes > MAX_ASSESSMENT_BYTES;
  console.info(
    JSON.stringify({
      eventType: "AssessmentEvaluationRequestSize",
      requestId: event.requestContext.requestId,
      siteId,
      requestBytes,
      maxBytes: MAX_ASSESSMENT_BYTES,
      sizeRejected: oversized,
    }),
  );
  if (oversized) {
    return jsonResponse(413, {
      error: "assessment_too_large",
      maxBytes: MAX_ASSESSMENT_BYTES,
    });
  }

  let body;
  try {
    body = readJsonBody(event);
  } catch {
    return jsonResponse(400, { error: "Invalid JSON body" });
  }

  let input;
  try {
    input = normalizeAssessmentBody(body);
  } catch (err) {
    return jsonResponse(400, { error: /** @type {Error} */ (err).message });
  }

  try {
    const result = await storeEvaluatedAssessment(
      { siteId, ...input },
      { tableName: dynamoTable },
    );
    await enqueueConditionTranslations({
      queueUrl,
      siteId,
      checkId: input.checkId,
      conditionItems: result.conditionItems,
    });
    return jsonResponse(201, {
      assessment: result.assessmentItem,
      conditions: result.conditionItems,
      tasks: result.taskItems,
    });
  } catch (err) {
    if (
      err instanceof Error &&
      [
        "AssessmentRevisionConflict",
        "TaskTransitionConflict",
        "TransactionTooLarge",
      ].includes(err.name)
    ) {
      const existing = await getPublishedAssessmentGuidance({
        tableName: dynamoTable,
        siteId,
        assessmentId: input.assessmentId,
      });
      if (existing.assessment)
        return jsonResponse(
          200,
          await withConditionDismissals(dynamoTable, siteId, existing),
        );
      if (err.name === "TransactionTooLarge")
        return jsonResponse(400, { error: err.message });
      return jsonResponse(409, { code: err.name, error: err.message });
    }
    if (err instanceof Error && err.name === "TransactionCanceledException") {
      const existing = await getPublishedAssessmentGuidance({
        tableName: dynamoTable,
        siteId,
        assessmentId: input.assessmentId,
      });
      if (existing.assessment)
        return jsonResponse(
          200,
          await withConditionDismissals(dynamoTable, siteId, existing),
        );
      return jsonResponse(409, {
        error: "Assessment evaluation was not stored",
      });
    }
    if (err instanceof Error && err.name === "InvalidAssessmentRevision") {
      return jsonResponse(400, { error: err.message });
    }
    throw err;
  }
};

/**
 * GET /v1/assessments/{assessmentId}/guidance
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2WithJWTAuthorizer}
 */
export const getGuidance = async (event) => {
  const { dynamoTable } = getConfig();
  const siteId = deriveSiteId(event);
  const assessmentId = event.pathParameters?.assessmentId;
  if (!assessmentId)
    return jsonResponse(400, { error: "Missing assessmentId" });

  let result;
  try {
    result = await getPublishedAssessmentGuidance({
      tableName: dynamoTable,
      siteId,
      assessmentId,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AssessmentRevisionConflict")
      return jsonResponse(409, { code: err.name, error: err.message });
    throw err;
  }
  if (!result.assessment)
    return jsonResponse(404, { error: "Assessment not found" });
  return jsonResponse(
    200,
    await withConditionDismissals(dynamoTable, siteId, result),
  );
};

/**
 * @param {Record<string, unknown>} storedAnswers
 * @param {Record<string, unknown>} submittedAnswers
 * @returns {boolean}
 */
function includesSubmittedAnswers(storedAnswers, submittedAnswers) {
  return Object.entries(submittedAnswers).every(([key, value]) =>
    Object.is(storedAnswers[key], value),
  );
}

/**
 * @param {object} opts
 * @param {string} opts.tableName
 * @param {string} opts.siteId
 * @param {string} opts.assessmentId
 * @param {string} opts.conditionId
 * @param {Record<string, unknown>} opts.answers
 * @returns {Promise<{ assessmentItem: Record<string, unknown>, conditionItem: Record<string, unknown>, taskItem: Record<string, unknown> | null, evaluation: null } | null>}
 */
async function recoverAnsweredCondition({
  tableName,
  siteId,
  assessmentId,
  conditionId,
  answers,
}) {
  const guidance = await withConditionDismissals(
    tableName,
    siteId,
    await getAssessmentGuidance({
      tableName,
      siteId,
      assessmentId,
    }),
  );
  const condition = guidance.conditions.find(
    (item) => item.conditionId === conditionId,
  );
  if (
    !guidance.assessment ||
    !condition ||
    ["needs_answer", "rejected"].includes(String(condition.status))
  ) {
    return null;
  }

  const storedAnswers =
    condition.answers &&
    typeof condition.answers === "object" &&
    !Array.isArray(condition.answers)
      ? /** @type {Record<string, unknown>} */ (condition.answers)
      : {};
  if (!includesSubmittedAnswers(storedAnswers, answers)) {
    return null;
  }

  const taskIds = Array.isArray(condition.taskIds)
    ? /** @type {unknown[]} */ (condition.taskIds)
        .filter((taskId) => typeof taskId === "string")
        .reverse()
    : [];
  const taskItem =
    taskIds
      .map((taskId) => guidance.tasks.find((task) => task.taskId === taskId))
      .find(Boolean) ??
    guidance.tasks.find((task) => task.conditionId === conditionId) ??
    null;

  return {
    assessmentItem: guidance.assessment,
    conditionItem: condition,
    taskItem: taskItem ?? null,
    evaluation: null,
  };
}

/**
 * POST /v1/assessments/{assessmentId}/conditions/{conditionId}/answers
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2WithJWTAuthorizer}
 */
export const submitConditionAnswers = async (event) => {
  const { dynamoTable } = getConfig();
  const siteId = deriveSiteId(event);
  const { assessmentId, conditionId } = event.pathParameters ?? {};
  if (!assessmentId || !conditionId) {
    return jsonResponse(400, { error: "Missing assessmentId or conditionId" });
  }

  let body;
  try {
    body = readJsonBody(event);
  } catch {
    return jsonResponse(400, { error: "Invalid JSON body" });
  }
  const answers = /** @type {{ answers?: unknown }} */ (body ?? {}).answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    return jsonResponse(400, { error: "Expected answers object" });
  }

  try {
    const result = await answerCondition({
      tableName: dynamoTable,
      siteId,
      assessmentId,
      conditionId,
      answers: /** @type {Record<string, unknown>} */ (answers),
    });
    return jsonResponse(200, result);
  } catch (err) {
    if (
      err instanceof Error &&
      ["AssessmentRevisionConflict", "ConditionDismissed"].includes(err.name)
    ) {
      return jsonResponse(409, { code: err.name, error: err.message });
    }
    if (err instanceof Error && err.name === "NotFound") {
      return jsonResponse(404, { error: "Condition not found" });
    }
    if (err instanceof Error && err.name === "TransactionCanceledException") {
      const recovered = await recoverAnsweredCondition({
        tableName: dynamoTable,
        siteId,
        assessmentId,
        conditionId,
        answers: /** @type {Record<string, unknown>} */ (answers),
      });
      if (recovered) {
        const [conditionItem, taskItem] = await withPolicyText(dynamoTable, [
          recovered.conditionItem,
          ...(recovered.taskItem ? [recovered.taskItem] : []),
        ]);
        return jsonResponse(200, {
          ...recovered,
          conditionItem,
          taskItem: taskItem ?? null,
        });
      }
      return jsonResponse(409, { error: "Condition is not awaiting answers" });
    }
    if (err instanceof Error && err.name === "CatalogUnavailable") {
      return jsonResponse(503, { error: err.message });
    }
    throw err;
  }
};

/**
 * POST /v1/tasks/{taskId}/complete
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2WithJWTAuthorizer}
 */
export const completeTask = async (event) => {
  const { dynamoTable } = getConfig();
  const siteId = deriveSiteId(event);
  const taskId = event.pathParameters?.taskId;
  if (!taskId) return jsonResponse(400, { error: "Missing taskId" });

  /** @type {unknown} */
  let body = {};
  if (event.body) {
    try {
      body = readJsonBody(event);
    } catch {
      return jsonResponse(400, { error: "Invalid JSON body" });
    }
  }
  const { completionMethod } = /** @type {{ completionMethod?: unknown }} */ (
    body ?? {}
  );

  try {
    const shared = await sharedActionTarget(dynamoTable, siteId, taskId);
    const task = await completeTaskWithAppActions({
      tableName: dynamoTable,
      siteId,
      ...shared,
      completionMethod:
        typeof completionMethod === "string" ? completionMethod : undefined,
      actorId: deriveActorId(event),
    });
    if (task.status === "completed" && task.canBeInProgress === false) {
      const [update, check] = await Promise.all([
        task.latestUpdateId
          ? readUpdateById(
              dynamoTable,
              siteId,
              String(task.taskId),
              String(task.latestUpdateId),
            )
          : null,
        readCheckHeader(dynamoTable, siteId, String(task.checkId || "")),
      ]);
      return jsonResponse(200, {
        task: {
          ...(await withPolicyText(dynamoTable, [task]))[0],
          canUploadPhotos: ["in_progress", "completed"].includes(check?.status),
        },
        resultsPending:
          update?.documentationState === "open_for_documentation" &&
          update.actorId === deriveActorId(event),
      });
    }
    return jsonResponse(200, {
      task: (await withPolicyText(dynamoTable, [task]))[0],
    });
  } catch (err) {
    if (err instanceof Error && err.name === "NotFound") {
      return jsonResponse(404, { error: "Task not found" });
    }
    if (err instanceof Error && err.name === "TaskCompletionInProgress") {
      return jsonResponse(409, {
        error: "Task completion already in progress",
      });
    }
    if (err instanceof Error && err.name === "InvalidCompletionMethod") {
      return jsonResponse(400, { error: err.message });
    }
    if (
      err instanceof Error &&
      (err.name === "TerminalConflict" ||
        err.name === "TransactionCanceledException")
    ) {
      return jsonResponse(409, { error: "Task is no longer open" });
    }
    throw err;
  }
};
