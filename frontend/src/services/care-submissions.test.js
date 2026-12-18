import { beforeEach, afterEach, expect, it, vi } from "vitest";
vi.mock("../db.js", () => ({
  getSite: vi.fn(),
  listCareSubmissions: vi.fn(),
  saveCareSubmission: vi.fn(),
}));
vi.mock("./api.js", () => ({
  createCareWork: vi.fn(),
  presignCarePhoto: vi.fn(),
  putMediaWithProgress: vi.fn(),
}));
vi.mock("../state/toasts.js", () => ({ showToast: vi.fn() }));
import { getSite, listCareSubmissions, saveCareSubmission } from "../db.js";
import {
  canWriteCareSubmission,
  ownsCareSubmission,
} from "../domain/care-submission.js";
import {
  createCareWork,
  presignCarePhoto,
  putMediaWithProgress,
} from "./api.js";
let records, service;
const draft = () => ({
  siteId: "site",
  workId: "work",
  kind: "power_washed",
  note: "",
  files: [
    { photoId: "photo", file: new Blob(["photo"], { type: "image/jpeg" }) },
  ],
});
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  records = new Map();
  vi.stubGlobal("window", { dispatchEvent: vi.fn() });
  vi.stubGlobal("navigator", {});
  vi.mocked(getSite).mockResolvedValue({ siteId: "site", deviceId: "device" });
  vi.mocked(listCareSubmissions).mockImplementation(async (site) =>
    [...records.values()]
      .filter((r) => r.siteId === site)
      .map((r) => structuredClone(r)),
  );
  vi.mocked(saveCareSubmission).mockImplementation(
    async (r, mode = "insert", binding = null) => {
      // As in db.js: the write is refused once the session no longer owns it.
      if (!ownsCareSubmission(r, await getSite(), binding))
        throw new Error("Care submission session changed");
      const current = records.get(r.workId);
      if (!canWriteCareSubmission(current, r, mode))
        throw Object.assign(new Error("Care submission changed"), {
          code: "care_conflict",
        });
      r.revision = (current?.revision || 0) + 1;
      records.set(r.workId, structuredClone(r));
    },
  );
  vi.mocked(presignCarePhoto).mockResolvedValue({
    photoId: "photo",
    uploadUrl: "https://upload",
    uploadHeaders: {},
  });
  vi.mocked(putMediaWithProgress).mockResolvedValue(undefined);
  vi.mocked(createCareWork).mockResolvedValue({
    work: {
      workId: "work",
      kind: "power_washed",
      note: "",
      createdAt: new Date().toISOString(),
    },
  });
  service = await import("./care-submissions.js");
});
afterEach(() => vi.unstubAllGlobals());
it("durably stores blobs and returns while uploads are still pending", async () => {
  let finish = () => {};
  vi.mocked(putMediaWithProgress).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(undefined);
      }),
  );
  await service.enqueueCareSubmission(draft());
  await vi.waitFor(() => expect(putMediaWithProgress).toHaveBeenCalledOnce());
  expect(records.get("work").files[0].file.size).toBe(5);
  expect(createCareWork).not.toHaveBeenCalled();
  finish();
  await service.retryCareSubmission("work");
  expect(records.get("work").status).toBe("saved");
  expect(records.get("work").files).toEqual([]);
});
it("replays an uncertain create unchanged after reopening", async () => {
  const session = { deviceId: "device", localSessionId: "original" };
  vi.mocked(getSite).mockResolvedValue({ siteId: "site", ...session });
  vi.mocked(createCareWork).mockRejectedValueOnce(new Error("lost response"));
  await service.enqueueCareSubmission(draft());
  await service.retryCareSubmission("work");
  expect(records.get("work").status).toBe("failed");
  const payload = structuredClone(records.get("work").payload);
  expect(payload.createdAt).toBe(records.get("work").createdAt);
  vi.resetModules();
  service = await import("./care-submissions.js");
  await service.retryCareSubmission("work");
  expect(createCareWork).toHaveBeenLastCalledWith(
    payload,
    expect.objectContaining({ originSiteId: "site", originSession: session }),
  );
  expect(putMediaWithProgress).toHaveBeenCalledOnce();
  expect(records.get("work").status).toBe("saved");
});
it("recovers a pending submission from persistent storage", async () => {
  records.set("work", {
    ...draft(),
    deviceId: "device",
    status: "pending",
    payload: null,
  });
  await service.recoverCareSubmissions();
  await service.retryCareSubmission("work");
  expect(records.get("work").status).toBe("saved");
});
it.each([
  ["missing", {}],
  ["null", { files: null }],
  ["object", { files: { 0: draft().files[0] } }],
  ["string", { files: "broken" }],
])(
  "preserves the draft when the photo list is invalid (%s)",
  async (_, fields) => {
    const record = {
      siteId: "site",
      deviceId: "device",
      workId: "work",
      kind: "power_washed",
      note: "Synthetic offline note",
      createdAt: "2026-12-04T07:55:00.000Z",
      status: "pending",
      payload: null,
      ...fields,
    };
    records.set("work", record);
    await service.retryCareSubmission("work");
    expect(records.get("work").status).toBe("failed");
    await service.retryCareSubmission("work");
    expect(createCareWork).not.toHaveBeenCalled();
    expect(presignCarePhoto).not.toHaveBeenCalled();
    expect(records.get("work")).toEqual({
      ...record,
      status: "failed",
      editable: true,
      revision: expect.any(Number),
    });
  },
);
it("submits a deliberately empty photo list", async () => {
  await service.enqueueCareSubmission({ ...draft(), files: [] });
  await service.retryCareSubmission("work");
  expect(createCareWork).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ photoIds: [] }),
    expect.anything(),
  );
  expect(records.get("work").status).toBe("saved");
});
it("replays the frozen photo IDs even when the local file list is missing", async () => {
  const payload = {
    workId: "work",
    kind: "power_washed",
    note: "",
    photoIds: ["photo"],
  };
  records.set("work", {
    ...payload,
    siteId: "site",
    deviceId: "device",
    status: "pending",
    payload,
  });
  await service.retryCareSubmission("work");
  expect(createCareWork).toHaveBeenCalledExactlyOnceWith(
    payload,
    expect.anything(),
  );
  expect(presignCarePhoto).not.toHaveBeenCalled();
  expect(records.get("work").status).toBe("saved");
});
it("sends the original offline date after an overnight delay", async () => {
  const createdAt = "2026-12-04T07:55:00.000Z";
  records.set("work", {
    ...draft(),
    deviceId: "device",
    status: "pending",
    payload: null,
    createdAt,
  });
  await service.recoverCareSubmissions();
  await service.retryCareSubmission("work");
  expect(createCareWork).toHaveBeenCalledWith(
    expect.objectContaining({ createdAt }),
    expect.objectContaining({ originSiteId: "site" }),
  );
});
it("keeps a failed upload for explicit retry", async () => {
  vi.mocked(putMediaWithProgress).mockRejectedValueOnce(new Error("offline"));
  await service.enqueueCareSubmission(draft());
  await service.retryCareSubmission("work");
  expect(records.get("work").status).toBe("failed");
  await service.recoverCareSubmissions();
  expect(putMediaWithProgress).toHaveBeenCalledOnce();
  await service.retryCareSubmission("work");
  expect(records.get("work").status).toBe("saved");
});
it("preserves the event date while editing a failed offline draft", async () => {
  const createdAt = "2026-12-04T07:55:00.000Z";
  const record = {
    ...draft(),
    deviceId: "device",
    status: "failed",
    editable: true,
    createdAt,
  };
  records.set("work", record);
  await service.enqueueCareSubmission({
    ...record,
    editing: true,
    note: "Synthetic edited note",
  });
  await service.retryCareSubmission("work");
  expect(createCareWork).toHaveBeenCalledWith(
    expect.objectContaining({ createdAt, note: "Synthetic edited note" }),
    expect.anything(),
  );
});
it("does not submit another site's or another device session's work", async () => {
  records.set("work", {
    ...draft(),
    deviceId: "old-device",
    status: "pending",
  });
  await service.retryCareSubmission("work");
  vi.mocked(getSite).mockResolvedValue({ siteId: "other", deviceId: "device" });
  await service.retryCareSubmission("work");
  expect(createCareWork).not.toHaveBeenCalled();
  expect(presignCarePhoto).not.toHaveBeenCalled();
});

it("stops before uploading if the device changes during reservation", async () => {
  vi.mocked(presignCarePhoto).mockImplementationOnce(async () => {
    vi.mocked(getSite).mockResolvedValue({ siteId: "site", deviceId: "other" });
    return { photoId: "photo", uploadUrl: "https://upload", uploadHeaders: {} };
  });
  await service.enqueueCareSubmission(draft());
  await service.retryCareSubmission("work");
  expect(presignCarePhoto).toHaveBeenCalledOnce();
  expect(putMediaWithProgress).not.toHaveBeenCalled();
  expect(createCareWork).not.toHaveBeenCalled();
});

it("stops a run whose session is replaced and hands the work to the new session", async () => {
  const original = { deviceId: "device", localSessionId: "original" };
  const replacement = { deviceId: "device", localSessionId: "replacement" };
  vi.mocked(getSite).mockResolvedValue({ siteId: "site", ...original });
  vi.mocked(putMediaWithProgress).mockImplementationOnce(async () => {
    vi.mocked(getSite).mockResolvedValue({ siteId: "site", ...replacement });
  });
  await service.enqueueCareSubmission(draft());
  await service.retryCareSubmission("work");
  // The old run may not record its upload, so the new session reserves and
  // sends the photo again. The log is created once, under the new session.
  expect(presignCarePhoto).toHaveBeenCalledTimes(2);
  expect(putMediaWithProgress).toHaveBeenCalledTimes(2);
  for (const call of vi.mocked(presignCarePhoto).mock.calls.slice(1))
    expect(call[2]).toMatchObject({ originSession: replacement });
  expect(createCareWork).toHaveBeenCalledOnce();
  expect(createCareWork).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ originSession: replacement }),
  );
  expect(records.get("work").status).toBe("saved");
});

it("leaves work pending when the replacement session is another device's", async () => {
  vi.mocked(getSite).mockResolvedValue({
    siteId: "site",
    deviceId: "device",
    localSessionId: "original",
  });
  vi.mocked(putMediaWithProgress).mockImplementationOnce(async () => {
    vi.mocked(getSite).mockResolvedValue({
      siteId: "site",
      deviceId: "other",
      localSessionId: "replacement",
    });
  });
  await service.enqueueCareSubmission(draft());
  await service.retryCareSubmission("work");
  expect(putMediaWithProgress).toHaveBeenCalledOnce();
  expect(createCareWork).not.toHaveBeenCalled();
  expect(records.get("work")).toMatchObject({
    status: "pending",
    files: [{ uploaded: false }],
  });
});

it("persists only the expired photo's replacement before reserving it", async () => {
  const original = draft();
  original.files.push({ ...original.files[0], photoId: "second" });
  const files = original.files.map((entry) => ({ ...entry, uploaded: true }));
  const payload = {
    workId: "work",
    kind: original.kind,
    note: "",
    photoIds: ["photo", "second"],
  };
  records.set("work", {
    ...original,
    files,
    deviceId: "device",
    status: "failed",
    payload,
  });
  vi.mocked(createCareWork).mockRejectedValueOnce({
    status: 400,
    body: { error: "photo_expired", photoId: "second" },
  });
  let beforeReservation;
  vi.mocked(presignCarePhoto).mockImplementationOnce(async (_, { photoId }) => {
    beforeReservation = records.get("work");
    return { photoId, uploadUrl: "https://upload", uploadHeaders: {} };
  });
  await service.retryCareSubmission("work");
  expect(records.get("work").status).toBe("saved");
  expect(presignCarePhoto).toHaveBeenCalledOnce();
  const { photoId } = vi.mocked(presignCarePhoto).mock.calls[0][1];
  expect(photoId).not.toBe("second");
  expect(beforeReservation).toMatchObject({
    payload: null,
    files: [files[0], { photoId, uploaded: false }],
  });
  expect(putMediaWithProgress).toHaveBeenCalledOnce();
  expect(createCareWork).toHaveBeenNthCalledWith(1, payload, expect.anything());
  expect(createCareWork).toHaveBeenNthCalledWith(
    2,
    { ...payload, photoIds: ["photo", photoId] },
    expect.anything(),
  );
  await service.retryCareSubmission("work");
  expect(createCareWork).toHaveBeenCalledTimes(2);
});

it("stops after five renewals and permits a fresh attempt on explicit retry", async () => {
  const expired = async (_, { photoId }) => {
    throw { status: 410, body: { error: "upload_expired", photoId } };
  };
  for (let i = 0; i < 7; i++)
    vi.mocked(presignCarePhoto).mockImplementationOnce(expired);
  await service.enqueueCareSubmission(draft());
  await service.retryCareSubmission("work");
  expect(presignCarePhoto).toHaveBeenCalledTimes(6);
  expect(records.get("work").status).toBe("failed");
  expect(createCareWork).not.toHaveBeenCalled();
  await service.retryCareSubmission("work");
  expect(presignCarePhoto).toHaveBeenCalledTimes(8);
  expect(records.get("work").status).toBe("saved");
});

it("renews an explicitly expired photo only after replaying the frozen payload", async () => {
  const payload = {
    workId: "work",
    kind: "power_washed",
    note: "",
    photoIds: ["photo"],
  };
  records.set("work", {
    ...draft(),
    deviceId: "device",
    status: "failed",
    payload,
  });
  vi.mocked(createCareWork).mockRejectedValueOnce({
    body: { error: "photo_expired", photoId: "photo" },
  });
  await service.retryCareSubmission("work");
  expect(createCareWork).toHaveBeenNthCalledWith(1, payload, expect.anything());
  expect(createCareWork).toHaveBeenCalledTimes(2);
  expect(records.get("work").payload.photoIds[0]).not.toBe("photo");
});
it("keeps the form's submission unaccepted when local storage fails", async () => {
  vi.mocked(saveCareSubmission).mockRejectedValueOnce(new Error("quota"));
  await expect(service.enqueueCareSubmission(draft())).rejects.toThrow("quota");
  expect(presignCarePhoto).not.toHaveBeenCalled();
});

it("rejects a stale edit while a retry is uploading without Web Locks", async () => {
  const record = {
    ...draft(),
    deviceId: "device",
    status: "failed",
    editable: true,
    revision: 4,
  };
  records.set("work", record);
  let finish = () => {};
  vi.mocked(putMediaWithProgress).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(undefined);
      }),
  );
  const retry = service.retryCareSubmission("work");
  await vi.waitFor(() => expect(putMediaWithProgress).toHaveBeenCalledOnce());
  await expect(
    service.enqueueCareSubmission({ ...record, editing: true, note: "new" }),
  ).rejects.toMatchObject({ code: "care_conflict" });
  finish();
  await retry;
  expect(records.get("work").status).toBe("saved");
});

it("rejects an edit whose receipt was already deleted", async () => {
  await expect(
    service.enqueueCareSubmission({ ...draft(), editing: true, revision: 4 }),
  ).rejects.toMatchObject({ code: "care_conflict" });
  expect(createCareWork).not.toHaveBeenCalled();
});

it("submits an unchanged editable failure with its new content", async () => {
  const record = {
    ...draft(),
    deviceId: "device",
    status: "failed",
    editable: true,
    revision: 4,
  };
  records.set("work", record);
  await service.enqueueCareSubmission({
    ...record,
    editing: true,
    note: "corrected",
  });
  await service.retryCareSubmission("work");
  expect(createCareWork).toHaveBeenCalledWith(
    expect.objectContaining({ note: "corrected" }),
    expect.anything(),
  );
});

it("coordinates edits with an in-flight retry using the same Web Lock", async () => {
  let tail = Promise.resolve();
  const request = vi.fn((_, run) => {
    const next = tail.then(run);
    tail = next.catch(() => {});
    return next;
  });
  vi.stubGlobal("navigator", { locks: { request } });
  const record = {
    ...draft(),
    deviceId: "device",
    status: "failed",
    editable: true,
    revision: 4,
  };
  records.set("work", record);
  let finish = () => {};
  vi.mocked(putMediaWithProgress).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(undefined);
      }),
  );
  const retry = service.retryCareSubmission("work");
  await vi.waitFor(() => expect(putMediaWithProgress).toHaveBeenCalledOnce());
  const editing = service.enqueueCareSubmission({
    ...record,
    editing: true,
    note: "changed",
  });
  const rejected = expect(editing).rejects.toMatchObject({
    code: "care_conflict",
  });
  finish();
  await retry;
  await rejected;
  expect(request.mock.calls.map((call) => call[0])).toEqual([
    "care:site:work",
    "care:site:work",
  ]);
  expect(records.get("work").status).toBe("saved");
});
