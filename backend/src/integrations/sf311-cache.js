import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { createSf311Client } from "./sf311-client.js";
import { lookupWallTime } from "./sf311-dates.js";
import { hasDisplayStatus, normalizeSf311Detail } from "./sf311-status.js";

/** @typedef {{tableName:string,siteId:string,taskId:string}} Scope */
/** @type {Map<string,ReturnType<typeof freshServiceRequest>>} */
const inFlight = new Map();

/**
 * @param {Scope} scope
 * @param {string} srNum
 * @returns {{pk:string,sk:string}}
 */
function key(scope, srNum) {
  return { pk: `SITE#${scope.siteId}`, sk: `SF311#${srNum}` };
}

// Allow only display fields. Outbound note matching and signed photo URLs
// stay in memory and never use cached evidence.
/** @param {Record<string, any>} record */
function displayRecord(record) {
  const {
    SRNum,
    Current_Status,
    Status,
    ResponsibleAgency,
    SourceAgencyReceiveDate,
    ToHubDate,
    ClosedReason,
  } = record;
  /** @param {unknown} text */
  const safeText = (text) =>
    typeof text === "string" && !/https?:\/\//i.test(text) ? text : undefined;
  return {
    SRNum,
    Current_Status,
    Status,
    ResponsibleAgency,
    SourceAgencyReceiveDate: lookupWallTime(SourceAgencyReceiveDate),
    ToHubDate: lookupWallTime(ToHubDate),
    ClosedReason,
    Updates: record.Updates.filter(
      /** @param {any} row */ (row) => String(row.UpdateType) !== "8",
    ).map(
      /** @param {any} row */ (row) => ({
        UpdateType: row.UpdateType,
        NumericSubType: row.NumericSubType,
        SendingAgency: row.SendingAgency,
        EffectiveDate: lookupWallTime(row.EffectiveDate),
        ToHubDate: lookupWallTime(row.ToHubDate),
        ToAgencyDate: lookupWallTime(row.ToAgencyDate),
        Notes: ["5", "9", "11"].includes(String(row.UpdateType))
          ? safeText(row.Notes)
          : undefined,
        TextSubType: ["5", "12"].includes(String(row.UpdateType))
          ? safeText(row.TextSubType)
          : undefined,
      }),
    ),
  };
}

/**
 * Fetch directly even if the display cache is fresh. Cache writes are best effort.
 * @param {Pick<ReturnType<typeof createSf311Client>,"getServiceRequest">} client
 * @param {string} srNum
 * @param {Scope} [scope]
 * @returns {Promise<{record:Record<string,any>|null,fetchedAt:string}>}
 */
export async function freshServiceRequest(client, srNum, scope) {
  const fetchedAt = new Date().toISOString();
  const record = await client.getServiceRequest(srNum);
  if (
    record &&
    scope &&
    Array.isArray(record.Updates) &&
    hasDisplayStatus(record)
  ) {
    const item = {
      ...key(scope, srNum),
      entityType: "sf311_cache",
      taskId: scope.taskId,
      fetchedAt,
      record: displayRecord(record),
    };
    // Leave headroom for DynamoDB attribute names and list overhead.
    if (Buffer.byteLength(JSON.stringify(item)) <= 350_000) {
      try {
        await ddb.send(
          new PutCommand({
            TableName: scope.tableName,
            Item: item,
            ConditionExpression:
              "attribute_not_exists(pk) OR (taskId = :task AND fetchedAt < :at)",
            ExpressionAttributeValues: {
              ":task": scope.taskId,
              ":at": fetchedAt,
            },
          }),
        );
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            error.name === "ConditionalCheckFailedException"
          )
        )
          console.warn("311 cache write unavailable");
      }
    } else console.warn("311 cache item too large");
  }
  return { record, fetchedAt };
}

/**
 * Only called after the handler verifies site and ticket ownership.
 * @param {import("../config.js").AppConfig} config
 * @param {string} siteId
 * @param {Record<string,any>} task
 * @param {string} srNum
 * @param {() => Promise<(() => void) | undefined>} [acquire]
 * @returns {Promise<(ReturnType<typeof normalizeSf311Detail> & {stale?: boolean}) | undefined>}
 */
export async function ticketDetail(config, siteId, task, srNum, acquire) {
  const scope = { tableName: config.dynamoTable, siteId, taskId: task.taskId };
  const local = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])[:/]/.test(
    config.sf311GetRequestUrl || "",
  );
  /**
   * @param {Record<string,unknown>} record
   * @param {string} fetchedAt
   * @returns {ReturnType<typeof normalizeSf311Detail>}
   */
  const detail = (record, fetchedAt) => ({
    ...normalizeSf311Detail({ record, task, srNum }),
    refreshedAt: fetchedAt,
  });
  let fallback;
  if (!local) {
    const { Item } = await ddb
      .send(
        new GetCommand({ TableName: scope.tableName, Key: key(scope, srNum) }),
      )
      .catch(() => {
        console.warn("311 cache read unavailable");
        return { Item: undefined };
      });
    if (
      Item &&
      Item.taskId === task.taskId &&
      Item.record?.SRNum === srNum &&
      hasDisplayStatus(Item.record)
    ) {
      const cached = detail(Item.record, Item.fetchedAt);
      const ttl = cached.status === "Closed" ? 24 * 60 * 60_000 : 5 * 60_000;
      const age = Date.now() - Date.parse(Item.fetchedAt);
      if (age >= 0 && age < ttl) return cached;
      fallback = { ...cached, stale: true };
    }
  }
  // Only upstream work competes for the batch concurrency budget.
  const release = await acquire?.();
  if (acquire && !release) return fallback;
  try {
    // Share simultaneous display misses only. Reconciliation always goes directly to HUB.
    const id = JSON.stringify([
      scope.tableName,
      siteId,
      task.taskId,
      srNum,
      config.sf311GetRequestUrl,
    ]);
    let lookup = inFlight.get(id);
    if (!lookup) {
      lookup = freshServiceRequest(
        createSf311Client({ config }),
        srNum,
        local ? undefined : scope,
      ).finally(() => {
        inFlight.delete(id);
      });
      inFlight.set(id, lookup);
    }
    const { record, fetchedAt } = await lookup;
    if (!record) return fallback;
    if (!hasDisplayStatus(record)) throw new Error("Missing 311 status");
    return detail(displayRecord(record), fetchedAt);
  } catch (error) {
    if (fallback) return fallback;
    throw error;
  } finally {
    release?.();
  }
}
