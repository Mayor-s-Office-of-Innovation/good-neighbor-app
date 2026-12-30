import { setTimeout as delay } from "node:timers/promises";
import { getConfig } from "../config.js";
import { bumpHeaderCounters } from "./analysis-publication.js";
import {
  enqueueTranslateArtifact,
  translateItemsFor,
} from "./translate-enqueue.js";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { analysisKey, artifactKey } from "../handlers/keys.js";
import { applicationWrites, reviewTargets } from "./site-exceptions.js";
import { exceptionMode } from "./exception-rollout.js";
import { recoveryConflict } from "./artifact-recovery.js";

/** @typedef {Record<string,any>} Row */
export const REVIEW_LIMIT_MS = 120000;

/** Keep provisional findings out of the duplicate index. Preserve original
 * order without duplicating the photo's findings in the DynamoDB item.
 * @param {Row} item @param {string} site @param {Row[]} [eligible] */
export function stageReview(
  item,
  site,
  eligible = reviewTargets(item.concerns),
) {
  const targets = new Set(eligible);
  if (!targets.size) return item;
  const retained = item.concerns.filter(
    (/** @type {Row} */ c) => !targets.has(c),
  );
  return {
    ...item,
    ...summary(retained),
    siteRuleReview: {
      mode: exceptionMode(site),
      expiresAt: Date.now() + REVIEW_LIMIT_MS,
      entries: item.concerns.flatMap(
        (/** @type {Row} */ c, /** @type {number} */ index) =>
          targets.has(c) ? [{ index, concern: c }] : [],
      ),
    },
  };
}

/** @param {Row[]} concerns */
function summary(concerns) {
  return {
    concerns,
    issueCount: concerns.filter((c) => c.rating > 0).length,
    maxSeverity: Math.max(0, ...concerns.map((c) => c.rating)),
  };
}

/** @param {Row} item */
export function originalFindings(item) {
  const all = [...item.concerns];
  for (const { index, concern } of item.siteRuleReview.entries)
    all.splice(index, 0, concern);
  return all;
}

/** Only the current generation can settle. A concurrent removal of a rule,
 * a stale version or an oversized transaction always keeps the findings.
 * @param {string} table @param {string} site @param {Row} item @param {Row[]} proposed @param {number} [attempt] */
export async function settleReview(table, site, item, proposed, attempt = 0) {
  const {
    checkId,
    artifactId,
    analysisId,
    analysisGeneration,
    siteRuleReview: review,
  } = item;
  const key = analysisKey(site, checkId, artifactId);
  const all = originalFindings(item);
  const matches =
    review.mode === exceptionMode(site) && Date.now() < review.expiresAt
      ? proposed
      : [];
  const removed = new Set(
    review.mode === "active" ? matches.map((m) => m.conditionId) : [],
  );
  const accepted = all.filter((c) => removed.has(c.conditionId));
  /** @type {Row} */
  const result = {
    ...item,
    ...summary(all.filter((c) => !removed.has(c.conditionId))),
    ...(accepted.length ? { appliedExceptions: matches } : {}),
  };
  delete result.siteRuleReview;
  const writes = applicationWrites(table, site, item, matches);
  if (accepted.length)
    writes.push({
      Put: {
        TableName: table,
        Item: {
          pk: key.pk,
          sk: "EXCEPTION_ORIGINAL#" + key.sk,
          concerns: accepted,
        },
      },
    });
  if (writes.length > 98) return settleReview(table, site, item, []);
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: table,
              Key: artifactKey(site, checkId, artifactId),
              ConditionExpression: "analysisGeneration = :g",
              ExpressionAttributeValues: { ":g": analysisGeneration },
            },
          },
          {
            Put: {
              TableName: table,
              Item: result,
              ConditionExpression:
                "analysisGeneration = :g AND analysisId = :id AND siteRuleReview = :review AND concerns = :current",
              ExpressionAttributeValues: {
                ":g": analysisGeneration,
                ":id": analysisId,
                ":review": review,
                ":current": item.concerns,
              },
            },
          },
          ...writes,
        ],
      }),
    );
    return result;
  } catch (error) {
    // Concurrent photos can update the same rule counter. Retry the whole
    // conditional transaction, rechecking the deadline and rollout every time.
    const reasons = /** @type {{CancellationReasons?: {Code?:string}[]}} */ (
      error
    )?.CancellationReasons;
    const conflict =
      error instanceof Error &&
      (error.name === "TransactionConflictException" ||
        (error.name === "TransactionCanceledException" &&
          (!reasons?.length ||
            reasons.some((r) => r.Code === "TransactionConflict"))));
    if (conflict && attempt < 3) {
      await delay((25 + Math.random() * 50) * 2 ** attempt);
      return settleReview(table, site, item, proposed, attempt + 1);
    }
    if (
      matches.length &&
      error instanceof Error &&
      [
        "TransactionCanceledException",
        "TransactionConflictException",
        "ValidationException",
      ].includes(error.name)
    )
      return settleReview(table, site, item, []);
    if (recoveryConflict(error)) return null;
    throw error;
  }
}

/** Only the settlement winner publishes, including when a check read recovers
 * an expired review. Neither follow-up can undo a committed analysis.
 * @param {string} table @param {string} siteId @param {Row} item @param {Row[]} proposed */
export async function finishReview(table, siteId, item, proposed) {
  const final = await settleReview(table, siteId, item, proposed);
  if (!final) return null;
  const { checkId, artifactId } = item;
  await Promise.all([
    bumpHeaderCounters({
      dynamoTable: table,
      siteId,
      checkId,
      incIssues: final.issueCount,
      maxSeverity: final.maxSeverity,
    }).catch(() => console.warn({ event: "site_rules_counters_failed" })),
    enqueueTranslateArtifact({
      queueUrl: getConfig().queueUrl,
      siteId,
      checkId,
      artifactId,
      items: translateItemsFor(final.concerns),
    }).catch(() => console.warn({ event: "site_rules_translation_failed" })),
  ]);
  return final;
}
