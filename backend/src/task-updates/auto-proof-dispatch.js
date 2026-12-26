import { autoProofEnabled } from "./auto-proof-rollout.js";
import { SendMessageCommand } from "@aws-sdk/client-sqs";

/** @typedef {Record<string, any>} Row */
/** @param {Row | undefined} header */
export function clearPerimeter(header) {
  return (
    header?.flowType === "perimeter" &&
    header.status === "completed" &&
    header.issueCount === 0 &&
    header.photoCount > 0
  );
}

/** @param {import("@aws-sdk/client-sqs").SQSClient} sqs
 * @param {Row} item
 * @param {string|undefined} previousStatus
 */
export async function dispatchAutoProof(sqs, item, previousStatus) {
  const queue = process.env.AUTO_PROOF_QUEUE_URL;
  if (
    !queue ||
    previousStatus === "completed" ||
    !item.pk?.startsWith("SITE#") ||
    !item.checkId ||
    item.sk !== `CHECK#${item.checkId}` ||
    !autoProofEnabled(item.pk.slice(5)) ||
    !clearPerimeter(item)
  )
    return;
  if (
    [process.env.DUPLICATE_QUEUE_URL, process.env.SQS_QUEUE_URL].includes(queue)
  )
    throw new Error("Expected dedicated auto-proof queue");
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queue,
      MessageBody: JSON.stringify({
        type: "auto_proof",
        siteId: item.pk.slice(5),
        checkId: item.checkId,
      }),
    }),
    { abortSignal: AbortSignal.timeout(2000) },
  );
}
