import {
  hasRegisteredArtifact,
  needsRegistrationRepair,
} from "./check-completion.js";
import { nextRecovery } from "./evidence-retry.js";

/**
 * @typedef {{ stage?: string, state?: string, attempts?: number, nextAttemptAt?: number }} Recovery
 * @typedef {{ status?: string, artifactId?: string, s3Key?: string, bytesUploaded?: boolean,
 *   putUncertain?: boolean, contentType?: string, contentLength?: number }} Upload
 * @typedef {{ artifactId?: string, status?: string, analysisGeneration?: string, retryable?: boolean, shotType?:string,
 *   error?: { code?: string, message?: string }, georeferencedAddress?: string }} Result
 * @typedef {{ status?: string, artifactId?: string, recovery?: Recovery, restartRequestId?: string,
 *   serverGeneration?: string, repairingRegistration?: boolean, sourceAnalysis?: Result,
 *   stages?: Record<string,string> }} Analysis
 * @typedef {{ kind?: string, upload?: Upload, analysis?: Analysis, deletionPending?: boolean }} Evidence
 * @typedef {{ name?: string, status?: number, body?: {code?: string}, leg?: string, retryAfterMs?: number }} Failure
 * @typedef {{ type:"start", manual:boolean, requestId?:string }
 *   | { type:"lookup", artifacts:{artifactId:string, analysisGeneration?:string}[] }
 *   | { type:"restarted" }
 *   | { type:"header", textId?:string }
 *   | { type:"checkpoint" | "registered", upload:Upload }
 *   | { type:"saved", artifactId:string }
 *   | { type:"analysis", result:Result }
 *   | { type:"guidance", checkId:string, assessment:object, conditions:object[], tasks:object[] }
 *   | { type:"failed", error:Failure, online:boolean, saved?:boolean, startedAt:number, sample:number }} EvidenceEvent
 * @typedef {{ action: "wait" | "lookup" | "restart" | "transfer" | "photo" | "text" | "save" |
 *   "observe" | "cached" | "evaluate" | "done" | "stop",
 *   patch?: {upload?: Upload, analysis?: Analysis & Record<string,unknown>} }} EvidenceStep
 */

/**
 * The item is the durable state. Apply only the returned patch so an independent
 * location fix or card edit survives. A save action must finish before advancing.
 * @param {Evidence} item
 * @param {EvidenceEvent} event
 * @param {number} nowMs
 * @returns {EvidenceStep}
 */
export function transitionEvidence(item, event, nowMs) {
  if (item.deletionPending) return { action: "wait" };
  const { analysis = {}, upload } = item;
  const { recovery, serverGeneration, restartRequestId, sourceAnalysis } =
    analysis;
  const repair =
    needsRegistrationRepair(item) ||
    ((analysis.repairingRegistration || sourceAnalysis?.artifactId) &&
      !hasRegisteredArtifact(item));
  /**
   * @param {EvidenceStep["action"]} action
   * @param {Analysis & Record<string,unknown>} fields
   * @returns {EvidenceStep}
   */
  function update(action, fields) {
    return { action, patch: { analysis: { ...analysis, ...fields } } };
  }
  switch (event.type) {
    case "start": {
      // The saved request belongs to the exhausted server generation, even
      // when the last failure was saving that request on the device.
      const restart =
        serverGeneration &&
        (restartRequestId ||
          (event.manual && ["analyze", "restart"].includes(recovery?.stage)));
      return update(repair ? "lookup" : restart ? "restart" : "transfer", {
        status: "queued",
        localSaveConfirmed: true,
        ...(repair ? { repairingRegistration: true } : {}),
        ...(restart
          ? { restartRequestId: restartRequestId || event.requestId }
          : {}),
        recovery: {
          ...recovery,
          ...(event.manual ? { attempts: 0 } : {}),
          state: "working",
          nextAttemptAt: undefined,
        },
      });
    }
    case "lookup": {
      const known = upload?.artifactId || sourceAnalysis?.artifactId;
      const match =
        known && event.artifacts.find((a) => a.artifactId === known);
      // Re-registering with the same ID does not validate an old result.
      if (!match) return update("transfer", { sourceAnalysis: undefined });
      const cached =
        sourceAnalysis?.artifactId === known &&
        (!match.analysisGeneration ||
          match.analysisGeneration === sourceAnalysis.analysisGeneration);
      return {
        action: "transfer",
        patch: {
          analysis: {
            ...analysis,
            artifactId: known,
            sourceAnalysis: cached ? sourceAnalysis : undefined,
          },
          upload: { ...upload, status: "uploaded", artifactId: known },
        },
      };
    }
    case "restarted":
      return update("transfer", {
        sourceAnalysis: undefined,
        serverGeneration: undefined,
        restartRequestId: undefined,
      });
    case "header": {
      if (hasRegisteredArtifact(item)) {
        if (analysis.artifactId) return { action: "save" };
        return update("save", {
          artifactId: upload.artifactId,
          ...(upload.s3Key ? { s3Key: upload.s3Key } : {}),
        });
      }
      const text = item.kind === "text";
      return {
        action: text ? "text" : "photo",
        patch: {
          upload: {
            ...upload,
            status: "uploading",
            ...(text ? { artifactId: upload?.artifactId || event.textId } : {}),
          },
        },
      };
    }
    case "checkpoint":
      // Even a confirmed PUT is still only a reservation until registration.
      return {
        action: "save",
        patch: { upload: { ...event.upload, status: "uploading" } },
      };
    case "registered":
      return {
        action: "save",
        patch: {
          upload: { ...event.upload, status: "uploaded" },
          ...(event.upload.s3Key
            ? { analysis: { ...analysis, s3Key: event.upload.s3Key } }
            : {}),
        },
      };
    case "saved": {
      if (
        !hasRegisteredArtifact(item) ||
        (analysis.artifactId || upload?.artifactId) !== event.artifactId
      )
        return { action: "wait" };
      const cached =
        sourceAnalysis &&
        (sourceAnalysis.artifactId === event.artifactId ||
          (!sourceAnalysis.artifactId && !analysis.repairingRegistration));
      return update(cached ? "cached" : "observe", {
        status: "analyzing",
        artifactId: event.artifactId,
        stages: { ...analysis.stages, sent: new Date(nowMs).toISOString() },
      });
    }
    case "analysis": {
      const { result } = event;
      if (
        !analysis.artifactId ||
        (result.artifactId && result.artifactId !== analysis.artifactId)
      )
        return { action: "wait" };
      if (result.status && result.status !== "analyzed")
        return update("stop", {
          status: "failed",
          lastTriedAt: new Date(nowMs).toISOString(),
          recovery: {
            stage: "analyze",
            state: result.retryable === true ? "manual" : "blocked",
            attempts: 0,
          },
          serverGeneration: result.analysisGeneration || analysis.artifactId,
          repairingRegistration: undefined,
          error: result.error?.message || "Analysis failed.",
          failure: {
            leg: "analyze",
            uploaded: true,
            enqueued: true,
            backendError: true,
            code: result.error?.code,
          },
        });
      return update("evaluate", {
        sourceAnalysis: result,
        recovery: {
          stage: "evaluate",
          state: "working",
          attempts: recovery?.stage === "evaluate" ? recovery.attempts || 0 : 0,
        },
      });
    }
    case "guidance":
      return update("done", {
        status: "analyzed",
        repairingRegistration: undefined,
        recovery: undefined,
        checkId: event.checkId,
        georeferencedAddress: sourceAnalysis?.georeferencedAddress || "",
        assessment: event.assessment,
        conditions: event.conditions,
        tasks: event.tasks,
      });
    case "failed":
      if (event.error?.name === "AbortError") return { action: "wait" };
      return update("stop", {
        ...(repair ? { repairingRegistration: true } : {}),
        ...failurePatch(item, event, nowMs),
      });
  }
}

/**
 * @param {Evidence} item
 * @param {Extract<EvidenceEvent, {type:"failed"}>} event
 * @param {number} nowMs
 */
function failurePatch(item, event, nowMs) {
  const { error, online, startedAt, saved, sample } = event;
  const previous = item.analysis?.recovery;
  if (error?.leg === "storage")
    return {
      status: "failed",
      localSaveConfirmed: false,
      recovery: { stage: "storage", state: "manual", attempts: 0 },
    };
  const pending = error?.body?.code === "analyses_pending";
  if (!online || (error?.status === 0 && !pending))
    return {
      status: "waiting",
      localSaveConfirmed: saved,
      recovery: { ...previous, state: "waiting", nextAttemptAt: undefined },
      error: undefined,
      failure: undefined,
    };
  const stage = pending ? "observe" : error?.leg || "start";
  const recovery = nextRecovery(previous, stage, error, nowMs, sample);
  if (pending && recovery.state === "scheduled")
    recovery.nextAttemptAt = Math.max(recovery.nextAttemptAt, nowMs + 15_000);
  return {
    status:
      recovery.state === "scheduled"
        ? pending
          ? "analyzing"
          : "queued"
        : "failed",
    recovery,
    lastTriedAt: new Date(nowMs).toISOString(),
    failure: pending
      ? { leg: "analyze", uploaded: true, code: "analyses_pending" }
      : {
          leg: stage === "restart" ? "analyze" : stage,
          uploaded: item.upload?.status === "uploaded",
          waitedMs: nowMs - startedAt,
        },
  };
}

/**
 * A replayed DELETE may have succeeded before the client saw a reply. Only
 * a confirmed result allows the service to remove or restore the local card.
 * @param {{artifactId?:string, replay?:boolean}} intent
 * @param {{type:"saved" | "deleted"} | {type:"failed", error:Failure} |
 *   {type:"verified", artifacts?:{artifactId:string}[]}} event
 * @returns {"delete" | "remove" | "verify" | "restore" | "pending"}
 */
export function transitionRemoval(intent, event) {
  switch (event.type) {
    case "saved":
      return intent.artifactId ? "delete" : "remove";
    case "deleted":
      return "remove";
    case "failed": {
      const { status, body } = event.error || {};
      // The artifact may already be gone while its task cleanup is pending.
      if (body?.code === "EvidenceDeletionPending") return "pending";
      if (status === 404) return "remove";
      if (status >= 400 && status < 500 && ![408, 429].includes(status))
        return intent.replay ? "verify" : "restore";
      return "pending";
    }
    case "verified":
      if (!Array.isArray(event.artifacts)) return "pending";
      return event.artifacts.some((a) => a.artifactId === intent.artifactId)
        ? "restore"
        : "remove";
  }
}
