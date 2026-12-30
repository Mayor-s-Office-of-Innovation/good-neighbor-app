import { handler as applySiteRules } from "../workers/site-rules.js";
import { sendRequirementReminders } from "../workers/requirement-reminders.js";
import { handler as updateMediaThumbnail } from "../workers/update-media-thumbnail.js";
import { handler as sf311Job } from "../workers/sf311-job.js";
import { expireComplianceTerms } from "../workers/expire-compliance-terms.js";
// Event-source entrypoint for the async worker. The demo /submissions, artifact
// analysis uses a dedicated SQS queue and Lambda; background jobs use the
// submissions queue. Both Lambdas reuse this dispatcher. A filtered DynamoDB
// stream also invokes the background Lambda to dispatch durable outbox rows.
// Records run concurrently and `batchItemFailures` ensures only failures are
// redriven by the originating event source.

import { handler as processSubmission } from "../workers/process-submission.js";
import { handler as analyzeArtifact } from "../workers/analyze-artifact.js";
import { handler as reconcileSiteRevocation } from "../workers/reconcile-site-revocation.js";
import { handler as dispatchRevocationOutbox } from "../workers/dispatch-revocation-outbox.js";
import { handler as generateComplianceLetter } from "../workers/generate-compliance-letter.js";
import { handler as translateArtifact } from "../workers/translate-artifact.js";
import { handler as analyzeComplaint } from "../workers/analyze-complaint.js";
import { TRANSLATE_MESSAGE_TYPE } from "../analysis/translate-enqueue.js";
import { logServerError } from "../lib/log-server-error.js";
import { logSf311JobError } from "../integrations/sf311-observability.js";

/**
 * Pick the worker for a message by its shape (mirrors local-worker.mjs
 * `pickHandler`). The register handler enqueues an analyze message carrying
 * `artifactId` plus either `s3Key` (photo) or `text` (description); the demo
 * /submissions flow carries neither. Anything without an artifact goes to the
 * submission handler.
 * @param {string | undefined} body
 * @returns {import("aws-lambda").SQSHandler}
 */
function pickHandler(body) {
  try {
    const msg = JSON.parse(body ?? "");
    if (msg?.type === "apply_site_rules") return applySiteRules;
    if (msg?.type === "update_media_thumbnail") return updateMediaThumbnail;
    if (msg?.type === "sf311_job") return sf311Job;
    if (msg?.type === "reconcile_site_revocation") {
      return reconcileSiteRevocation;
    }
    if (msg?.type === "generate_compliance_letter") {
      return generateComplianceLetter;
    }
    if (msg?.type === TRANSLATE_MESSAGE_TYPE) {
      return translateArtifact;
    }
    if (msg?.type === "analyze_complaint") {
      return analyzeComplaint;
    }
    if (
      typeof msg?.artifactId === "string" &&
      (typeof msg?.s3Key === "string" || typeof msg?.text === "string")
    ) {
      return analyzeArtifact;
    }
  } catch {
    // Non-JSON body → fall through to the submission handler.
  }
  return processSubmission;
}

/**
 * @param {import("aws-lambda").SQSEvent | import("aws-lambda").DynamoDBStreamEvent | { type: "expire_compliance_terms"|"requirement_reminders" }} event
 * @param {import("aws-lambda").Context} context
 */
export const handler = async (event, context) => {
  if ("type" in event && event.type === "requirement_reminders") {
    await sendRequirementReminders();
    return { batchItemFailures: [] };
  }
  if ("type" in event && event.type === "expire_compliance_terms") {
    await expireComplianceTerms();
    return { batchItemFailures: [] };
  }
  if (!("Records" in event)) throw new Error("Unsupported worker event");
  // Node.js 24 rejects entrypoints with a third (callback) parameter. The
  // workers return promises; this shim only satisfies their legacy AWS types.
  const callback = () => {};
  // Fan out: each record is an independent unit of work whose latency is almost
  // entirely the remote analyzer call, so process the whole batch CONCURRENTLY and
  // await it together — batch wall-clock ≈ the slowest record, not the sum.
  // (This loop previously awaited each record in series, which serialized the
  // per-artifact analyzer calls: a 3-photo check paid ~3× one ~11s call ≈ 33s.)
  const settled = await Promise.allSettled(
    event.Records.map((record) => {
      if (record.eventSource === "aws:dynamodb") {
        return dispatchRevocationOutbox(
          /** @type {import("aws-lambda").DynamoDBStreamEvent} */ ({
            Records: [record],
          }),
          context,
          callback,
        );
      }
      const sqsRecord = /** @type {import("aws-lambda").SQSRecord} */ (record);
      const fn = pickHandler(sqsRecord.body);
      return fn(
        /** @type {import("aws-lambda").SQSEvent} */ ({ Records: [sqsRecord] }),
        context,
        callback,
      );
    }),
  );

  // Preserve both returned partial failures and thrown failures; the rest are
  // acknowledged and never redelivered. Requires the event-source mapping's
  // `function_response_types = ["ReportBatchItemFailures"]`.
  /** @type {{ itemIdentifier: string }[]} */
  const batchItemFailures = [];
  settled.forEach((result, index) => {
    if (result.status === "rejected") {
      const failedRecord = event.Records[index];
      const messageId =
        ("messageId" in failedRecord ? failedRecord.messageId : undefined) ??
        ("dynamodb" in failedRecord
          ? failedRecord.dynamodb?.SequenceNumber
          : undefined) ??
        "";
      // Structured error convention (logServerError) — groupable + alarmable;
      // then batchItemFailures drives the SQS redrive as before.
      const is311 =
        "body" in failedRecord && pickHandler(failedRecord.body) === sf311Job;
      if (is311) {
        const record = /** @type {import("aws-lambda").SQSRecord} */ (
          failedRecord
        );
        logSf311JobError(result.reason, {
          messageId,
          attempt: Number(record.attributes?.ApproximateReceiveCount),
        });
      } else {
        logServerError(`worker ${messageId}`, result.reason, {
          extra: { messageId },
        });
      }
      batchItemFailures.push({ itemIdentifier: messageId });
    } else if (result.value?.batchItemFailures) {
      // Child handlers may catch record errors and resolve with a partial-batch
      // response. Dropping that response acknowledges failed work to SQS.
      batchItemFailures.push(...result.value.batchItemFailures);
    }
  });

  return { batchItemFailures };
};
