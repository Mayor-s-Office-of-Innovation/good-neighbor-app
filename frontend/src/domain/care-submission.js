/**
 * @typedef {{ siteId: string, deviceId: string, localSessionId?: string }} CareSession
 * @typedef {{ workId: string, siteId: string, deviceId: string, status: string,
 *   revision?: number, editable?: boolean }} CareReceipt
 * @typedef {{ workId: string, kind: string, note: string, createdAt?: string }} CareWork
 * @typedef {CareWork & {photoIds: string[]}} CarePayload
 * @typedef {{ photoId: string, uploaded?: boolean }} CarePhoto
 * @typedef {{status?: number, body?: {error?: string, photoId?: string}}} CareError
 */

/**
 * A correction keeps the event identity, but must upload and checkpoint its own content.
 * @template T
 * @param {CareWork & {siteId: string, editing?: boolean, revision?: number,
 *   files: {file: T, photoId: string}[]}} draft
 * @param {string} deviceId
 * @param {string} now
 */
export function pendingCareSubmission(draft, deviceId, now) {
  return {
    siteId: draft.siteId,
    deviceId,
    workId: draft.workId,
    kind: draft.kind,
    note: draft.note,
    createdAt: (draft.editing && draft.createdAt) || now,
    status: "pending",
    payload: null,
    revision: draft.revision,
    files: draft.files.map(({ file, photoId }) => ({
      file,
      photoId,
      uploaded: false,
    })),
  };
}

/**
 * @param {CareSession} record
 * @param {CareSession | null} site
 * @param {CareSession | null} [binding] The session that started this attempt.
 */
export function ownsCareSubmission(record, site, binding) {
  return Boolean(
    site?.siteId &&
      site.siteId === record.siteId &&
      site.deviceId === record.deviceId &&
      (!binding || site.localSessionId === binding.localSessionId),
  );
}

/**
 * A run stops when the session that began it is replaced. The work is then
 * offered to the present session, which takes it only if it owns it.
 * @param {{ localSessionId?: string }} binding The session that began the run.
 * @param {CareSession | null} site
 */
export function careSessionReplaced(binding, site) {
  return Boolean(
    site?.siteId && site.localSessionId !== binding.localSessionId,
  );
}

/**
 * @param {CareReceipt | undefined} record
 * @param {CareSession | null} site
 * @param {CareSession} [binding]
 */
export function canRetryCareSubmission(record, site, binding) {
  return Boolean(
    record &&
      record.status !== "saved" &&
      ownsCareSubmission(record, site, binding),
  );
}

/**
 * Compare with the record at the same storage key inside the write transaction.
 * Records from before versioning start at revision zero.
 * @param {CareReceipt | undefined} current
 * @param {CareReceipt} record
 * @param {string} mode
 */
export function canWriteCareSubmission(current, record, mode) {
  if (mode === "insert") return !current;
  if (
    !current ||
    current.deviceId !== record.deviceId ||
    (current.revision || 0) !== (record.revision || 0)
  )
    return false;
  return (
    mode !== "edit" ||
    (current.status === "failed" && Boolean(current.editable))
  );
}

/**
 * The photos of a stored record. A record that lost its list has none left
 * to send, which is not a reason to stop the queue.
 * @param {{ files?: unknown }} record
 * @returns {CarePhoto[]}
 */
function photosOf(record) {
  return Array.isArray(record.files) ? record.files : [];
}

/**
 * A saved payload may already have been accepted. Replay it verbatim, even
 * when local upload flags are stale or a legacy payload omits createdAt.
 * @param {CareWork & {files: CarePhoto[], payload?: CarePayload | null}} record
 * @returns {{action:"upload", index:number} | {action:"checkpoint" | "send", payload:CarePayload}}
 */
export function nextCareStep(record) {
  if (record.payload) return { action: "send", payload: record.payload };
  const files = photosOf(record);
  const index = files.findIndex((entry) => !entry?.uploaded);
  if (index !== -1) return { action: "upload", index };
  return {
    action: "checkpoint",
    payload: {
      workId: record.workId,
      ...(record.createdAt ? { createdAt: record.createdAt } : {}),
      kind: record.kind,
      note: record.note,
      photoIds: files.map((entry) => entry.photoId),
    },
  };
}

/**
 * @param {{ files: CarePhoto[] }} record
 * @param {CareError} error
 * @param {number} renewals
 */
export function expiredCarePhoto(record, error, renewals) {
  const { error: code, photoId } = error?.body ?? {};
  if (
    renewals >= 5 ||
    !photoId ||
    !["upload_expired", "photo_expired"].includes(code)
  )
    return -1;
  return photosOf(record).findIndex((entry) => entry?.photoId === photoId);
}

/**
 * @template {{files: CarePhoto[]}} T
 * @param {T} record
 * @param {number} index
 * @param {string} photoId
 */
export function renewCarePhoto(record, index, photoId) {
  const files = photosOf(record).slice();
  files[index] = { ...files[index], photoId, uploaded: false };
  return { ...record, files, payload: null };
}

/**
 * @template {{payload?: CarePayload | null}} T
 * @param {T} record
 * @param {CareError} error
 */
export function failedCareSubmission(record, error) {
  const editable = error?.status === 400 || error?.status === 422;
  return {
    ...record,
    status: "failed",
    editable,
    payload: editable ? null : record.payload,
  };
}
