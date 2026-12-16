import assert from "node:assert/strict";
import { it } from "vitest";
import { finishCapture, transitionCheck } from "./check-workflow.js";
import {
  evidenceWork,
  nextRecoveryDelay,
  scorecardWork,
} from "./check-recovery.js";

const siteId = "site-a";
const context = {
  nowMs: 10_000,
  online: true,
  boundSiteId: siteId,
  active: false,
};
const full = { ...context, uploads: true, siteId };
const photo = {
  id: "photo",
  kind: "photo",
  upload: { status: "uploaded", artifactId: "registered" },
  analysis: { status: "analyzed" },
  locationUnsent: true,
  location: { latitude: 1, longitude: 2 },
};
const finished = {
  id: "check",
  siteId,
  status: "capture-complete",
  items: [photo],
};

it("waits for a photo save and keeps the original finish time across reloads", () => {
  const item = { ...photo, captureSaving: true };
  const check = { ...finished, items: [item] };
  const options = { submissionKind: /** @type {const} */ ("problem_report") };
  const saved = { ...check, ...finishCapture(check, options, context.nowMs) };
  assert.equal(saved.expectedArtifacts, 0);
  assert.equal(
    transitionCheck(saved, "settled", context).scorecard.action,
    "wait",
  );
  const restored = structuredClone(saved);
  restored.items[0].captureSaving = false;
  const again = finishCapture(restored, options, context.nowMs + 1000);
  assert.equal(again.submittedAt, new Date(context.nowMs).toISOString());
  assert.equal(again.submissionKind, "problem_report");
  const { scorecard } = transitionCheck(restored, "settled", context);
  assert(scorecard.action === "checkpoint");
  assert.equal(scorecard.expectedArtifacts, 1);
  assert.equal(scorecard.completedAt, saved.submittedAt);
});

it("only sends a valid late location for a registered item in a full pass", () => {
  assert.deepEqual(evidenceWork(photo, full), {
    action: "wait",
    sendLocation: true,
  });
  for (const override of [
    { deletionPending: true },
    { locationUnsent: false },
    { location: { latitude: 0, longitude: 0 } },
    { location: { latitude: 91, longitude: 0 } },
    { upload: { ...photo.upload, status: "uploading" } },
  ])
    assert.equal(
      evidenceWork({ ...photo, ...override }, full).sendLocation,
      false,
    );
  for (const override of [
    { uploads: false },
    { online: false },
    { boundSiteId: "" },
    { active: true },
  ])
    assert.equal(
      evidenceWork(photo, { ...full, ...override }).sendLocation,
      false,
    );
});

it("waits for a full, connected pass at the saved retry time", () => {
  const item = {
    ...photo,
    analysis: {
      status: "failed",
      recovery: { state: "scheduled", nextAttemptAt: 10_000 },
    },
  };
  assert.equal(evidenceWork(item, full).action, "resume");
  for (const override of [
    { nowMs: 9999 },
    { uploads: false },
    { online: false },
    { active: true },
    { boundSiteId: "other" },
  ])
    assert.equal(evidenceWork(item, { ...full, ...override }).action, "wait");
  assert.equal(
    evidenceWork({ ...item, captureSaving: true }, full).action,
    "wait",
  );
  for (const state of ["blocked", "manual"]) {
    const analysis = { status: "failed", recovery: { state } };
    assert.equal(evidenceWork({ ...item, analysis }, full).action, "wait");
  }
});

it("schedules the earliest local deadline with a floor and offline fallback", () => {
  const check = {
    ...finished,
    finalizationRecovery: { state: "scheduled", nextAttemptAt: 14_000 },
  };
  const queued = (nextAttemptAt) => ({
    ...finished,
    id: "draft",
    status: "in-progress",
    items: [
      {
        id: "queued",
        analysis: {
          status: "queued",
          recovery: { state: "scheduled", nextAttemptAt },
        },
      },
    ],
  });
  assert.equal(nextRecoveryDelay([check, queued(13_000)], context), 3000);
  assert.equal(nextRecoveryDelay([queued(15_000), check], context), 4000);
  assert.equal(nextRecoveryDelay([queued(0)], context), 1000);
  assert.equal(nextRecoveryDelay([queued(999_999)], context), 60_000);
  assert.equal(
    nextRecoveryDelay([queued(0), check], { ...context, online: false }),
    60_000,
  );
  assert.equal(
    nextRecoveryDelay([queued(0)], { ...context, boundSiteId: "other" }),
    null,
  );
  assert.equal(
    nextRecoveryDelay([{ ...finished, scorecardDone: true }], context),
    60_000,
  );
  assert.equal(
    nextRecoveryDelay(
      [{ ...finished, scorecardDone: true, items: [] }],
      context,
    ),
    null,
  );
});

it("skips unowned, unfinished, completed and permanently blocked scorecards", () => {
  for (const override of [
    { boundSiteId: "" },
    { boundSiteId: "other" },
    { online: false },
  ])
    assert.equal(
      scorecardWork(finished, { ...context, ...override }).action,
      "wait",
    );
  for (const override of [
    { status: "in-progress" },
    { scorecardDone: true },
    { finalizationRecovery: { state: "blocked" } },
  ])
    assert.equal(
      scorecardWork({ ...finished, ...override }, context).action,
      "wait",
    );
  const empty = { ...finished, items: [] };
  assert.deepEqual(scorecardWork(empty, { ...context, online: false }), {
    action: "finish",
    clear: true,
  });
});
