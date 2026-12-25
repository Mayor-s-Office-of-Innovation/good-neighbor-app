// DynamoDB Local has no stream delivery. Baseline existing checks on startup,
// then forward newly completed headers through the production enqueue helper.
import { autoProofConfigured } from "../src/task-updates/auto-proof-rollout.js";
import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { ddb } from "../src/db.js";
import { handler } from "../src/lambda/auto-proof-worker.js";
import { dispatchAutoProof } from "../src/task-updates/auto-proof-dispatch.js";
import { ensureLocalInfra } from "./lib/ensure-infra.mjs";
import { setTimeout as wait } from "node:timers/promises";

const queue = process.env.AUTO_PROOF_QUEUE_URL;
if (!queue || !autoProofConfigured()) {
  console.log("[proof] disabled");
  setInterval(() => {}, 60000);
} else {
  for (const url of [
    queue,
    process.env.AWS_ENDPOINT_URL_DYNAMODB,
    process.env.AWS_ENDPOINT_URL_SQS,
    process.env.AWS_ENDPOINT_URL_S3,
    process.env.AUTO_PROOF_BASE_URL,
  ]) {
    if (
      !url ||
      !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)
    )
      throw new Error("Local proof requires loopback endpoints");
  }
  if (
    !process.env.AUTO_PROOF_API_KEY ||
    process.env.AUTO_PROOF_API_KEY === process.env.DUPLICATE_ANALYZER_API_KEY ||
    process.env.AUTO_PROOF_BASE_URL === process.env.DUPLICATE_ANALYZER_BASE_URL
  )
    throw new Error("Use a dedicated local auto-proof service and key");
  const { tableName } = await ensureLocalInfra();
  const sqs = new SQSClient({});
  const completed = new Set();
  async function scan(baseline) {
    let cursor;
    do {
      const page = await ddb.send(
        new ScanCommand({
          TableName: tableName,
          ExclusiveStartKey: cursor,
          ConsistentRead: true,
          FilterExpression:
            "begins_with(sk,:prefix) AND #s = :done AND issueCount = :zero AND photoCount > :zero",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: {
            ":prefix": "CHECK#",
            ":done": "completed",
            ":zero": 0,
          },
          ProjectionExpression:
            "pk,sk,checkId,flowType,#s,issueCount,photoCount",
        }),
      );
      for (const row of page.Items ?? []) {
        const id = JSON.stringify([row.pk, row.sk]);
        if (completed.has(id)) continue;
        if (!baseline) await dispatchAutoProof(sqs, row, undefined);
        completed.add(id);
      }
      cursor = page.LastEvaluatedKey;
    } while (cursor);
  }
  await scan(true);
  console.log("[proof] dedicated queue ready");
  async function loop(fn, ms) {
    while (true) {
      try {
        await fn();
      } catch (error) {
        console.error("[proof]", error.name);
        await wait(1000);
      }
      await wait(ms);
    }
  }
  await Promise.all([
    loop(() => scan(false), 2000),
    loop(async () => {
      const page = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: queue,
          MaxNumberOfMessages: 1,
          WaitTimeSeconds: 2,
          VisibilityTimeout: 900,
        }),
      );
      for (const message of page.Messages ?? []) {
        const result = await handler({
          Records: [{ messageId: message.MessageId, body: message.Body }],
        });
        if (!result?.batchItemFailures?.length)
          await sqs.send(
            new DeleteMessageCommand({
              QueueUrl: queue,
              ReceiptHandle: message.ReceiptHandle,
            }),
          );
      }
    }, 0),
  ]);
}
