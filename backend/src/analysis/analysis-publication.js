import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { checkHeaderKey } from "../handlers/keys.js";

/**
 * Nudge the CHECK header's in-progress counters after one artifact analyzes.
 * Best-effort only — `completeCheck` recomputes the authoritative roll-up from
 * every ANALYSIS# item — so a missing header (already completed/deleted) is
 * swallowed rather than dead-lettering an artifact that did analyze cleanly.
 * `issueCount` sums (the conditional ANALYSIS# write guarantees we reach here
 * at most once per artifact); `maxSeverity` is a running max, which DynamoDB
 * can't express in one update, so we raise it only when this photo exceeds the
 * current value and tolerate the no-op rejection.
 * @param {object} params
 * @param {string} params.dynamoTable
 * @param {string} params.siteId
 * @param {string} params.checkId
 * @param {number} params.incIssues
 * @param {number} params.maxSeverity
 * @returns {Promise<void>}
 */
export async function bumpHeaderCounters({
  dynamoTable,
  siteId,
  checkId,
  incIssues,
  maxSeverity,
}) {
  const key = checkHeaderKey(siteId, checkId);
  try {
    if (incIssues > 0) {
      await ddb.send(
        new UpdateCommand({
          TableName: dynamoTable,
          Key: key,
          UpdateExpression: "ADD issueCount :inc",
          ConditionExpression: "attribute_exists(sk) AND #status <> :completed",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":inc": incIssues,
            ":completed": "completed",
          },
        }),
      );
    }
    if (maxSeverity > 0) {
      await ddb.send(
        new UpdateCommand({
          TableName: dynamoTable,
          Key: key,
          UpdateExpression: "SET maxSeverity = :sev",
          ConditionExpression:
            "attribute_exists(sk) AND maxSeverity < :sev AND #status <> :completed",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":sev": maxSeverity,
            ":completed": "completed",
          },
        }),
      );
    }
  } catch (err) {
    // maxSeverity already >= this photo's, or the header is gone. Either way the
    // authoritative counts land at complete; nothing to retry here.
    if (
      !(err instanceof Error && err.name === "ConditionalCheckFailedException")
    ) {
      throw err;
    }
  }
}
