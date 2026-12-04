import { BatchGetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { checkHeaderKey, sitePk } from "../handlers/keys.js";
import { parseInstant } from "../lib/instants.js";

const pacific = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * @param {string} instant
 * @returns {string}
 */
export function completionDay(instant) {
  const parts = Object.fromEntries(
    pacific
      .formatToParts(new Date(instant))
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * @param {string} day
 * @param {number} offset
 * @returns {string}
 */
function shiftDay(day, offset) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

/**
 * One immutable marker per completed perimeter check, outside CHECK# children
 * and GSI1. Canonical completion time makes retries/backfills use the same key.
 * @param {string} siteId
 * @param {string} checkId
 * @param {string} completedAt
 * @param {string} [startedAt]
 */
export function checkCompletionRecord(siteId, checkId, completedAt, startedAt) {
  const instant = new Date(completedAt).toISOString();
  return {
    pk: sitePk(siteId),
    sk: `CHECK_COMPLETION#${completionDay(instant)}#${instant}#${checkId}`,
    checkId,
    completedAt: instant,
    ...(parseInstant(startedAt) ? { startedAt: parseInstant(startedAt) } : {}),
  };
}

export const COMPLETION_MIGRATION_KEY = {
  pk: "SYSTEM#MIGRATIONS",
  sk: "CHECK_COMPLETIONS_V1",
};

/**
 * Read only the five Pacific completion days ending at startedAt, then credit
 * each completed check to its start day. A check started within this window and
 * already completed must also finish within the window. Legacy markers resolve
 * start times from headers. Strong reads avoid waiting for GSI propagation.
 * @param {Pick<import("@aws-sdk/lib-dynamodb").DynamoDBDocumentClient, "send">} client
 * @param {string} tableName
 * @param {string} siteId
 * @param {string} startedAt
 * @param {string} checkId
 * @returns {Promise<number[]>} Today, yesterday, through four days ago.
 */
export async function recentCompletionCounts(
  client,
  tableName,
  siteId,
  startedAt,
  checkId,
) {
  const today = completionDay(startedAt);
  const days = Array.from({ length: 5 }, (_, index) => shiftDay(today, -index));
  const counts = [0, 0, 0, 0, 0];
  /** @type {Record<string, any>[]} */
  const completions = [];
  /** @type {Record<string, unknown> | undefined} */
  let startKey;
  do {
    /** @type {import("@aws-sdk/lib-dynamodb").QueryCommandOutput} */
    const page = await client.send(
      new QueryCommand({
        TableName: tableName,
        ConsistentRead: true,
        KeyConditionExpression: "pk = :pk AND sk BETWEEN :from AND :to",
        ExpressionAttributeValues: {
          ":pk": sitePk(siteId),
          ":from": `CHECK_COMPLETION#${days[4]}#`,
          ":to": `CHECK_COMPLETION#${today}#${startedAt}#\uffff`,
        },
        ProjectionExpression: "checkId, completedAt, startedAt",
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      }),
    );
    for (const item of page.Items ?? []) {
      if (
        item.checkId === checkId ||
        typeof item.completedAt !== "string" ||
        item.completedAt > startedAt
      )
        continue;
      completions.push(item);
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);

  // Existing markers keep their keys. Hydrate their start dates without a
  // migration or a timeline scan; retries never rewrite historical timestamps.
  const legacyIds = [
    ...new Set(
      completions
        .filter((item) => !parseInstant(item.startedAt))
        .map((item) => item.checkId),
    ),
  ];
  const legacyStarts = new Map();
  /** @type {Set<string>} */
  const unresolved = new Set();
  for (let offset = 0; offset < legacyIds.length; offset += 100) {
    let keys = legacyIds
      .slice(offset, offset + 100)
      .map((id) => checkHeaderKey(siteId, id));
    for (let attempt = 0; keys.length && attempt < 3; attempt += 1) {
      const result = await client.send(
        new BatchGetCommand({
          RequestItems: {
            [tableName]: {
              Keys: keys,
              ConsistentRead: true,
              ProjectionExpression: "checkId, startedAt, completedAt",
            },
          },
        }),
      );
      for (const header of result.Responses?.[tableName] ?? []) {
        legacyStarts.set(
          header.checkId,
          parseInstant(header.startedAt) || parseInstant(header.completedAt),
        );
      }
      keys = /** @type {typeof keys} */ (
        result.UnprocessedKeys?.[tableName]?.Keys ?? []
      );
      // Unprocessed keys mean throttling; an immediate retry adds to it.
      if (keys.length && attempt < 2)
        await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
    }
    // Still throttled: credit those checks to their finish day, as guidance
    // did before start-day credit, rather than fail the capture start.
    for (const key of keys) unresolved.add(key.sk);
  }
  for (const item of completions) {
    const start =
      parseInstant(item.startedAt) ||
      (unresolved.has(checkHeaderKey(siteId, item.checkId).sk)
        ? item.completedAt
        : legacyStarts.get(item.checkId));
    if (!start || start > startedAt) continue;
    const index = days.indexOf(completionDay(start));
    if (index >= 0) counts[index] += 1;
  }
  return counts;
}
