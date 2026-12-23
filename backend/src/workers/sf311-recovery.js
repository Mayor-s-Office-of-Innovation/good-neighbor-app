import {
  attachImagesToServiceRequest,
  executeAppActions,
  sameAppAction,
} from "../analysis/guidance/app-actions.js";
import { evidenceDeletionKey } from "../analysis/guidance/evidence-deletion.js";
import { getConfig } from "../config.js";
import {
  createSf311Client,
  GOOD_NEIGHBOR_AGENCY,
  sourceRequestId,
} from "../integrations/sf311-client.js";
import { recoveryVersion } from "../domain/sf311-recovery.js";
import { isSimulated311Ticket } from "../domain/deliberate-311.js";

/** @typedef {Record<string,any>} Row */
/** @typedef {import("../analysis/guidance/app-actions.js").AppActionResult} Result */
/** Run only the approved operation. Never route an attachment or closure
 * through the normal creation workflow.
 * @param {{task:Row, job:Row, results:Result[], checkpoint:(result:Result)=>Promise<void>, read:(key:{pk:string,sk:string})=>Promise<Row|undefined>}} context
 * @returns {Promise<Result>}
 */
export async function executeRecovery({
  task,
  job,
  results,
  checkpoint,
  read,
}) {
  const {
    siteId,
    taskId,
    recoveryAction: action,
    expectedService: serviceCode,
  } = job;
  const filing = results.find((r) => r.code === "create_311_ticket");
  const tickets = /** @type {Row[]} */ (filing?.payload?.tickets || []);
  const ticket = tickets[0];
  if (
    recoveryVersion(task) !== job.expectedTask ||
    !/^\d+(?:\.\d+)+$/.test(serviceCode) ||
    !filing ||
    tickets.length !== 1 ||
    task.recoveryId !== job.recoveryId ||
    task.status !== job.expectedState ||
    task.sf311Retired ||
    task.taskId !== taskId ||
    task.inProgressActionKind === "311_filed" ||
    filing.payload?.executionTrigger !== "task_created" ||
    ticket.serviceCode !== serviceCode ||
    ticket.sourceRequestId !== job.expectedSource ||
    ticket.srNum !== job.expectedSr ||
    String(ticket.responsibleAgency) !== GOOD_NEIGHBOR_AGENCY ||
    isSimulated311Ticket(ticket) ||
    recoveryVersion(task.appActionResults) !== job.expectedResults ||
    recoveryVersion(results) !== job.expectedResults
  )
    throw new Error("recovery_changed");
  const config = getConfig();
  const context = {
    tableName: config.dynamoTable,
    siteId,
    taskId,
    onCheckpoint: checkpoint,
  };
  const now = new Date();
  if (action === "resolve" || action === "cancel") {
    const cancel = action === "cancel";
    if (
      !ticket.srNum ||
      (cancel
        ? task.status !== "superseded" ||
          task.supersessionReason !== "issue_deleted"
        : task.status !== "completed" || task.completionMethod === "311_filed")
    )
      throw new Error("recovery_changed");
    // The SR exists even if a photo failed. The eligibility projection is
    // transient. Never mark an unconfirmed attachment as delivered.
    const [result] = await executeAppActions(
      [
        {
          code: "close_311_ticket",
          payload: { closedReasonCode: cancel ? "3" : "1" },
        },
      ],
      {
        ...context,
        priorResults: [
          { ...filing, status: "submitted" },
          ...results.filter((r) => r.code === "close_311_ticket"),
        ],
      },
    );
    return result;
  }
  if (!["open", "in_progress"].includes(task.status))
    throw new Error("recovery_changed");
  const current = { ...task, ...task.silent311Snapshot };
  for (const id of current.sourceArtifactIds || []) {
    if (await read(evidenceDeletionKey(siteId, current.checkId, id)))
      throw new Error("recovery_changed");
  }
  if (action === "retry") {
    if (
      ticket.srNum ||
      ticket.creationState !== "rejected" ||
      (Array.isArray(filing.payload?.resolvedServiceCodes) &&
        filing.payload.resolvedServiceCodes.length > 1) ||
      task.actionOverride ||
      !current.appActions?.some((/** @type {any} */ a) =>
        sameAppAction(a, filing),
      ) ||
      sourceRequestId({ taskId, serviceCode }) !== job.expectedSource
    )
      throw new Error("recovery_changed");
    // Pin the original target even if the classifier would now choose another.
    const payload = {
      ...filing.payload,
      serviceCodeOrAction: serviceCode,
      responsibleAgencyCode: GOOD_NEIGHBOR_AGENCY,
    };
    const restore = (/** @type {Result} */ result) => ({
      ...result,
      payload: {
        ...result.payload,
        serviceCodeOrAction: filing.payload?.serviceCodeOrAction,
      },
    });
    const [result] = await executeAppActions(
      [{ code: "create_311_ticket", payload }],
      {
        ...context,
        task: current,
        trigger: "task_created",
        priorResults: [{ ...filing, payload }],
        onCheckpoint: (r) => checkpoint(restore(r)),
      },
    );
    return restore(result);
  }
  if (
    action !== "photo" ||
    !ticket.srNum ||
    !task.sourceArtifactIds?.includes(job.expectedArtifact)
  )
    throw new Error("recovery_changed");
  const prior = /** @type {Row[]} */ (ticket.attachments || []);
  const missing = prior.filter((a) => a.status !== "submitted");
  const artifact = await read({
    pk: job.pk,
    sk: `CHECK#${task.checkId}#ART#${job.expectedArtifact}`,
  });
  if (
    missing.length !== 1 ||
    !["failed", "pending"].includes(missing[0].status) ||
    missing[0].artifactId !== job.expectedArtifact ||
    !artifact?.s3Key ||
    artifact.s3Key !== missing[0].s3Key ||
    !artifact.contentType?.startsWith("image/")
  )
    throw new Error("recovery_changed");
  const update = (/** @type {Row[]} */ attachments) => {
    const ok = attachments.every((a) => a.status === "submitted");
    return {
      code: filing.code,
      externalId: ticket.srNum,
      recordedAt: now.toISOString(),
      status: ok ? "submitted" : "failed",
      ...(!ok ? { reason: "attachment_submission_failed" } : {}),
      payload: { ...filing.payload, tickets: [{ ...ticket, attachments }] },
    };
  };
  return update(
    await attachImagesToServiceRequest({
      sf311: createSf311Client({ config }),
      config,
      srNum: ticket.srNum,
      nowDate: now,
      artifacts: [{ artifactId: job.expectedArtifact, s3Key: artifact.s3Key }],
      // A pending intent may already have reached HUB. The shared helper
      // reconciles its original URL hash and never resends on a lookup miss.
      priorAttachments: prior,
      onCheckpoint: (a) => checkpoint(update(a)),
    }),
  );
}
