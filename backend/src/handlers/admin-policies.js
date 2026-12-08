import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import {
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import {
  getConfig,
  getDynamoTableName,
  isPolicyEditorEnabled,
} from "../config.js";
import { createAnalyzerClient } from "../analysis/analyzer-client.js";
import {
  getAnalyzerApiKey,
  getAnalyzerPublisherApiKey,
} from "../analysis/api-key.js";
import {
  normalizeTranslations,
  TRANSLATION_TARGET_LOCALES,
} from "../analysis/translations.js";
import { jsonResponse } from "../http.js";
import { adminPrincipal, supervisorOnly } from "../lib/admin-auth.js";
import {
  compilePolicy,
  isPolicyDocument,
  POLICY_LOCALES,
  policyTexts,
  validatePolicy,
} from "../analysis/guidance/policy-document.js";
import {
  exportPolicyCsv,
  importPolicyCsv,
  initialPolicyDocument,
} from "../analysis/guidance/policy-import.js";
import { activeCatalog } from "../analysis/guidance/catalog-registry.js";
import { diffCatalogs } from "../analysis/guidance/rulebase-diff.js";
import { evaluateCondition } from "../analysis/guidance/evaluator.js";
import {
  RUBRIC_ID,
  RUBRIC_VERSION,
  TRANSLATE_LIMITS,
} from "../analysis/contract.js";

import {
  POLICY_PARTITION as pk,
  policyKey as key,
  readPolicyItem,
  readActivePolicy,
  readPreparedRelease,
  readPublishedPolicyById,
  readPublishedPolicyRelease,
  requirePublishedPolicy,
  publishPreparedPolicyRelease,
} from "../analysis/guidance/policy-releases.js";

const RELEASE_PAGE_SIZE = 100;
const MAX_RELEASE_REASON_LENGTH = 1000;
const MAX_BYTES = 280000; // Below DynamoDB's 400 KB item limit, with room for metadata.
/** @param {string} sk */
const get = (sk) => readPolicyItem(getDynamoTableName(), sk);
async function currentDraft() {
  const row = await get("DRAFT");
  return row?.document ? row : undefined;
}

/** @param {unknown} value */
const fits = (value) =>
  Buffer.byteLength(JSON.stringify(value), "utf8") <= MAX_BYTES;
/** @param {unknown} error */
const conflict = (error) =>
  error instanceof Error &&
  ["ConditionalCheckFailedException", "TransactionCanceledException"].includes(
    error.name,
  );

/** Authenticate before validating request shape or touching the database.
 * @param {import('aws-lambda').APIGatewayProxyEventV2} event
 * @param {(body:Record<string,unknown>)=>Promise<any>} fn
 */
async function policyOnly(event, fn) {
  if (!isPolicyEditorEnabled())
    return jsonResponse(404, { error: "not_found" });
  return supervisorOnly(event, async (body) => {
    if (!body || typeof body !== "object" || Array.isArray(body))
      return jsonResponse(400, { error: "invalid_policy_request" });
    if (!fits(body)) return jsonResponse(413, { error: "policy_too_large" });
    return fn(body);
  });
}

/** @param {string | null} releaseId */
const policyVersion = (releaseId) =>
  releaseId ? `policy-${releaseId}` : activeCatalog().policyVersion;

/** @param {string} tableName @param {string | null} releaseId */
async function draftForRelease(tableName, releaseId) {
  if (!releaseId) return initialPolicyDocument();
  const { release } = await requirePublishedPolicy(tableName, releaseId);
  return { ...release.document, baseVersion: policyVersion(releaseId) };
}

/**
 * Numbered releases persist their display version. Older releases derive it
 * from the immutable policy they were based on.
 * @param {string} tableName
 * @param {string} baseVersion
 * @param {Awaited<ReturnType<typeof readPreparedRelease>>} [release]
 * @returns {Promise<number>}
 */
async function displayVersionNumber(tableName, baseVersion, release) {
  let version = baseVersion;
  let distance = 0;
  const visited = new Set();
  while (version.startsWith("policy-")) {
    if (visited.has(version))
      throw new Error("Policy version ancestry is circular");
    visited.add(version);
    const row =
      release ??
      (await readPreparedRelease(tableName, version.slice("policy-".length)));
    if (!row) throw new Error("Policy version ancestry is unavailable");
    if (row.versionNumber) return row.versionNumber + distance;
    version = row.document.baseVersion;
    release = undefined;
    distance++;
  }
  const bundled = /^actions-escalations-v(\d+)$/.exec(version);
  if (!bundled) throw new Error("Bundled policy version is unavailable");
  return Number(bundled[1]) + distance;
}

/** @param {string} tableName */
async function readReleaseHistory(tableName) {
  // Existing sort keys use UUIDs. Read all metadata pages before ordering
  // by creation time so newer records cannot disappear beyond a DynamoDB page.
  /** @type {Record<string, any>[]} */
  const history = [];
  /** @type {import("@aws-sdk/lib-dynamodb").QueryCommandInput["ExclusiveStartKey"]} */
  let startKey;
  do {
    const result = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: { ":pk": pk, ":prefix": "RELEASE#" },
        ProjectionExpression:
          "releaseId, createdAt, createdBy, reason, digest, baseVersion, versionNumber, #status",
        ExpressionAttributeNames: { "#status": "status" },
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    );
    history.push(...(result?.Items ?? []));
    startKey = result?.LastEvaluatedKey;
  } while (startKey);
  return history;
}

/** @param {string} tableName @param {number} liveVersion */
async function nextReleaseVersion(tableName, liveVersion) {
  const sequence = await readPolicyItem(tableName, "RELEASE_SEQUENCE");
  if (sequence)
    return {
      previous: sequence.versionNumber,
      versionNumber: Math.max(sequence.versionNumber, liveVersion) + 1,
    };
  // Seed once from all existing releases, including releases prepared before
  // numbering was persisted, and keep allocation independent of rollback.
  let latest = liveVersion;
  for (const release of await readReleaseHistory(tableName)) {
    const version =
      release.versionNumber ??
      (await displayVersionNumber(tableName, release.baseVersion)) + 1;
    latest = Math.max(latest, version);
  }
  return { previous: undefined, versionNumber: latest + 1 };
}

/** Build the exact DynamoDB item used for preparation and the size preview.
 * @param {import("../analysis/guidance/policy-document.js").PolicyDocument} document
 * @param {{releaseId: string, now: string, reason: string, actor: string, revision: number, versionNumber: number}} metadata
 */
function releasePackage(
  document,
  { releaseId, now, reason, actor, revision, versionNumber },
) {
  return {
    ...key(`RELEASE#${releaseId}`),
    type: "policyRelease",
    releaseId,
    document,
    catalog: compilePolicy(document, `policy-${releaseId}`),
    analyzerBase: { id: RUBRIC_ID, version: RUBRIC_VERSION },
    activationPrerequisites: [
      "publish_analyzer_rubric",
      "verify_category_contract",
    ],
    digest: createHash("sha256").update(JSON.stringify(document)).digest("hex"),
    baseVersion: document.baseVersion,
    reason,
    createdAt: now,
    createdBy: actor,
    status: "prepared",
    sourceDraftRevision: revision,
    versionNumber,
    activationAvailable: true,
  };
}

/** @param {import("aws-lambda").APIGatewayProxyEventV2} event */
const releaseActor = (event) =>
  adminPrincipal(event).subject || adminPrincipal(event).username;

/** Draft preview is lazy and read-only until explicitly saved. @type {import('aws-lambda').APIGatewayProxyHandlerV2} */
export const getPolicyDraft = (event) =>
  policyOnly(event, async () => {
    const draft = await currentDraft();
    const tableName = getDynamoTableName();
    const active = await readActivePolicy(tableName);
    const published = active.releaseId
      ? await requirePublishedPolicy(tableName, active.releaseId)
      : undefined;
    const liveDocument = published
      ? {
          ...published.release.document,
          baseVersion: policyVersion(active.releaseId),
        }
      : initialPolicyDocument();
    const activeVersion = policyVersion(active.releaseId);
    const liveVersionNumber = await displayVersionNumber(
      tableName,
      activeVersion,
      published?.release,
    );
    const prepared = draft?.lastReleaseId
      ? await get(`RELEASE#${draft.lastReleaseId}`)
      : undefined;
    const draftVersionNumber =
      prepared?.sourceDraftRevision === draft?.revision &&
      prepared?.versionNumber
        ? prepared.versionNumber
        : (await nextReleaseVersion(tableName, liveVersionNumber))
            .versionNumber;
    return jsonResponse(200, {
      live: {
        document: liveDocument,
        versionNumber: liveVersionNumber,
        publishedAt: active.activatedAt,
        reason: published?.release.reason,
      },
      draft: draft ?? { revision: 0, document: liveDocument },
      draftVersionNumber,
      draftDiffersFromLive: Boolean(
        draft && !isDeepStrictEqual(draft.document, liveDocument),
      ),
      active,
      activeVersion,
      analyzer: active.releaseId
        ? { id: RUBRIC_ID, version: `release-${active.releaseId}` }
        : { id: RUBRIC_ID, version: RUBRIC_VERSION },
      activationAvailable: true,
    });
  });

/** @type {import('aws-lambda').APIGatewayProxyHandlerV2} */
export const savePolicyDraft = (event) =>
  policyOnly(event, async (body) => {
    if (
      !isPolicyDocument(body.document) ||
      !Number.isInteger(body.revision) ||
      Number(body.revision) < 0
    )
      return jsonResponse(400, { error: "invalid_policy_document" });
    if (!fits(body.document))
      return jsonResponse(413, { error: "policy_too_large" });
    const prior = await currentDraft();
    if (!prior || prior.revision !== body.revision)
      return jsonResponse(409, { error: "policy_revision_conflict" });
    if (prior.document.baseVersion !== body.document.baseVersion)
      return jsonResponse(409, { error: "policy_base_changed" });
    // Anchor aliases to the immutable base, since autosave persists partial names.
    const document = structuredClone(body.document);
    const baseline = await draftForRelease(
      getDynamoTableName(),
      document.baseVersion.startsWith("policy-")
        ? document.baseVersion.slice("policy-".length)
        : null,
    );
    const baseCategories = new Map(baseline.categories.map((c) => [c.id, c]));
    for (const category of document.categories) {
      const oldName = baseCategories.get(category.id)?.name.trim();
      if (!oldName) continue;
      if (oldName === category.name.trim()) {
        category.aliases = category.aliases.filter(
          (alias) => alias.trim() !== oldName,
        );
      } else if (!category.aliases.some((alias) => alias.trim() === oldName)) {
        category.aliases.push(oldName);
      }
    }
    if (!isPolicyDocument(document))
      return jsonResponse(400, { error: "invalid_policy_document" });
    // Changed source text invalidates its translations, even if a caller accidentally resubmits them.
    if (prior?.document) {
      const before = policyTexts(prior.document),
        after = policyTexts(document);
      for (const [locale, values] of Object.entries(document.translations))
        for (const field of Object.keys(values))
          if (
            before[field] !== after[field] &&
            values[field] === prior.document.translations[locale]?.[field]
          )
            delete values[field];
    }
    // If a source returns to the published text, its reviewed translation
    // remains valid even after an intermediate autosave discarded it.
    const baseTexts = policyTexts(baseline);
    const nextTexts = policyTexts(document);
    for (const [locale, values] of Object.entries(baseline.translations)) {
      for (const [field, value] of Object.entries(values)) {
        if (baseTexts[field] && baseTexts[field] === nextTexts[field])
          (document.translations[locale] ??= {})[field] ??= value;
      }
    }
    const reviewed =
      prior &&
      prior.reviewedRevision === prior.revision &&
      isDeepStrictEqual(policyTexts(prior.document), policyTexts(document)) &&
      isDeepStrictEqual(prior.document.translations, document.translations);
    const draft = {
      ...key("DRAFT"),
      type: "policyDraft",
      revision: Number(body.revision) + 1,
      ...(reviewed ? { reviewedRevision: Number(body.revision) + 1 } : {}),
      document,
      updatedAt: new Date().toISOString(),
      updatedBy:
        adminPrincipal(event).subject || adminPrincipal(event).username,
    };
    if (!fits(draft)) return jsonResponse(413, { error: "policy_too_large" });
    try {
      await ddb.send(
        new PutCommand({
          TableName: getDynamoTableName(),
          Item: draft,
          ConditionExpression: "revision = :revision",
          ExpressionAttributeValues: { ":revision": body.revision },
        }),
      );
      return jsonResponse(200, { draft });
    } catch (error) {
      if (conflict(error))
        return jsonResponse(409, { error: "policy_revision_conflict" });
      throw error;
    }
  });

/** @param {string} tableName @param {number} revision */
function activePolicyGuard(tableName, revision) {
  return {
    TableName: tableName,
    Key: key("ACTIVE"),
    ConditionExpression: revision
      ? "revision = :revision"
      : "attribute_not_exists(sk)",
    ...(revision
      ? { ExpressionAttributeValues: { ":revision": revision } }
      : {}),
  };
}

/** Open the existing shared draft or create a copy of the live policy.
 * @type {import('aws-lambda').APIGatewayProxyHandlerV2}
 */
export const startPolicyDraft = (event) =>
  policyOnly(event, async () => {
    const existing = await get("DRAFT");
    if (existing?.document) return jsonResponse(200, { draft: existing });
    const tableName = getDynamoTableName();
    const active = await readActivePolicy(tableName);
    const revision = (existing?.revision ?? 0) + 1;
    const draft = {
      ...key("DRAFT"),
      type: "policyDraft",
      revision,
      ...(active.releaseId ? { reviewedRevision: revision } : {}),
      document: await draftForRelease(tableName, active.releaseId),
      updatedAt: new Date().toISOString(),
      updatedBy:
        adminPrincipal(event).subject || adminPrincipal(event).username,
    };
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            { ConditionCheck: activePolicyGuard(tableName, active.revision) },
            {
              Put: {
                TableName: tableName,
                Item: draft,
                ConditionExpression: existing
                  ? "revision = :revision"
                  : "attribute_not_exists(sk)",
                ...(existing
                  ? {
                      ExpressionAttributeValues: {
                        ":revision": existing.revision,
                      },
                    }
                  : {}),
              },
            },
          ],
        }),
      );
      return jsonResponse(201, { draft });
    } catch (error) {
      if (!conflict(error)) throw error;
      const winner = await currentDraft();
      return winner
        ? jsonResponse(200, { draft: winner })
        : jsonResponse(409, { error: "policy_base_changed" });
    }
  });

/** Delete the shared draft and retain its revision so old editors cannot
 * accidentally save over a successor draft.
 * @type {import('aws-lambda').APIGatewayProxyHandlerV2}
 */
export const deletePolicyDraft = (event) =>
  policyOnly(event, async (body) => {
    const draft = await currentDraft();
    if (!draft || draft.revision !== body.revision)
      return jsonResponse(409, { error: "policy_revision_conflict" });
    try {
      await ddb.send(
        new PutCommand({
          TableName: getDynamoTableName(),
          Item: {
            ...key("DRAFT"),
            type: "deletedPolicyDraft",
            revision: draft.revision + 1,
          },
          ConditionExpression: "revision = :revision",
          ExpressionAttributeValues: { ":revision": draft.revision },
        }),
      );
    } catch (error) {
      if (conflict(error))
        return jsonResponse(409, { error: "policy_revision_conflict" });
      throw error;
    }
    return jsonResponse(200, { deleted: true });
  });

/** @param {string} tableName @param {number} revision @param {number} activeRevision
 * @param {"reviewedRevision" | "validatedRevision"} field
 */
async function markDraft(tableName, revision, activeRevision, field) {
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        { ConditionCheck: activePolicyGuard(tableName, activeRevision) },
        {
          Update: {
            TableName: tableName,
            Key: key("DRAFT"),
            UpdateExpression: "SET #field = :revision",
            ConditionExpression:
              field === "validatedRevision"
                ? "revision = :revision AND reviewedRevision = :revision"
                : "revision = :revision",
            ExpressionAttributeNames: { "#field": field },
            ExpressionAttributeValues: { ":revision": revision },
          },
        },
      ],
    }),
  );
}

/** @type {import('aws-lambda').APIGatewayProxyHandlerV2} */
export const reviewPolicyTranslations = (event) =>
  policyOnly(event, async (body) => {
    const draft = await currentDraft();
    if (!draft || draft.revision !== body.revision)
      return jsonResponse(409, { error: "policy_revision_conflict" });
    const tableName = getDynamoTableName();
    const active = await readActivePolicy(tableName);
    if (draft.document.baseVersion !== policyVersion(active.releaseId))
      return jsonResponse(409, { error: "policy_base_changed" });
    const fields = Object.entries(policyTexts(draft.document));
    if (
      POLICY_LOCALES.some((locale) =>
        fields.some(
          ([field, value]) =>
            value.trim() &&
            !draft.document.translations[locale]?.[field]?.trim(),
        ),
      )
    )
      return jsonResponse(422, { error: "policy_translations_incomplete" });
    try {
      await markDraft(
        tableName,
        draft.revision,
        active.revision,
        "reviewedRevision",
      );
    } catch (error) {
      if (conflict(error))
        return jsonResponse(409, { error: "policy_revision_conflict" });
      throw error;
    }
    return jsonResponse(200, { reviewedRevision: draft.revision });
  });

/** Replace an obsolete draft with the currently live source.
 * @type {import('aws-lambda').APIGatewayProxyHandlerV2}
 */
export const resetPolicyDraft = (event) =>
  policyOnly(event, async (body) => {
    const tableName = getDynamoTableName();
    const active = await readActivePolicy(tableName);
    const current = await currentDraft();
    if (
      !current ||
      current.revision !== body.revision ||
      active.revision !== body.activeRevision ||
      current.document.baseVersion === policyVersion(active.releaseId)
    ) {
      return jsonResponse(409, { error: "policy_revision_conflict" });
    }
    const draft = {
      ...key("DRAFT"),
      type: "policyDraft",
      revision: current.revision + 1,
      ...(active.releaseId ? { reviewedRevision: current.revision + 1 } : {}),
      document: await draftForRelease(tableName, active.releaseId),
      updatedAt: new Date().toISOString(),
      updatedBy:
        adminPrincipal(event).subject || adminPrincipal(event).username,
    };
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: tableName,
                Key: key("ACTIVE"),
                ConditionExpression: active.revision
                  ? "revision = :revision"
                  : "attribute_not_exists(sk)",
                ...(active.revision
                  ? {
                      ExpressionAttributeValues: {
                        ":revision": active.revision,
                      },
                    }
                  : {}),
              },
            },
            {
              Put: {
                TableName: tableName,
                Item: draft,
                ConditionExpression: "revision = :revision",
                ExpressionAttributeValues: { ":revision": current.revision },
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (conflict(error))
        return jsonResponse(409, { error: "policy_revision_conflict" });
      throw error;
    }
    return jsonResponse(200, { draft });
  });

/** @type {import('aws-lambda').APIGatewayProxyHandlerV2} */
export const validatePolicyDraft = (event) =>
  policyOnly(event, async (body) => {
    const tableName = getDynamoTableName();
    const saved = body.revision !== undefined;
    const draft = saved ? await currentDraft() : undefined;
    const active = saved ? await readActivePolicy(tableName) : undefined;
    if (saved && (!draft || draft.revision !== body.revision))
      return jsonResponse(409, { error: "policy_revision_conflict" });
    if (saved && draft?.reviewedRevision !== body.revision)
      return jsonResponse(409, { error: "policy_translations_incomplete" });
    const document = draft?.document ?? body.document;
    if (!isPolicyDocument(document))
      return jsonResponse(400, { error: "invalid_policy_document" });
    if (!fits(document))
      return jsonResponse(413, { error: "policy_too_large" });
    if (active && document.baseVersion !== policyVersion(active.releaseId))
      return jsonResponse(409, { error: "policy_base_changed" });
    const publishedBase = document.baseVersion.startsWith("policy-")
      ? await readPublishedPolicyRelease(
          getDynamoTableName(),
          document.baseVersion,
        )
      : undefined;
    const baseline = publishedBase?.release.document ?? initialPolicyDocument();
    const report = validatePolicy(document, {
      translations: saved || body.translations === true,
    });
    if (draft && report.valid) {
      const prepared = draft.lastReleaseId
        ? await get(`RELEASE#${draft.lastReleaseId}`)
        : undefined;
      // The reason is entered after validation. Reserve its maximum encoded size.
      const candidate =
        prepared?.sourceDraftRevision === draft.revision
          ? prepared
          : releasePackage(document, {
              releaseId: "00000000-0000-4000-8000-000000000000",
              now: new Date().toISOString(),
              reason: "\u0000".repeat(MAX_RELEASE_REASON_LENGTH),
              actor: releaseActor(event),
              revision: draft.revision,
              versionNumber: Number.MAX_SAFE_INTEGER,
            });
      if (!fits(candidate)) {
        report.valid = false;
        report.issues.push({ code: "releaseTooLarge", path: "release" });
      }
    }
    if (active && draft && report.valid) {
      try {
        await markDraft(
          tableName,
          draft.revision,
          active.revision,
          "validatedRevision",
        );
      } catch (error) {
        if (conflict(error))
          return jsonResponse(409, { error: "policy_revision_conflict" });
        throw error;
      }
    }
    return jsonResponse(200, {
      ...report,
      ...(saved && report.valid ? { validatedRevision: draft?.revision } : {}),
      diff: diffCatalogs(compilePolicy(baseline), compilePolicy(document)),
      categoryChanges: document.categories.flatMap((category) => {
        const prior = baseline.categories.find((c) => c.id === category.id);
        return Object.entries(category)
          .filter(
            ([field, value]) =>
              field !== "id" &&
              JSON.stringify(
                prior?.[
                  /** @type {keyof import('../analysis/guidance/policy-document.js').PolicyCategory} */ (
                    field
                  )
                ],
              ) !== JSON.stringify(value),
          )
          .map(([field, after]) => ({
            categoryId: category.id,
            category: category.name,
            field,
            before:
              prior?.[
                /** @type {keyof import('../analysis/guidance/policy-document.js').PolicyCategory} */ (
                  field
                )
              ] ?? null,
            after,
          }));
      }),
      translationChanges: Object.fromEntries(
        POLICY_LOCALES.map((locale) => {
          const before = baseline.translations[locale] ?? {};
          const after = document.translations[locale] ?? {};
          return [
            locale,
            [
              ...new Set([...Object.keys(before), ...Object.keys(after)]),
            ].filter((field) => before[field] !== after[field]).length,
          ];
        }),
      ),
      removedCategories: baseline.categories
        .filter((c) => !document.categories.some((next) => next.id === c.id))
        .map((c) => c.name),
    });
  });

/** @type {import('aws-lambda').APIGatewayProxyHandlerV2} */
export const previewPolicyScenario = (event) =>
  policyOnly(event, async (body) => {
    if (!isPolicyDocument(body.document) || !fits(body.document))
      return jsonResponse(400, { error: "invalid_policy_document" });
    const validation = validatePolicy(body.document);
    // Structural errors prevent compilation; overlaps and gaps are exactly what preview helps inspect.
    if (
      validation.issues.some(
        (i) =>
          ![
            "coverageGap",
            "overlap",
            "unreachable",
            "tooManyQuestions",
          ].includes(i.code),
      )
    )
      return jsonResponse(422, { error: "policy_invalid", report: validation });
    const scenario = /** @type {Record<string,any>} */ (body.scenario ?? {});
    if (
      !Number.isInteger(scenario.severity) ||
      scenario.severity < 0 ||
      scenario.severity > 5 ||
      typeof scenario.category !== "string" ||
      typeof scenario.reportedAt !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(
        scenario.reportedAt,
      ) ||
      !Number.isFinite(Date.parse(scenario.reportedAt)) ||
      !scenario.answers ||
      typeof scenario.answers !== "object" ||
      Array.isArray(scenario.answers) ||
      Object.values(scenario.answers).some((v) => typeof v !== "boolean")
    )
      return jsonResponse(400, { error: "invalid_policy_scenario" });
    const publishedBase = body.document.baseVersion.startsWith("policy-")
      ? await readPublishedPolicyRelease(
          getDynamoTableName(),
          body.document.baseVersion,
        )
      : undefined;
    const baseline = publishedBase?.release.document ?? initialPolicyDocument();
    const category = body.document.categories.find(
      (c) => c.name === scenario.category,
    );
    return jsonResponse(200, {
      previous: evaluateCondition({
        condition: {
          category:
            baseline.categories.find((c) => c.id === category?.id)?.name ??
            scenario.category,
          severity: scenario.severity,
        },
        answers: scenario.answers,
        reportedAt: scenario.reportedAt,
        catalog: compilePolicy(baseline),
      }),
      result: evaluateCondition({
        condition: { category: scenario.category, severity: scenario.severity },
        answers: scenario.answers,
        reportedAt: scenario.reportedAt,
        catalog: compilePolicy(body.document),
      }),
    });
  });

/** CSV migration returns a draft preview; it never writes or activates a policy. @type {import('aws-lambda').APIGatewayProxyHandlerV2} */
export const importPolicyDraft = (event) =>
  policyOnly(event, async (body) => {
    if (
      typeof body.categoriesCsv !== "string" ||
      typeof body.rulesCsv !== "string" ||
      !fits(body)
    )
      return jsonResponse(400, { error: "invalid_policy_import" });
    try {
      const document = importPolicyCsv(body.categoriesCsv, body.rulesCsv);
      if (!isPolicyDocument(document) || !fits(document))
        return jsonResponse(400, { error: "invalid_policy_document" });
      return jsonResponse(200, { document, report: validatePolicy(document) });
    } catch {
      return jsonResponse(400, { error: "invalid_policy_import" });
    }
  });

/** Generate preview-only translations for one bounded batch.
 * @type {import('aws-lambda').APIGatewayProxyHandlerV2}
 */
export const suggestPolicyTranslations = (event) =>
  policyOnly(event, async ({ locale, texts }) => {
    if (
      typeof locale !== "string" ||
      !TRANSLATION_TARGET_LOCALES.includes(locale) ||
      !Array.isArray(texts) ||
      texts.length < 1 ||
      texts.length > TRANSLATE_LIMITS.maxItems ||
      !texts.every(
        (value) =>
          typeof value === "string" &&
          value.trim() &&
          [...value].length <= TRANSLATE_LIMITS.maxDescriptionLength,
      )
    )
      return jsonResponse(400, { error: "invalid_policy_translation_request" });

    const config = getConfig();
    if (!config.analyzerBaseUrl)
      return jsonResponse(503, { error: "policy_translation_unavailable" });

    const items = texts.map((value, index) => {
      const characters = [...value];
      return {
        id: String(index),
        user_friendly_label: characters
          .slice(0, TRANSLATE_LIMITS.maxLabelLength)
          .join(""),
        // The analyzer requires both fields to be nonempty.
        description: value,
      };
    });
    try {
      const client = createAnalyzerClient({
        baseUrl: config.analyzerBaseUrl,
        apiKey: await getAnalyzerApiKey(config),
        totalBudgetMs: 24000,
        maxRetries: 0,
      });
      const result = await client.translate({
        items,
        languages: [locale],
        appId: RUBRIC_ID,
        requestId: randomUUID(),
      });
      const translated = new Map(
        (result.items ?? []).map((item) => [
          item.id,
          normalizeTranslations(item.translations)?.[locale],
        ]),
      );
      return jsonResponse(200, {
        suggestions: items.map(({ id, user_friendly_label, description }) => {
          const value = translated.get(id);
          const suggestion =
            user_friendly_label === description
              ? (value?.user_friendly_label ?? value?.description)
              : value?.description;
          return suggestion && suggestion.length <= 8000 ? suggestion : null;
        }),
      });
    } catch {
      return jsonResponse(502, { error: "policy_translation_unavailable" });
    }
  });

/** Create an immutable, validated release package. Deliberately no activation pointer.
 * @type {import('aws-lambda').APIGatewayProxyHandlerV2}
 */
export const createPolicyRelease = (event) =>
  policyOnly(event, async (body) => {
    if (
      !Number.isInteger(body.revision) ||
      typeof body.reason !== "string" ||
      !body.reason.trim() ||
      body.reason.length > MAX_RELEASE_REASON_LENGTH
    )
      return jsonResponse(400, { error: "policy_reason_required" });
    const draft = await currentDraft();
    if (!draft || draft.revision !== body.revision)
      return jsonResponse(409, { error: "policy_revision_conflict" });
    const report = validatePolicy(draft.document, { translations: true });
    if (!report.valid)
      return jsonResponse(422, { error: "policy_invalid", report });
    // A release must be based on the currently deployed app policy. Human updates are
    // never overwritten by a draft opened before a deployment.
    const active = await readActivePolicy(getDynamoTableName());
    if (draft.document.baseVersion !== policyVersion(active.releaseId))
      return jsonResponse(409, { error: "policy_base_changed" });
    if (
      draft.validatedRevision !== draft.revision ||
      draft.reviewedRevision !== draft.revision
    )
      return jsonResponse(409, { error: "policy_validation_required" });
    const live = await draftForRelease(getDynamoTableName(), active.releaseId);
    if (isDeepStrictEqual(draft.document, live))
      return jsonResponse(409, { error: "policy_no_changes" });
    if (draft.lastReleaseId) {
      const prepared = await get(`RELEASE#${draft.lastReleaseId}`);
      if (prepared && prepared.sourceDraftRevision === draft.revision)
        return jsonResponse(200, {
          release: { releaseId: prepared.releaseId },
          revision: draft.revision,
        });
    }
    const tableName = getDynamoTableName();
    const { previous, versionNumber } = await nextReleaseVersion(
      tableName,
      await displayVersionNumber(tableName, draft.document.baseVersion),
    );
    const releaseId = randomUUID();
    const release = releasePackage(draft.document, {
      releaseId,
      now: new Date().toISOString(),
      reason: body.reason.trim(),
      actor: releaseActor(event),
      revision: draft.revision,
      versionNumber,
    });
    if (!fits(release)) return jsonResponse(413, { error: "policy_too_large" });
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: getDynamoTableName(),
                Item: release,
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Update: {
                TableName: getDynamoTableName(),
                Key: key("DRAFT"),
                UpdateExpression: "SET lastReleaseId = :id",
                ConditionExpression:
                  "revision = :revision AND validatedRevision = :revision AND " +
                  (draft.lastReleaseId
                    ? "lastReleaseId = :previous"
                    : "attribute_not_exists(lastReleaseId)"),
                ExpressionAttributeValues: {
                  ":id": releaseId,
                  ":revision": draft.revision,
                  ...(draft.lastReleaseId
                    ? { ":previous": draft.lastReleaseId }
                    : {}),
                },
              },
            },
            {
              Put: {
                TableName: tableName,
                Item: { ...key("RELEASE_SEQUENCE"), versionNumber },
                ConditionExpression:
                  previous === undefined
                    ? "attribute_not_exists(sk)"
                    : "versionNumber = :previous",
                ...(previous === undefined
                  ? {}
                  : { ExpressionAttributeValues: { ":previous": previous } }),
              },
            },
          ],
        }),
      );
      return jsonResponse(201, {
        release: {
          ...release,
          document: undefined,
          catalog: undefined,
        },
        revision: draft.revision,
      });
    } catch (error) {
      if (conflict(error))
        return jsonResponse(409, { error: "policy_revision_conflict" });
      throw error;
    }
  });

/** @type {import('aws-lambda').APIGatewayProxyHandlerV2} */
export const listPolicyReleases = (event) =>
  policyOnly(event, async () => {
    const cursor = event.queryStringParameters?.cursor;
    if (cursor !== undefined && !/^[0-9a-f-]{36}$/.test(cursor))
      return jsonResponse(400, { error: "invalid_policy_release_cursor" });

    const history = await readReleaseHistory(getDynamoTableName());
    history.sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) ||
        b.releaseId.localeCompare(a.releaseId),
    );
    const start = cursor
      ? history.findIndex((release) => release.releaseId === cursor) + 1
      : 0;
    if (cursor && start === 0)
      return jsonResponse(400, { error: "invalid_policy_release_cursor" });

    const releases = history.slice(start, start + RELEASE_PAGE_SIZE);
    const nextCursor =
      start + releases.length < history.length
        ? (releases.at(-1)?.releaseId ?? null)
        : null;
    const tableName = getDynamoTableName();
    const active = await readActivePolicy(tableName);
    const rows = active.revision
      ? await Promise.all(
          releases.map(async (release) => {
            const publication = await readPolicyItem(
              tableName,
              `LIVE#${release.releaseId}`,
            );
            return {
              ...release,
              status:
                release.releaseId === active.releaseId
                  ? "active"
                  : publication
                    ? "published"
                    : "prepared",
            };
          }),
        )
      : releases;
    return jsonResponse(200, {
      releases: rows,
      nextCursor,
      truncated: !!nextCursor,
    });
  });

/** @type {import('aws-lambda').APIGatewayProxyHandlerV2} */
export const getPolicyRelease = (event) =>
  policyOnly(event, async () => {
    const id = event.pathParameters?.releaseId ?? "";
    if (id === "bundled") {
      const document = initialPolicyDocument();
      const versionNumber = await displayVersionNumber(
        getDynamoTableName(),
        document.baseVersion,
      );
      return jsonResponse(200, { package: { document, versionNumber } });
    }
    if (!/^[0-9a-f-]{36}$/.test(id))
      return jsonResponse(400, { error: "invalid_policy_release" });
    const release = await get(`RELEASE#${id}`);
    if (!release) return jsonResponse(404, { error: "not_found" });
    const csv =
      typeof release.categoriesCsv === "string" &&
      typeof release.rulesCsv === "string"
        ? { categoriesCsv: release.categoriesCsv, rulesCsv: release.rulesCsv }
        : exportPolicyCsv(release.document);
    return jsonResponse(200, {
      release,
      package: {
        schemaVersion: 1,
        releaseId: id,
        versionNumber: release.versionNumber,
        digest: release.digest,
        activationAvailable: true,
        activationPrerequisites: release.activationPrerequisites,
        analyzerBase: release.analyzerBase,
        document: release.document,
        catalog: release.catalog,
        ...csv,
      },
    });
  });

/** @param {import('aws-lambda').APIGatewayProxyEventV2} event
 * @param {"publish" | "rollback"} action
 */
function changeActivePolicy(event, action) {
  return policyOnly(event, async (body) => {
    const { releaseId, revision } = body;
    if (
      !Number.isSafeInteger(revision) ||
      Number(revision) < 0 ||
      !(
        typeof releaseId === "string" ||
        (action === "rollback" && releaseId === null)
      )
    ) {
      return jsonResponse(400, { error: "invalid_policy_activation" });
    }
    const tableName = getDynamoTableName();
    const current = await readActivePolicy(tableName);
    if (current.revision !== revision)
      return jsonResponse(409, { error: "policy_activation_conflict" });
    if (current.releaseId === releaseId)
      return jsonResponse(200, {
        active: current,
        activeVersion: policyVersion(current.releaseId),
      });

    let nextDocument;
    let expectedDraftRevision;
    if (typeof releaseId === "string") {
      const prepared = await readPreparedRelease(tableName, releaseId);
      if (!prepared) return jsonResponse(404, { error: "not_found" });
      if (action === "publish") {
        expectedDraftRevision = prepared.sourceDraftRevision;
        if (expectedDraftRevision !== undefined) {
          const draft = await currentDraft();
          if (
            draft?.revision !== expectedDraftRevision ||
            draft.lastReleaseId !== releaseId ||
            draft.validatedRevision !== expectedDraftRevision ||
            draft.reviewedRevision !== expectedDraftRevision
          )
            return jsonResponse(409, { error: "policy_revision_conflict" });
        }
        const report = validatePolicy(prepared.document, {
          translations: true,
        });
        if (!report.valid)
          return jsonResponse(422, { error: "policy_invalid", report });
        if (prepared.document.baseVersion !== policyVersion(current.releaseId))
          return jsonResponse(409, { error: "policy_base_changed" });
        try {
          const config = getConfig();
          const analyzer = createAnalyzerClient({
            baseUrl: config.analyzerBaseUrl ?? "",
            apiKey: await getAnalyzerApiKey(config),
            publisherApiKey: await getAnalyzerPublisherApiKey(config),
            requestTimeoutMs: 4000,
            totalBudgetMs: 6000,
          });
          await publishPreparedPolicyRelease({
            tableName,
            releaseId,
            analyzer,
          });
        } catch (error) {
          console.warn("Policy rubric publication failed", {
            releaseId,
            error: error instanceof Error ? error.name : "UnknownError",
          });
          return jsonResponse(502, { error: "policy_publication_failed" });
        }
      } else if (
        !(await get(`LIVE#${releaseId}`)) ||
        !(await readPublishedPolicyById(tableName, releaseId))
      ) {
        return jsonResponse(409, { error: "policy_release_unpublished" });
      }
      nextDocument = {
        ...prepared.document,
        baseVersion: policyVersion(releaseId),
      };
    } else {
      nextDocument = initialPolicyDocument();
    }
    const active = {
      releaseId,
      revision: current.revision + 1,
      activatedAt: new Date().toISOString(),
    };
    const actor =
      adminPrincipal(event).subject || adminPrincipal(event).username;
    const now = new Date().toISOString();
    /** @type {NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>} */
    const writes = [
      {
        Put: {
          TableName: tableName,
          Item: { ...key("ACTIVE"), ...active },
          ConditionExpression: current.revision
            ? "revision = :revision"
            : "attribute_not_exists(sk)",
          ...(current.revision
            ? { ExpressionAttributeValues: { ":revision": current.revision } }
            : {}),
        },
      },
      {
        Put: {
          TableName: tableName,
          Item: {
            ...key(`ACTIVATION#${active.revision}`),
            ...active,
            action,
            previousReleaseId: current.releaseId,
            actor,
            occurredAt: now,
          },
          ConditionExpression: "attribute_not_exists(sk)",
        },
      },
    ];
    if (releaseId)
      writes.push({
        Put: {
          TableName: tableName,
          Item: { ...key(`LIVE#${releaseId}`), releaseId },
        },
      });
    const draft = await currentDraft();
    if (
      expectedDraftRevision !== undefined &&
      draft?.revision !== expectedDraftRevision
    )
      return jsonResponse(409, { error: "policy_revision_conflict" });
    if (draft) {
      const baseline =
        action === "publish"
          ? { ...nextDocument, baseVersion: policyVersion(current.releaseId) }
          : await draftForRelease(tableName, current.releaseId);
      if (
        expectedDraftRevision !== undefined ||
        isDeepStrictEqual(draft.document, baseline)
      ) {
        writes.push({
          Update: {
            TableName: tableName,
            Key: key("DRAFT"),
            UpdateExpression:
              "SET document = :document, revision = :next, updatedAt = :now, updatedBy = :actor" +
              (releaseId
                ? ", reviewedRevision = :next REMOVE lastReleaseId, validatedRevision"
                : " REMOVE lastReleaseId, reviewedRevision, validatedRevision"),
            ConditionExpression: "revision = :revision",
            ExpressionAttributeValues: {
              ":document": nextDocument,
              ":next": draft.revision + 1,
              ":revision": draft.revision,
              ":now": now,
              ":actor": actor,
            },
          },
        });
      }
    }
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: writes }));
    } catch (error) {
      if (conflict(error))
        return jsonResponse(409, { error: "policy_activation_conflict" });
      throw error;
    }
    return jsonResponse(200, {
      active,
      activeVersion: policyVersion(releaseId),
    });
  });
}

/** @type {import('aws-lambda').APIGatewayProxyHandlerV2} */
export const publishPolicyRelease = (event) =>
  changeActivePolicy(event, "publish");
/** @type {import('aws-lambda').APIGatewayProxyHandlerV2} */
export const rollbackPolicyRelease = (event) =>
  changeActivePolicy(event, "rollback");
