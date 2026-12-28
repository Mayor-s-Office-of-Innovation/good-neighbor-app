import { dispatchAutoProof } from "../task-updates/auto-proof-dispatch.js";
import { projectStatus } from "../domain/system-status.js";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";
import { getConfig } from "../config.js";
import { ddb } from "../db.js";

const sqs = new SQSClient({});

/**
 * Project system-status events and forward durable outbox inserts to SQS. DynamoDB Streams retries failures,
 * closing the API's former commit-then-send crash window. Duplicate delivery is
 * safe because reconciliation verifies already-revoked projections.
 * @type {import("aws-lambda").DynamoDBStreamHandler}
 */
export const handler = async (event) => {
  // Bound optional delivery across the entire batch. Expired reviews are
  // released by check reads and completion if this queue is unavailable.
  let ruleBudgetMs = 2000;
  for (const record of event.Records) {
    const image = record.dynamodb?.NewImage;
    if (!image) continue;
    const item = /** @type {Record<string, any>} */ (
      unmarshall(
        /** @type {Record<string, import("@aws-sdk/client-dynamodb").AttributeValue>} */ (
          /** @type {unknown} */ (image)
        ),
      )
    );
    await projectStatus(item);
    // The analysis row is a durable outbox. Only a new pending generation
    // dispatches work. Never put photos, descriptions or rule text on SQS.
    if (
      item.siteRuleReview &&
      process.env.SITE_RULES_QUEUE_URL &&
      item.sk === `CHECK#${item.checkId}#ANALYSIS#${item.artifactId}` &&
      (!record.dynamodb?.OldImage?.siteRuleReview ||
        record.dynamodb.OldImage.analysisGeneration?.S !==
          item.analysisGeneration)
    ) {
      const started = Date.now();
      try {
        if (ruleBudgetMs <= 0)
          throw new Error("Site rule dispatch budget exhausted");
        await sqs.send(
          new SendMessageCommand({
            QueueUrl: process.env.SITE_RULES_QUEUE_URL,
            MessageBody: JSON.stringify({
              type: "apply_site_rules",
              siteId: item.pk.slice(5),
              checkId: item.checkId,
              artifactId: item.artifactId,
              analysisGeneration: item.analysisGeneration,
            }),
          }),
          { abortSignal: AbortSignal.timeout(ruleBudgetMs) },
        );
      } catch (error) {
        console.warn({
          event: "site_rules_enqueue_failed",
          name: error instanceof Error ? error.name : "Unknown",
        });
      } finally {
        ruleBudgetMs -= Math.max(0, Date.now() - started);
      }
    }
    // Optional proof delivery must never stall the shared stream or replay
    // unrelated revocations, media registrations or City submissions.
    try {
      await dispatchAutoProof(sqs, item, record.dynamodb?.OldImage?.status?.S);
    } catch (error) {
      console.error("Auto-proof enqueue failed", {
        errorName: error instanceof Error ? error.name : "Unknown",
      });
    }
    if (record.eventName !== "INSERT") continue;
    // Media registration itself is the durable event: no commit-then-enqueue gap.
    if (item.entityType === "task_update_media") {
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: getConfig().queueUrl,
          MessageBody: JSON.stringify({
            type: "update_media_thumbnail",
            pk: item.pk,
            sk: item.sk,
          }),
        }),
      );
      continue;
    }

    if (
      ![
        "REVOCATION_OUTBOX",
        "COMPLIANCE_LETTER_OUTBOX",
        "SF311_OUTBOX",
      ].includes(item.entityType) ||
      item.status !== "pending"
    ) {
      continue;
    }
    const config = getConfig();
    const current = await ddb.send(
      new GetCommand({
        TableName: config.dynamoTable,
        Key: { pk: item.pk, sk: item.sk },
        ConsistentRead: true,
      }),
    );
    if (current.Item?.status !== "pending") continue;
    await sqs.send(
      new SendMessageCommand({
        // Fallback keeps the local single-queue harness working. Deployed
        // workers always receive SF311_QUEUE_URL from Terraform.
        QueueUrl:
          item.entityType === "SF311_OUTBOX"
            ? config.sf311QueueUrl || config.queueUrl
            : config.queueUrl,
        MessageBody: JSON.stringify(
          item.entityType === "SF311_OUTBOX"
            ? {
                type: "sf311_job",
                siteId: item.siteId,
                taskId: item.taskId,
                jobPk: item.pk,
                jobSk: item.sk,
              }
            : item.entityType === "COMPLIANCE_LETTER_OUTBOX"
              ? {
                  type: "generate_compliance_letter",
                  siteId: item.siteId,
                  jobPk: item.pk,
                  jobSk: item.sk,
                  previousLetters: item.previousLetters || [],
                }
              : {
                  type: "reconcile_site_revocation",
                  operationId: item.operationId,
                  operationPk: item.operationPk,
                  siteId: item.siteId,
                  startedAt: item.startedAt,
                  actor: item.actor,
                },
        ),
      }),
    );
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: config.dynamoTable,
          Key: { pk: item.pk, sk: item.sk },
          UpdateExpression: "SET #status = :dispatched, dispatchedAt = :now",
          ConditionExpression: "#status = :pending",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":pending": "pending",
            ":dispatched": "dispatched",
            ":now": new Date().toISOString(),
          },
        }),
      );
    } catch (error) {
      if (!isConditionalConflict(error)) throw error;
      const latest = await ddb.send(
        new GetCommand({
          TableName: config.dynamoTable,
          Key: { pk: item.pk, sk: item.sk },
          ConsistentRead: true,
        }),
      );
      // A fast worker may finish before this dispatcher records its send.
      if (!["dispatched", "complete", "failed"].includes(latest.Item?.status))
        throw error;
    }
  }
};

/** @param {unknown} error */
function isConditionalConflict(error) {
  return (
    error instanceof Error &&
    [
      "ConditionalCheckFailedException",
      "TransactionCanceledException",
    ].includes(error.name)
  );
}
