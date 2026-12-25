import { autoProofEnabled } from "../task-updates/auto-proof-rollout.js";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import {
  getAutoProofApiKey,
  resetAnalyzerApiKeyCache,
} from "../analysis/api-key.js";
import { prepareImage } from "../analysis/duplicates/image-features.js";
import { preparedRetention } from "../analysis/duplicates/prepared-retention.js";
import { imageSourceFor } from "../lib/media-display.js";
import { DownscaleError } from "../media/downscale.js";
import { headObject, getObjectBytes } from "../s3.js";
import { autoProof } from "../task-updates/auto-proof.js";

/** @param {string} table @param {{pk:string,sk:string}} key */
async function get(table, key) {
  return (
    await ddb.send(
      new GetCommand({ TableName: table, Key: key, ConsistentRead: true }),
    )
  ).Item;
}

/** Prepare in memory only. No duplicate cache reads, writes or locks.
 * @param {Record<string,any>} row */
async function loadImage(row) {
  const bucket = process.env.S3_UPLOAD_BUCKET;
  if (!bucket) throw new Error("Missing proof bucket");
  try {
    const metadata = await headObject({ bucket, key: row.s3Key });
    if (
      preparedRetention(metadata.lastModified).expired ||
      (metadata.contentLength ?? 0) > 10 * 1024 * 1024
    )
      return {};
    const source = imageSourceFor(row);
    const { bytes } = await getObjectBytes({ bucket, key: source.key });
    return await prepareImage(bytes, source.contentType);
  } catch (error) {
    if (
      error instanceof DownscaleError ||
      (error instanceof Error && ["NoSuchKey", "NotFound"].includes(error.name))
    )
      return {};
    throw error;
  }
}

/** @param {Record<string,any>} request */
export async function compareProof(request) {
  const base = process.env.AUTO_PROOF_BASE_URL;
  if (!base || request.purpose !== "litter_resolution")
    throw new Error("Invalid auto-proof configuration or request");
  const endpoint = new URL(
    "v1/auto-proof",
    base.endsWith("/") ? base : base + "/",
  );
  if (
    endpoint.protocol !== "https:" &&
    !(
      endpoint.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(endpoint.hostname)
    )
  )
    throw new Error("Auto-proof requires TLS or loopback");
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(28000),
    headers: {
      "content-type": "application/json",
      "x-api-key": await getAutoProofApiKey(),
    },
    body: JSON.stringify(request),
  });
  // Inconclusive model output is a non-match. Infrastructure failures retry via SQS.
  if (!response.ok) {
    await response.body?.cancel();
    if (
      (response.status === 401 || response.status === 403) &&
      process.env.AUTO_PROOF_API_KEY_SECRET_ARN
    )
      resetAnalyzerApiKeyCache(process.env.AUTO_PROOF_API_KEY_SECRET_ARN);
    if (response.status === 422) return { proven: false };
    throw new Error("Auto-proof HTTP " + response.status);
  }
  return response.json();
}

/** @type {import("aws-lambda").SQSHandler} */
export const handler = async (event) => {
  const table = process.env.DYNAMO_TABLE;
  if (!table) throw new Error("Missing proof table");
  const batchItemFailures = [];
  for (const record of event.Records) {
    try {
      const job = JSON.parse(record.body);
      if (job.type !== "auto_proof" || !job.siteId || !job.checkId)
        throw new Error("Unexpected proof message");
      if (!autoProofEnabled(job.siteId)) continue;
      await autoProof({
        table,
        siteId: job.siteId,
        checkId: job.checkId,
        get,
        loadImage,
        compare: compareProof,
      });
    } catch (error) {
      console.error("Auto-proof job failed", {
        messageId: record.messageId,
        errorName: error instanceof Error ? error.name : "Unknown",
      });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
};
