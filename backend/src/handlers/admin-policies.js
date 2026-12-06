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
const MAX_BYTES = 280000; // Below DynamoDB's 400 KB item limit, with room for metadata.
/** @param {string} sk */
const get = (sk) => readPolicyItem(getDynamoTableName(), sk);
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

/** Draft preview is lazy and read-only until explicitly saved. @type {import('aws-lambda').APIGatewayProxyHandlerV2} */
export const getPolicyDraft = (event) =>
  policyOnly(event, async () => {
    const draft = await get("DRAFT");
    const tableName = getDynamoTableName();
    const active = await readActivePolicy(tableName);
    return jsonResponse(200, {
      draft: draft ?? {
        revision: 0,
        document: await draftForRelease(tableName, active.releaseId),
      },
      active,
      activeVersion: policyVersion(active.releaseId),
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
    const prior = await get("DRAFT");
    if ((prior?.revision ?? 0) !== body.revision)
      return jsonResponse(409, { error: "policy_revision_conflict" });
    // IDs are stable within a draft lineage; a rename retains the old analyzer name.
    const document = structuredClone(body.document);
    const baseline =
      /** @type {import("../analysis/guidance/policy-document.js").PolicyDocument} */ (
        prior?.document ?? initialPolicyDocument()
      );
    for (const category of document.categories) {
      const previous = baseline.categories.find((c) => c.id === category.id);
      if (
        previous?.name.trim() &&
        previous.name !== category.name &&
        !category.aliases.includes(previous.name)
      )
        category.aliases.push(previous.name);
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
    const draft = {
      ...key("DRAFT"),
      type: "policyDraft",
      revision: Number(body.revision) + 1,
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
          ConditionExpression: prior
            ? "revision = :revision"
            : "attribute_not_exists(pk)",
          ...(prior
            ? { ExpressionAttributeValues: { ":revision": body.revision } }
            : {}),
        }),
      );
      return jsonResponse(200, { draft });
    } catch (error) {
      if (conflict(error))
        return jsonResponse(409, { error: "policy_revision_conflict" });
      throw error;
    }
  });

/** Replace an obsolete draft with the currently live source.
 * @type {import('aws-lambda').APIGatewayProxyHandlerV2}
 */
export const resetPolicyDraft = (event) =>
  policyOnly(event, async (body) => {
    const tableName = getDynamoTableName();
    const active = await readActivePolicy(tableName);
    const current = await get("DRAFT");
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
    if (!isPolicyDocument(body.document))
      return jsonResponse(400, { error: "invalid_policy_document" });
    if (!fits(body.document))
      return jsonResponse(413, { error: "policy_too_large" });
    const document = body.document;
    const publishedBase = document.baseVersion.startsWith("policy-")
      ? await readPublishedPolicyRelease(
          getDynamoTableName(),
          document.baseVersion,
        )
      : undefined;
    const baseline = publishedBase?.release.document ?? initialPolicyDocument();
    const report = validatePolicy(document, {
      translations: body.translations === true,
    });
    return jsonResponse(200, {
      ...report,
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
    const baseline = initialPolicyDocument();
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
      body.reason.length > 1000
    )
      return jsonResponse(400, { error: "policy_reason_required" });
    const draft = await get("DRAFT");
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
    const releaseId = randomUUID(),
      now = new Date().toISOString();
    const digest = createHash("sha256")
      .update(JSON.stringify(draft.document))
      .digest("hex");
    const release = {
      ...key(`RELEASE#${releaseId}`),
      type: "policyRelease",
      releaseId,
      document: draft.document,
      catalog: compilePolicy(draft.document, `policy-${releaseId}`),
      ...exportPolicyCsv(draft.document),
      analyzerBase: { id: RUBRIC_ID, version: RUBRIC_VERSION },
      activationPrerequisites: [
        "publish_analyzer_rubric",
        "verify_category_contract",
      ],
      digest,
      baseVersion: draft.document.baseVersion,
      reason: body.reason.trim(),
      createdAt: now,
      createdBy:
        adminPrincipal(event).subject || adminPrincipal(event).username,
      status: "prepared",
      activationAvailable: true,
    };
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
                UpdateExpression: "SET revision = :next, lastReleaseId = :id",
                ConditionExpression: "revision = :revision",
                ExpressionAttributeValues: {
                  ":next": draft.revision + 1,
                  ":id": releaseId,
                  ":revision": draft.revision,
                },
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
          categoriesCsv: undefined,
          rulesCsv: undefined,
        },
        revision: draft.revision + 1,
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

    // Existing sort keys use UUIDs. Read all metadata pages before ordering
    // by creation time so newer records cannot disappear beyond a DynamoDB page.
    /** @type {Record<string, any>[]} */
    const history = [];
    /** @type {import("@aws-sdk/lib-dynamodb").QueryCommandInput["ExclusiveStartKey"]} */
    let startKey;
    do {
      const result = await ddb.send(
        new QueryCommand({
          TableName: getDynamoTableName(),
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: { ":pk": pk, ":prefix": "RELEASE#" },
          ProjectionExpression:
            "releaseId, createdAt, createdBy, reason, digest, baseVersion, #status",
          ExpressionAttributeNames: { "#status": "status" },
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      history.push(...(result.Items ?? []));
      startKey = result.LastEvaluatedKey;
    } while (startKey);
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
    if (!/^[0-9a-f-]{36}$/.test(id))
      return jsonResponse(400, { error: "invalid_policy_release" });
    const release = await get(`RELEASE#${id}`);
    if (!release) return jsonResponse(404, { error: "not_found" });
    return jsonResponse(200, {
      release,
      package: {
        schemaVersion: 1,
        releaseId: id,
        digest: release.digest,
        activationAvailable: true,
        activationPrerequisites: release.activationPrerequisites,
        analyzerBase: release.analyzerBase,
        document: release.document,
        catalog: release.catalog,
        categoriesCsv: release.categoriesCsv,
        rulesCsv: release.rulesCsv,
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
    if (typeof releaseId === "string") {
      const prepared = await readPreparedRelease(tableName, releaseId);
      if (!prepared) return jsonResponse(404, { error: "not_found" });
      if (action === "publish") {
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
    const active = { releaseId, revision: current.revision + 1 };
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
    const draft = await get("DRAFT");
    if (draft) {
      const baseline =
        action === "publish"
          ? { ...nextDocument, baseVersion: policyVersion(current.releaseId) }
          : await draftForRelease(tableName, current.releaseId);
      if (isDeepStrictEqual(draft.document, baseline)) {
        writes.push({
          Update: {
            TableName: tableName,
            Key: key("DRAFT"),
            UpdateExpression:
              "SET document = :document, revision = :next, updatedAt = :now, updatedBy = :actor REMOVE lastReleaseId",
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
