import { getConfig } from "../config.js";
import { getObjectBytes } from "../s3.js";
import { imageSourceFor } from "../lib/media-display.js";
import { downscaleImage } from "../media/downscale.js";
import { analysisKey, artifactKey } from "../handlers/keys.js";
import {
  readRow,
  verifyPhoto,
  candidatesForPhoto,
} from "../analysis/site-exceptions.js";
import { finishReview } from "../analysis/site-rule-review.js";

/** @param {{siteId:string,checkId:string,artifactId:string,analysisGeneration:string}} job */
export async function applySiteRules({
  siteId,
  checkId,
  artifactId,
  analysisGeneration,
}) {
  const { dynamoTable: table, uploadBucket } = getConfig();
  const item = await readRow(table, analysisKey(siteId, checkId, artifactId));
  const review = item?.siteRuleReview;
  if (!item || !review || item.analysisGeneration !== analysisGeneration)
    return;
  const artifact = await readRow(
    table,
    artifactKey(siteId, checkId, artifactId),
  );
  if (!artifact || artifact.analysisGeneration !== analysisGeneration) return;
  /** @type {Record<string,any>[]} */
  let matches = [];
  try {
    const refs =
      Date.now() < review.expiresAt && candidatesForPhoto(table, siteId);
    if (refs && artifact.s3Key) {
      const object = await getObjectBytes({
        bucket: uploadBucket,
        key: imageSourceFor(artifact).key,
      });
      if (object.bytes.length > 10 * 1024 * 1024)
        throw new Error("Oversized source");
      const { bytes } = await downscaleImage(
        object.bytes,
        object.contentType ?? "application/octet-stream",
      );
      const deadlineMs = Math.min(90000, review.expiresAt - Date.now() - 2000);
      if (deadlineMs > 0)
        matches = await verifyPhoto(
          table,
          siteId,
          bytes,
          review.entries.map((/** @type {any} */ e) => e.concern),
          refs.then((rows) =>
            rows.filter(
              (row) => !row.sk || row.sk.split("#")[2] <= item.analyzedAt,
            ),
          ),
          { deadlineMs, attempts: 2 },
        );
    }
  } catch (error) {
    console.warn({
      event: "site_rules_unavailable",
      name: error instanceof Error ? error.name : "Unknown",
    });
  }
  await finishReview(table, siteId, item, matches);
}

/** @type {import("aws-lambda").SQSHandler} */
export const handler = async (event) => {
  for (const record of event.Records)
    await applySiteRules(JSON.parse(record.body));
};
