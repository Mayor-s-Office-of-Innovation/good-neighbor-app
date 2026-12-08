import { withPolicyText } from "../analysis/guidance/catalog-registry.js";
import { evidenceDeletionKey } from "../analysis/guidance/evidence-deletion.js";
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { getConfig } from "../config.js";
import { deriveSiteId } from "../lib/principal.js";
import { policyJsonResponse as jsonResponse } from "../http.js";
import { GSI1_NAME } from "./keys.js";
import { getAssessmentGuidance } from "../analysis/guidance/guidance-store.js";

/** Recover unanswered guidance from existing assessments, including older reports.
 * Each call examines a bounded timeline page; empty filtered pages retain cursors.
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2WithJWTAuthorizer}
 */
export const listPendingGuidance = async (event) => {
  const siteId = deriveSiteId(event);
  const { dynamoTable } = getConfig();
  const partition = `SITE#${siteId}#ASSESSMENT`;
  const token = event.queryStringParameters?.nextToken;
  let cursor;
  if (token) {
    try {
      if (typeof token !== "string" || token.length > 2048) throw new Error();
      cursor = JSON.parse(Buffer.from(token, "base64url").toString());
      if (
        cursor.pk !== `SITE#${siteId}` ||
        cursor.gsi1pk !== partition ||
        typeof cursor.sk !== "string" ||
        !cursor.sk.startsWith("ASSESSMENT#") ||
        cursor.sk.length === "ASSESSMENT#".length ||
        typeof cursor.gsi1sk !== "string" ||
        Object.keys(cursor).sort().join() !== "gsi1pk,gsi1sk,pk,sk"
      )
        throw new Error();
    } catch {
      return jsonResponse(400, { error: "invalid_cursor" });
    }
  }
  const page = await ddb.send(
    new QueryCommand({
      TableName: dynamoTable,
      IndexName: GSI1_NAME,
      KeyConditionExpression: "gsi1pk = :pk",
      FilterExpression:
        "(#status = :pending OR #status = :manual) AND attribute_not_exists(supersededByAssessmentId)",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":pk": partition,
        ":pending": "needs_answers",
        ":manual": "manual_review",
      },
      ScanIndexForward: false,
      Limit: 25,
      ExclusiveStartKey: cursor,
    }),
  );
  const guidance = [];
  const versions = new Map();
  for (const row of page.Items ?? []) {
    // GSI projection can lag an answer or edit. Re-read authoritative records.
    const current = await getAssessmentGuidance({
      tableName: dynamoTable,
      siteId,
      assessmentId: String(row.assessmentId),
    });
    if (!current.assessment || current.assessment.supersededByAssessmentId)
      continue;
    const conditions = [];
    for (const condition of current.conditions) {
      if (condition.status !== "needs_answer" || !condition.needsAnswer)
        continue;
      const source = /** @type {{ artifactIds?: string[] }} */ (
        condition.source
      );
      const artifactIds = [...new Set(source?.artifactIds || [])];
      let hasEvidence = !artifactIds.length;
      let activeArtifactId;
      for (const artifactId of artifactIds) {
        const removed = await ddb.send(
          new GetCommand({
            TableName: dynamoTable,
            Key: evidenceDeletionKey(
              siteId,
              String(current.assessment.checkId),
              artifactId,
            ),
            ConsistentRead: true,
          }),
        );
        if (!removed.Item) {
          hasEvidence = true;
          activeArtifactId = artifactId;
          break;
        }
      }
      if (!hasEvidence) continue;
      const artifactId = artifactIds[0];
      if (artifactId) {
        const deletion = await ddb.send(
          new GetCommand({
            TableName: dynamoTable,
            Key: {
              pk: `SITE#${siteId}`,
              sk: `ISSUE_DELETION#${current.assessment.checkId}:${artifactId}:${condition.conditionId}`,
            },
            ConsistentRead: true,
          }),
        );
        if (deletion.Item?.deletedAt || deletion.Item?.dismissedAt) continue;
      }
      conditions.push({ ...condition, activeArtifactId });
    }
    if (conditions.length)
      guidance.push({
        assessment: current.assessment,
        conditions: await withPolicyText(dynamoTable, conditions, versions),
      });
  }
  return jsonResponse(200, {
    guidance,
    nextToken: page.LastEvaluatedKey
      ? Buffer.from(JSON.stringify(page.LastEvaluatedKey)).toString("base64url")
      : null,
  });
};
