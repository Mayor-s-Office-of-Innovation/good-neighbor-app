import {
  canRetryCareSubmission,
  careSessionReplaced,
  expiredCarePhoto,
  failedCareSubmission,
  nextCareStep,
  pendingCareSubmission,
  renewCarePhoto,
} from "../domain/care-submission.js";
import { showToast } from "../state/toasts.js";
import { t } from "../i18n/i18n.js";
import { getSite, listCareSubmissions, saveCareSubmission } from "../db.js";
import {
  createCareWork,
  presignCarePhoto,
  putMediaWithProgress,
} from "./api.js";

let careSummaryTimer;
const careCompletions = new Map();
function summarizeCareCompletion(siteId) {
  careCompletions.set(siteId, (careCompletions.get(siteId) || 0) + 1);
  clearTimeout(careSummaryTimer);
  careSummaryTimer = setTimeout(async () => {
    const site = await getSite().catch(() => null);
    const count = careCompletions.get(site?.siteId) || 0;
    careCompletions.clear();
    if (count > 1)
      showToast({
        title: t("notice.careBatch", { count }),
        message: "",
        key: `care:${site.siteId}`,
        tone: "success",
      });
  }, 1000);
}

const active = new Map();
const changed = () => window.dispatchEvent(new Event("caresubmissionschange"));

export async function enqueueCareSubmission(draft) {
  const site = await getSite();
  if (!site?.siteId || site.siteId !== draft.siteId)
    throw new Error("Site changed");
  const record = pendingCareSubmission(
    draft,
    site.deviceId,
    new Date().toISOString(),
  );
  // Only return to the list once the blobs and submission are durably committed.
  await withWorkLock(site.siteId, record.workId, () =>
    saveCareSubmission(record, draft.editing ? "edit" : "insert", site),
  );
  changed();
  void retryCareSubmission(record.workId);
}

function withWorkLock(siteId, workId, run) {
  return globalThis.navigator?.locks
    ? navigator.locks.request(`care:${siteId}:${workId}`, run)
    : run();
}

export async function retryCareSubmission(workId) {
  const site = await getSite().catch(() => null);
  if (!site) return;
  const key = `${site.siteId}:${workId}`;
  if (active.has(key)) return active.get(key);
  const run = async () => {
    const record = (await listCareSubmissions(site.siteId)).find(
      (r) => r.workId === workId,
    );
    if (!canRetryCareSubmission(record, site)) return;
    await submit(record, site);
  };
  // Serialize across tabs as well as inside one app instance.
  const promise = withWorkLock(site.siteId, workId, run)
    .catch(() => {
      /* Durable record remains available for recovery. */
    })
    .finally(() => active.delete(key))
    .then(async () => {
      // A rebind's recovery is turned away above while this run is still
      // listed, and this run stops once its session is gone. Without a second
      // offer the work would wait for the next page load or visit to the list.
      if (careSessionReplaced(site, await getSite().catch(() => null)))
        return retryCareSubmission(workId);
    });
  active.set(key, promise);
  return promise;
}

async function submit(record, binding) {
  const options = {
    originSiteId: record.siteId,
    originSession: {
      deviceId: binding.deviceId,
      localSessionId: binding.localSessionId,
    },
    signal: AbortSignal.timeout(120000),
  };
  const persist = () => saveCareSubmission(record, "update", binding);
  record.status = "pending";
  await persist();
  changed();
  let renewals = 0;
  try {
    for (;;) {
      try {
        if (!canRetryCareSubmission(record, await getSite(), binding)) return;
        const step = nextCareStep(record);
        if (step.action === "invalid-photos") {
          // Preserve the damaged record until the user explicitly saves an edit.
          record.status = "failed";
          record.editable = true;
          await persist();
          return;
        }
        if (step.action === "upload") {
          const entry = record.files[step.index];
          const reservation = await presignCarePhoto(
            record.workId,
            {
              photoId: entry.photoId,
              contentType: entry.file.type,
              contentLength: entry.file.size,
            },
            options,
          );
          if (!canRetryCareSubmission(record, await getSite(), binding)) return;
          try {
            await putMediaWithProgress(
              reservation.uploadUrl,
              entry.file,
              reservation.uploadHeaders,
              () => {},
              options.signal,
            );
          } catch (error) {
            if (error?.status !== 412) throw error;
          }
          entry.uploaded = true;
          await persist();
          continue;
        }
        if (step.action === "checkpoint") {
          record.payload = step.payload;
          await persist();
          continue;
        }
        const result = await createCareWork(step.payload, options);
        record.work = result.work;
        record.status = "saved";
        record.files = [];
        await persist();
        if ((await getSite())?.siteId === record.siteId)
          summarizeCareCompletion(record.siteId);
        return;
      } catch (error) {
        const index = expiredCarePhoto(record, error, renewals);
        if (index === -1) throw error;
        record = renewCarePhoto(record, index, crypto.randomUUID());
        renewals++;
        await persist();
      }
    }
  } catch (error) {
    record = failedCareSubmission(record, error);
    await persist();
  } finally {
    changed();
  }
}

export async function recoverCareSubmissions() {
  try {
    const site = await getSite();
    if (!site) return;
    for (const record of await listCareSubmissions(site.siteId)) {
      if (record.status === "pending") void retryCareSubmission(record.workId);
    }
    changed();
  } catch {
    /* Storage failure must not prevent app startup. */
  }
}

export function startCareSubmissionRecovery() {
  const resume = () => {
    void recoverCareSubmissions();
  };
  window.addEventListener("connectionretry", resume);
  window.addEventListener("pageshow", resume);
  window.addEventListener("sitebound", resume);
  resume();
}
