// Idempotent local "infra as code": creates the DynamoDB table and SQS queue the
// backend expects, against the local jars. This is the local analogue of
// `terraform apply` — the table shape is kept in lockstep with the Terraform
// `aws_dynamodb_table` (infra/modules/app/main.tf) so local and prod don't drift.
//
// Safe to call repeatedly: existing resources are treated as success. The API
// router and worker each call ensureLocalInfra() at startup, so a fresh
// `npm run dev` self-bootstraps without a separate ordered step, and re-runs are
// no-ops.

import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  UpdateTableCommand,
} from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  CreateQueueCommand,
  ListQueuesCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import {
  CreateBucketCommand,
  HeadBucketCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { autoProofConfigured } from "../../src/task-updates/auto-proof-rollout.js";
import { seedSiteCodes } from "./site-code-seeds.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const WAIT_SECONDS = Number(process.env.LOCAL_INFRA_WAIT_SECONDS ?? 90);
const POLL_INTERVAL_MS = 500;

/**
 * Retry an operation until it stops throwing connection errors — absorbs JVM
 * warmup. Rethrows immediately on any non-connection error.
 * @param {() => Promise<unknown>} probe
 * @param {string} label
 */
async function waitForService(probe, label) {
  const attempts = Math.max(
    1,
    Math.round((WAIT_SECONDS * 1000) / POLL_INTERVAL_MS),
  );
  for (let i = 1; i <= attempts; i++) {
    try {
      await probe();
      return;
    } catch (err) {
      const code =
        /** @type {{ code?: string, name?: string }} */ (err).code ??
        /** @type {{ name?: string }} */ (err).name;
      const connreset =
        code === "ECONNREFUSED" ||
        code === "ECONNRESET" ||
        code === "EPIPE" ||
        code === "TimeoutError" ||
        /** @type {Error} */ (err).message?.includes("fetch failed");
      if (!connreset || i === attempts) {
        if (i === attempts) {
          throw new Error(
            `${label} not reachable after ~${WAIT_SECONDS}s (${attempts} attempts): ${/** @type {Error} */ (err).message}`,
          );
        }
        throw err;
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }
}

// Insights export and report files; private, like the lake bucket they mimic.
export const LOCAL_INSIGHTS_JOBS_BUCKET = "gnp-local-insights-jobs";

/**
 * Shared by the local API and worker, so both look for snapshots and job files
 * in the same place. The default is the synthetic year `npm run insights:data` writes.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function applyLocalInsightsEnv(env = process.env) {
  env.INSIGHTS_PROJECTION_DIR ??= fileURLToPath(
    new URL("../../.local/insights-data/projection", import.meta.url),
  );
  env.INSIGHTS_JOBS_BUCKET ||= LOCAL_INSIGHTS_JOBS_BUCKET;
}

/**
 * `npm run insights:data` writes names.json and records.jsonl beside the projection.
 * @param {NodeJS.ProcessEnv} env
 * @returns {string | null} null when the lake is in MinIO and there are no seed files
 */
export function insightsSeedDir(env) {
  return env.INSIGHTS_PROJECTION_DIR
    ? dirname(env.INSIGHTS_PROJECTION_DIR)
    : null;
}

/**
 * A blank INSIGHTS_PROJECTION_DIR means the lake lives in MinIO. Otherwise
 * LAKE_BUCKET may name a real AWS lake, which local startup mustn't try to create.
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
export function emulatedLakeBuckets(env) {
  return env.INSIGHTS_PROJECTION_DIR === "" && env.LAKE_BUCKET
    ? [env.LAKE_BUCKET]
    : [];
}

export const TABLE_SCHEMA = {
  BillingMode: "PAY_PER_REQUEST", // matches Terraform; no ProvisionedThroughput anywhere
  AttributeDefinitions: [
    { AttributeName: "pk", AttributeType: "S" },
    { AttributeName: "sk", AttributeType: "S" },
    { AttributeName: "gsi1pk", AttributeType: "S" },
    { AttributeName: "gsi1sk", AttributeType: "S" },
    { AttributeName: "gsi2pk", AttributeType: "S" },
    { AttributeName: "gsi2sk", AttributeType: "S" },
    { AttributeName: "gsi3pk", AttributeType: "S" },
    { AttributeName: "gsi3sk", AttributeType: "S" },
    { AttributeName: "gsi6pk", AttributeType: "S" },
    { AttributeName: "gsi6sk", AttributeType: "S" },
    { AttributeName: "gsi7pk", AttributeType: "S" },
    { AttributeName: "gsi7sk", AttributeType: "S" },
  ],
  KeySchema: [
    { AttributeName: "pk", KeyType: "HASH" },
    { AttributeName: "sk", KeyType: "RANGE" },
  ],
  GlobalSecondaryIndexes: [
    {
      IndexName: "GSI1",
      KeySchema: [
        { AttributeName: "gsi1pk", KeyType: "HASH" },
        { AttributeName: "gsi1sk", KeyType: "RANGE" },
      ],
      Projection: { ProjectionType: "ALL" },
    },
    {
      IndexName: "GSI2",
      KeySchema: [
        { AttributeName: "gsi2pk", KeyType: "HASH" },
        { AttributeName: "gsi2sk", KeyType: "RANGE" },
      ],
      Projection: { ProjectionType: "ALL" },
    },
    {
      IndexName: "GSI3",
      KeySchema: [
        { AttributeName: "gsi3pk", KeyType: "HASH" },
        { AttributeName: "gsi3sk", KeyType: "RANGE" },
      ],
      Projection: { ProjectionType: "ALL" },
    },
    {
      IndexName: "GSI6",
      KeySchema: [
        { AttributeName: "gsi6pk", KeyType: "HASH" },
        { AttributeName: "gsi6sk", KeyType: "RANGE" },
      ],
      Projection: { ProjectionType: "ALL" },
    },
    {
      IndexName: "GSI7",
      KeySchema: [
        { AttributeName: "gsi7pk", KeyType: "HASH" },
        { AttributeName: "gsi7sk", KeyType: "RANGE" },
      ],
      Projection: { ProjectionType: "ALL" },
    },
  ],
};

/**
 * Create the table + queue if absent. Reads endpoint/name from the environment
 * (loaded via --env-file). Returns the resolved queue URL.
 * @returns {Promise<{ tableName: string, queueUrl: string }>}
 */
export async function ensureLocalInfra() {
  // Match dev for both local API and worker, including older .env.local files.
  process.env.EXCEPTION_MODE ??= "active";
  process.env.DUPLICATE_COMPARISON_REQUESTS_PER_SECOND ??= "3";
  const tableName = process.env.DYNAMO_TABLE;
  const queueUrl = process.env.SQS_QUEUE_URL;
  const uploadBucket = process.env.S3_UPLOAD_BUCKET;
  const complaintBucket = process.env.S3_COMPLAINT_BUCKET;
  const complianceLetterBucket = process.env.S3_COMPLIANCE_LETTER_BUCKET;
  if (!tableName) throw new Error("DYNAMO_TABLE is not set");
  if (!queueUrl) throw new Error("SQS_QUEUE_URL is not set");

  const ddb = new DynamoDBClient({});
  const docDdb = DynamoDBDocumentClient.from(ddb, {
    marshallOptions: { removeUndefinedValues: true },
  });
  const sqs = new SQSClient({});

  // DynamoDB: wait for reachability, then create-if-absent.
  await waitForService(
    () => ddb.send(new DescribeTableCommand({ TableName: tableName })),
    "DynamoDB Local",
  ).catch((err) => {
    // DescribeTable throwing ResourceNotFound still means the service is up.
    if (/** @type {Error} */ (err).name !== "ResourceNotFoundException")
      throw err;
  });

  try {
    await ddb.send(
      new CreateTableCommand({ TableName: tableName, ...TABLE_SCHEMA }),
    );
    console.log(`[bootstrap] created DynamoDB table "${tableName}"`);
  } catch (err) {
    if (/** @type {Error} */ (err).name === "ResourceInUseException") {
      console.log(`[bootstrap] DynamoDB table "${tableName}" already exists`);
    } else {
      throw err;
    }
  }

  await ensureLocalTableIndexes(ddb, tableName);
  if (process.env.LOCAL_SITE_ADMIN_SEED !== "true")
    await seedLocalSiteCodes(docDdb, tableName);

  // SQS: derive the queue name from the configured URL's last path segment.
  const queueName = queueUrl.split("/").filter(Boolean).pop();
  await waitForService(() => sqs.send(new ListQueuesCommand({})), "ElasticMQ");
  try {
    const res = await sqs.send(
      new CreateQueueCommand({ QueueName: queueName }),
    );
    console.log(
      `[bootstrap] created SQS queue "${queueName}" (${res.QueueUrl})`,
    );
  } catch (err) {
    const name = /** @type {Error} */ (err).name;
    if (
      name === "QueueNameExists" ||
      name === "QueueAlreadyExists" ||
      name === "QueueDeletedRecently"
    ) {
      console.log(`[bootstrap] SQS queue "${queueName}" already exists`);
    } else {
      throw err;
    }
  }

  if (process.env.AUTO_PROOF_QUEUE_URL && autoProofConfigured()) {
    const proofQueue = new URL(process.env.AUTO_PROOF_QUEUE_URL);
    const name = proofQueue.pathname.split("/").filter(Boolean).pop();
    if (
      !name ||
      !["localhost", "127.0.0.1", "[::1]"].includes(proofQueue.hostname) ||
      [queueUrl, process.env.DUPLICATE_QUEUE_URL].some(
        (url) => url?.split("/").filter(Boolean).pop() === name,
      )
    )
      throw new Error("Use a separate local auto-proof queue");
    await sqs.send(
      new CreateQueueCommand({
        QueueName: name,
        Attributes: { VisibilityTimeout: "900" },
      }),
    );
  }

  if (process.env.DUPLICATE_QUEUE_URL) {
    if (process.env.DUPLICATE_QUEUE_URL === queueUrl)
      throw new Error("Duplicate queue must be separate from normal analysis");
    await sqs.send(
      new CreateQueueCommand({
        QueueName: process.env.DUPLICATE_QUEUE_URL.split("/")
          .filter(Boolean)
          .pop(),
        Attributes: { VisibilityTimeout: "900" },
      }),
    );
  }

  // S3 (MinIO): only when the local S3 endpoint is set — otherwise the client
  // would point at real AWS and creating a bucket there is not what "local
  // bootstrap" means. Just an idempotent bucket create; CORS for the browser's
  // cross-origin presigned PUT is handled globally by MinIO's
  // MINIO_API_CORS_ALLOW_ORIGIN env var (set in local-minio.mjs), since MinIO
  // returns 501 NotImplemented for the per-bucket PutBucketCors API.
  if (process.env.AWS_ENDPOINT_URL_S3) {
    if (!uploadBucket) throw new Error("S3_UPLOAD_BUCKET is not set");
    if (!complaintBucket) throw new Error("S3_COMPLAINT_BUCKET is not set");
    if (!complianceLetterBucket) {
      throw new Error("S3_COMPLIANCE_LETTER_BUCKET is not set");
    }
    const s3 = new S3Client({ forcePathStyle: true });

    await waitForService(
      () => s3.send(new HeadBucketCommand({ Bucket: uploadBucket })),
      "MinIO",
    ).catch((err) => {
      // A reachable MinIO answering 404/NoSuchBucket still means it's up.
      const name = /** @type {Error} */ (err).name;
      const status =
        /** @type {{ $metadata?: { httpStatusCode?: number } }} */ (err)
          .$metadata?.httpStatusCode;
      if (name !== "NotFound" && name !== "NoSuchBucket" && status !== 404) {
        throw err;
      }
    });

    for (const bucket of [
      uploadBucket,
      complaintBucket,
      complianceLetterBucket,
      process.env.INSIGHTS_JOBS_BUCKET || LOCAL_INSIGHTS_JOBS_BUCKET,
      ...emulatedLakeBuckets(process.env),
    ]) {
      try {
        await s3.send(new CreateBucketCommand({ Bucket: bucket }));
        console.log(`[bootstrap] created S3 bucket "${bucket}"`);
      } catch (err) {
        const name = /** @type {Error} */ (err).name;
        if (
          name === "BucketAlreadyOwnedByYou" ||
          name === "BucketAlreadyExists"
        ) {
          console.log(`[bootstrap] S3 bucket "${bucket}" already exists`);
        } else {
          throw err;
        }
      }
    }
  }

  return { tableName, queueUrl };
}

/**
 * @param {import("@aws-sdk/lib-dynamodb").DynamoDBDocumentClient} docDdb
 * @param {string} tableName
 */
async function seedLocalSiteCodes(docDdb, tableName) {
  await seedSiteCodes(docDdb, tableName, {
    includeInactive: true,
    includeLegacyLocalCode: true,
  });
}

/**
 * DynamoDB Local keeps persisted tables between runs, so create-table changes
 * need a small reconciliation path for indexes added after a developer's first
 * bootstrap.
 * @param {DynamoDBClient} ddb
 * @param {string} tableName
 * @returns {Promise<void>}
 */
export async function ensureLocalTableIndexes(ddb, tableName) {
  const description = await describeTable(ddb, tableName);
  const existing = new Set(
    description.Table?.GlobalSecondaryIndexes?.map((index) => index.IndexName),
  );
  const missing = (TABLE_SCHEMA.GlobalSecondaryIndexes ?? []).filter(
    (index) => !existing.has(index.IndexName),
  );

  for (const index of missing) {
    console.log(
      `[bootstrap] adding DynamoDB local index "${index.IndexName}" to "${tableName}"`,
    );
    try {
      await ddb.send(
        new UpdateTableCommand({
          TableName: tableName,
          AttributeDefinitions: attributeDefinitionsForIndex(index),
          GlobalSecondaryIndexUpdates: [{ Create: index }],
        }),
      );
    } catch (err) {
      // `npm run dev` starts the api, worker, and duplicates processes
      // together and each reconciles indexes, so the losers of that race see
      // the table busy or the index already present. Wait for it like the
      // winner does instead of taking the whole harness down.
      if (!indexCreationUnderway(/** @type {Error} */ (err))) throw err;
      console.log(
        `[bootstrap] DynamoDB local index "${index.IndexName}" is being added by another process`,
      );
    }
    await waitForIndex(ddb, tableName, index.IndexName);
  }
}

/**
 * Whether an UpdateTable failure means another process already started, or
 * finished, creating the same index.
 * @param {Error} err
 * @returns {boolean}
 */
function indexCreationUnderway(err) {
  return (
    err.name === "ResourceInUseException" ||
    err.name === "LimitExceededException" ||
    (err.name === "ValidationException" && /already exist/i.test(err.message))
  );
}

/**
 * @param {DynamoDBClient} ddb
 * @param {string} tableName
 * @returns {Promise<import("@aws-sdk/client-dynamodb").DescribeTableCommandOutput>}
 */
async function describeTable(ddb, tableName) {
  return ddb.send(new DescribeTableCommand({ TableName: tableName }));
}

/**
 * @param {import("@aws-sdk/client-dynamodb").GlobalSecondaryIndex} index
 * @returns {import("@aws-sdk/client-dynamodb").AttributeDefinition[]}
 */
function attributeDefinitionsForIndex(index) {
  const attributeNames = new Set(
    index.KeySchema?.map((key) => key.AttributeName).filter(Boolean),
  );
  return TABLE_SCHEMA.AttributeDefinitions.filter((attribute) =>
    attributeNames.has(attribute.AttributeName),
  );
}

/**
 * @param {DynamoDBClient} ddb
 * @param {string} tableName
 * @param {string | undefined} indexName
 * @returns {Promise<void>}
 */
async function waitForIndex(ddb, tableName, indexName) {
  const attempts = 80;
  for (let i = 1; i <= attempts; i += 1) {
    const description = await describeTable(ddb, tableName);
    const index = description.Table?.GlobalSecondaryIndexes?.find(
      (candidate) => candidate.IndexName === indexName,
    );
    if (index?.IndexStatus === "ACTIVE") return;
    await sleep(250);
  }
  throw new Error(
    `DynamoDB local index "${indexName}" on "${tableName}" was not active after ${attempts} attempts`,
  );
}
