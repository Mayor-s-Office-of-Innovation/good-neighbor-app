import assert from "node:assert/strict";
import { it } from "vitest";
import { junk, many, one, whole } from "../test-support/fuzz.js";
import {
  canRetryCareSubmission,
  canWriteCareSubmission,
  careSessionReplaced,
  expiredCarePhoto,
  failedCareSubmission,
  nextCareStep,
  pendingCareSubmission,
  renewCarePhoto,
} from "./care-submission.js";

/** @param {import("../test-support/fuzz.js").Random} random */
function scenario(random, count = whole(random, 6)) {
  const id = whole(random, 1_000_000);
  const site = {
    siteId: `site-${whole(random, 100)}`,
    deviceId: `device-${whole(random, 100)}`,
    localSessionId: `session-${id}`,
  };
  const draft = {
    siteId: site.siteId,
    workId: `work-${id}`,
    kind: one(random, ["power_washed", "called_hauler", "other"]),
    note: `Synthetic note ${id}`,
    files: Array.from({ length: count }, (_, i) => ({
      photoId: `photo-${id}-${i}`,
      file: {
        type: one(random, ["image/jpeg", "image/png", "image/webp"]),
        size: 1 + whole(random, 500_000),
      },
    })),
  };
  const now = new Date(
    1_800_000_000_000 + whole(random, 86_400_000),
  ).toISOString();
  return { site, draft, now };
}

// Complete only the uploads the queue requests. A send is legal only after
// the payload itself has survived a save and reload.
/** @param {ReturnType<typeof pendingCareSubmission>} record */
function checkpoint(record) {
  for (const [index, entry] of record.files.entries()) {
    if (entry.uploaded) continue;
    assert.deepEqual(
      nextCareStep(record),
      { action: "upload", index },
      `upload ${index + 1}`,
    );
    entry.uploaded = true;
  }
  const step = nextCareStep(record);
  assert.equal(step.action, "checkpoint", "save payload after uploads");
  return structuredClone({ ...record, payload: step.payload });
}

it("replays the exact saved request across lost responses, reloads and retries", () => {
  many(
    (random) => ({
      ...scenario(random),
      legacy: one(random, [true, false]),
      failures: Array.from({ length: 1 + whole(random, 3) }, () =>
        one(random, [0, 408, 429, 500, 503]),
      ),
    }),
    ({ site, draft, now, legacy, failures }) => {
      const pending = pendingCareSubmission(draft, site.deviceId, now);
      assert(canWriteCareSubmission(undefined, pending, "insert"));
      let record = checkpoint(pending);
      assert.equal(canWriteCareSubmission(record, pending, "insert"), false);
      const expected = {
        workId: draft.workId,
        kind: draft.kind,
        note: draft.note,
        photoIds: draft.files.map(({ photoId }) => photoId),
        ...(!legacy ? { createdAt: now } : {}),
      };
      if (legacy) delete record.payload.createdAt;
      for (const [index, status] of failures.entries()) {
        const step = `send ${index + 1}`;
        assert.deepEqual(
          nextCareStep(record),
          { action: "send", payload: expected },
          step,
        );
        record = structuredClone(failedCareSubmission(record, { status }));
        assert.equal(
          canWriteCareSubmission(record, record, "edit"),
          false,
          step,
        );
        assert(canRetryCareSubmission(record, site), step);
        // A legacy upload flag can lag the already saved request.
        if (legacy && record.files.length) record.files[0].uploaded = false;
      }
      assert.deepEqual(nextCareStep(record), {
        action: "send",
        payload: expected,
      });
      assert.equal(
        canRetryCareSubmission({ ...record, status: "saved" }, site),
        false,
      );
    },
  );
});

it("renews only the named photo and stops after five replacements", () => {
  many(
    (random) => {
      const count = 1 + whole(random, 5);
      return {
        ...scenario(random, count),
        expired: Array.from({ length: 6 }, () => whole(random, count)),
      };
    },
    ({ site, draft, now, expired }) => {
      let record = checkpoint(pendingCareSubmission(draft, site.deviceId, now));
      const ids = draft.files.map(({ photoId }) => photoId);
      for (const [attempt, index] of expired.entries()) {
        const step = `expiry ${attempt + 1}`;
        const send = nextCareStep(record);
        assert.equal(send.action, "send", step);
        assert.deepEqual(send.payload.photoIds, ids, step);
        assert.equal(send.payload.createdAt, now, step);
        assert.equal(send.payload.workId, draft.workId, step);
        const error = {
          status: 400,
          body: { error: "photo_expired", photoId: ids[index] },
        };
        const other = { body: { error: "invalid_photo", photoId: ids[index] } };
        assert.equal(expiredCarePhoto(record, other, attempt), -1, step);
        const target = expiredCarePhoto(record, error, attempt);
        if (attempt === 5) {
          assert.equal(target, -1, step);
          break;
        }
        assert.equal(target, index, step);
        const replacement = `renewed-${attempt}`;
        const renewed = renewCarePhoto(record, target, replacement);
        assert.equal(renewed.payload, null, step);
        assert.equal(record.files[index].photoId, ids[index], step);
        assert.equal(expiredCarePhoto(renewed, error, attempt), -1, step);
        ids[index] = replacement;
        for (const [i, file] of renewed.files.entries()) {
          assert.equal(file.uploaded, i !== index, step);
          assert.equal(file.photoId, ids[i], step);
          assert.deepEqual(file.file, draft.files[i].file, step);
        }
        record = checkpoint(structuredClone(renewed));
      }
    },
  );
});

it("keeps work in its session and rejects stale edits after correction", () => {
  many(
    (random) => ({
      ...scenario(random),
      status: one(random, [400, 422]),
      revision: whole(random, 100),
      change: one(random, ["siteId", "deviceId", "localSessionId"]),
    }),
    ({ site, draft, now, status, revision, change }) => {
      const sent = checkpoint(pendingCareSubmission(draft, site.deviceId, now));
      const failed = { ...failedCareSubmission(sent, { status }), revision };
      assert.equal(failed.payload, null);
      assert(canRetryCareSubmission(failed, site, site));
      const other = { ...site, [change]: "other" };
      assert.equal(canRetryCareSubmission(failed, other, site), false);
      // Only a new session is told to take the work, and it must still own it.
      assert.equal(careSessionReplaced(site, site), false);
      assert.equal(careSessionReplaced(site, null), false);
      assert.equal(
        careSessionReplaced(site, other),
        change === "localSessionId",
      );
      assert.equal(
        canRetryCareSubmission(failed, other),
        change === "localSessionId",
      );
      const edit = {
        ...failed,
        editing: true,
        note: "Corrected synthetic note",
      };
      const corrected = pendingCareSubmission(
        edit,
        site.deviceId,
        "2027-08-01T00:00:00.000Z",
      );
      assert(canWriteCareSubmission(failed, corrected, "edit"));
      const newer = { ...failed, revision: revision + 1 };
      assert.equal(canWriteCareSubmission(newer, corrected, "edit"), false);
      assert.equal(canWriteCareSubmission(newer, failed, "update"), false);
      const foreign = { ...failed, deviceId: "other" };
      assert.equal(canWriteCareSubmission(foreign, corrected, "edit"), false);
      assert.equal(canWriteCareSubmission(undefined, corrected, "edit"), false);
      const saved = checkpoint(corrected);
      assert.deepEqual(saved.payload, { ...sent.payload, note: edit.note });
    },
  );
});

/**
 * A record as storage might hand it back: written by this build, by an older
 * one, or damaged. Each part is sound seven times in ten.
 * @param {import("../test-support/fuzz.js").Random} random
 */
function stored(random) {
  const { site, draft, now } = scenario(random);
  /** @param {unknown} value */
  const some = (value) => (random() < 0.7 ? value : junk(random));
  const record = pendingCareSubmission(draft, site.deviceId, now);
  const files = record.files.map((entry) =>
    some({
      file: some(entry.file),
      photoId: some(entry.photoId),
      uploaded: some(random() < 0.5),
    }),
  );
  const payload = {
    workId: some(record.workId),
    kind: record.kind,
    note: record.note,
    photoIds: some(record.files.map((entry) => entry.photoId)),
  };
  return {
    site: some({ ...site, localSessionId: some(site.localSessionId) }),
    record: {
      ...record,
      siteId: some(record.siteId),
      deviceId: some(record.deviceId),
      status: some(one(random, ["pending", "failed", "saved"])),
      revision: some(whole(random, 3)),
      editable: some(random() < 0.5),
      payload: one(random, [null, null, payload, junk(random)]),
      files: some(files),
    },
  };
}

it("finds one next step for any stored record, and never invents a request", () => {
  many(stored, ({ record: saved }) => {
    /** @type {any} */
    const record = saved;
    const step = nextCareStep(record);
    assert.deepEqual(nextCareStep(structuredClone(record)), step, "same twice");
    const files = record.files;
    if (!record.payload && !Array.isArray(files)) {
      assert.deepEqual(step, { action: "invalid-photos" });
      return;
    }
    switch (step.action) {
      case "send":
        // A saved request is replayed as it was saved, whatever else is so.
        assert(record.payload);
        assert.equal(step.payload, record.payload);
        break;
      case "upload":
        assert(!record.payload);
        assert(step.index >= 0 && step.index < files.length);
        assert(!files[step.index]?.uploaded);
        // Photos are sent in order: every earlier one has arrived.
        for (const earlier of files.slice(0, step.index))
          assert(earlier?.uploaded);
        break;
      case "checkpoint":
        assert(!record.payload);
        for (const entry of files) assert(entry.uploaded);
        assert.equal(step.payload.photoIds.length, files.length);
        assert.equal(step.payload.workId, record.workId);
        break;
      default:
        assert.fail(`Unknown step: ${JSON.stringify(step)}`);
    }
  });
});

it("reads any stored record and any error without an exception", () => {
  many(
    (random) => {
      /** @param {unknown} value */
      const some = (value) => (random() < 0.7 ? value : junk(random));
      const { site, record } = stored(random);
      const ids = Array.isArray(record.files)
        ? record.files.map((entry) => /** @type {any} */ (entry)?.photoId)
        : [];
      return {
        site,
        record,
        other: stored(random).record,
        mode: one(random, ["insert", "update", "edit", junk(random)]),
        // Our own loop counter, so always a whole number.
        renewals: one(random, [0, 4, 5, whole(random, 8)]),
        error: some({
          status: some(one(random, [400, 422, 410, 503])),
          body: some({
            error: some(
              one(random, ["photo_expired", "upload_expired", "invalid_photo"]),
            ),
            photoId: some(one(random, [...ids, "unknown"])),
          }),
        }),
      };
    },
    (input) => {
      /** @type {any} */
      const { site, record, other, mode, renewals, error } = input;

      for (const answer of [
        canRetryCareSubmission(record, site),
        canRetryCareSubmission(record, site, site),
        canRetryCareSubmission(undefined, site),
        canWriteCareSubmission(other, record, mode),
        canWriteCareSubmission(undefined, record, mode),
        careSessionReplaced(record, site),
      ])
        assert.equal(typeof answer, "boolean");
      // Work with no owner on record is nobody's to send.
      if (!site?.siteId)
        assert.equal(canRetryCareSubmission(record, site), false);
      if (record.status === "saved")
        assert.equal(canRetryCareSubmission(record, site), false);
      // Only a new record may be written where nothing is stored.
      assert.equal(
        canWriteCareSubmission(undefined, record, mode),
        mode === "insert",
      );

      const index = expiredCarePhoto(record, error, renewals);
      if (index !== -1) {
        assert(Number.isInteger(index) && index >= 0);
        assert(renewals < 5, "Renewed past the limit");
        assert.equal(record.files[index].photoId, error.body.photoId);
        assert(["photo_expired", "upload_expired"].includes(error.body.error));
        const renewed = renewCarePhoto(record, index, "renewed");
        assert.equal(renewed.payload, null);
        assert.equal(renewed.files[index].photoId, "renewed");
        // The renewed photo is owed again, after any earlier one still owed.
        const step = nextCareStep(renewed);
        assert.equal(step.action, "upload");
        assert(step.action === "upload" && step.index <= index);
      }

      const failed = failedCareSubmission(record, error);
      assert.equal(failed.status, "failed");
      assert.equal(typeof failed.editable, "boolean");
      // A request the server refused is dropped so it can be corrected; one
      // that may have arrived is kept to be replayed.
      assert.equal(failed.payload, failed.editable ? null : record.payload);
      assert.equal(
        canRetryCareSubmission(failed, site, site),
        canRetryCareSubmission({ ...record, status: "pending" }, site),
      );
    },
  );
});
