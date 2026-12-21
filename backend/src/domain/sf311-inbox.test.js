import { it, expect } from "vitest";
import { recoveryCase, recoveryOutcome } from "./sf311-inbox.js";
const base = {
  sk: "SF311_JOB#task#recovery-example",
  expectedService: "1.2.3",
  expectedSr: "1234567890",
  expectedArtifact: "photo",
  recoveryAction: "photo",
  status: "complete",
  recoveryStartedAt: "2026-01-01T00:00:00Z",
  recoveryFinishedAt: "2026-01-01T00:00:02Z",
};
const ticket = {
  srNum: base.expectedSr,
  serviceCode: base.expectedService,
  attachments: [{ artifactId: "photo", status: "submitted" }],
};
const filing = {
  code: "create_311_ticket",
  status: "submitted",
  payload: { tickets: [ticket] },
};
it("distinguishes dispatch, start, and the exact confirmed photo", () => {
  const job = { ...base, results: [filing] };
  expect(
    recoveryOutcome({ ...job, status: "pending", recoveryStartedAt: undefined })
      ?.status,
  ).toBe("queued");
  expect(
    recoveryOutcome({
      ...job,
      status: "dispatched",
      recoveryStartedAt: new Date().toISOString(),
    })?.status,
  ).toBe("running");
  expect(recoveryOutcome(job)).toMatchObject({
    status: "recovered",
    at: base.recoveryFinishedAt,
    srNum: ticket.srNum,
  });
  for (const change of [
    { expectedArtifact: "other" },
    { expectedSr: "other" },
    { suppressionReason: "silent_filing_disabled" },
    { results: [] },
    { recoveryStartedAt: undefined },
  ])
    expect(recoveryOutcome({ ...job, ...change })?.status).toBe("unknown");
});
it("checks the closure reason and ignores unrelated successful filings", () => {
  const closed = {
    code: "close_311_ticket",
    status: "submitted",
    payload: {
      closures: [{ ...ticket, status: "closed", closedReasonCode: "3" }],
    },
  };
  const job = { ...base, recoveryAction: "cancel", results: [filing, closed] };
  expect(recoveryOutcome(job)?.status).toBe("recovered");
  expect(recoveryOutcome({ ...job, recoveryAction: "resolve" })?.status).toBe(
    "unknown",
  );
  expect(
    recoveryOutcome({
      ...job,
      status: "failed",
      results: [filing, { ...closed, status: "failed" }],
    }),
  ).toMatchObject({ status: "failed", reason: "closure" });
});
it("exposes safe partial filing information without reporting success", () => {
  const result = {
    ...filing,
    status: "failed",
    reason: "attachment_submission_failed",
    diagnostics: { body: "private" },
    payload: { tickets: [{ ...ticket, sourceRequestId: "ref" }] },
  };
  const outcome = recoveryOutcome({
    ...base,
    recoveryAction: "retry",
    expectedSource: "ref",
    status: "failed",
    results: [result],
  });
  expect(outcome).toMatchObject({
    status: "failed",
    reason: "attachment",
    srNum: ticket.srNum,
  });
  expect(JSON.stringify(outcome)).not.toContain("private");
});

it("keeps the original failure with its successful retry and reopens for a later failure", () => {
  const original = {
    sk: "SF311_JOB#task#created",
    status: "complete",
    recoveryDisposition: "photo",
    recoveryId: "first",
    failureReason: "attachment_submission_failed",
  };
  const retry = { ...base, results: [filing] };
  const task = { status: "open", recoveryId: "first" };
  const site = { siteId: "example" };
  const done = recoveryCase(site, "task", [original, retry], task);
  expect(done.outcome?.status).toBe("recovered");
  expect(done.timeline).toHaveLength(2);
  expect(done.timeline[0]).toMatchObject({
    status: "archived",
    failure: "attachment",
  });
  const next = { sk: "SF311_JOB#task#resolved", status: "failed" };
  const reopened = recoveryCase(site, "task", [original, retry, next], task);
  expect(reopened.activeJobIds).toEqual([next.sk]);
  expect(reopened.outcome).toBeUndefined();
  expect(reopened.timeline[1].outcome?.status).toBe("recovered");
});
it("distinguishes local retirement from confirmed retries and leaves closure reviews open", () => {
  const original = {
    sk: "SF311_JOB#task#created",
    status: "complete",
    recoveryDisposition: "retire",
    recoveryId: "decision",
  };
  const task = { status: "completed", recoveryId: "decision" };
  const site = { siteId: "sample" };
  expect(recoveryCase(site, "task", [original], task).outcome).toMatchObject({
    status: "recorded",
    action: "retire",
  });
  const review = {
    ...base,
    status: "failed",
    recoveryAction: "link",
    failureReason: "linked_review_closure",
  };
  const pending = recoveryCase(
    site,
    "task",
    [{ ...original, recoveryDisposition: "link" }, review],
    task,
  );
  expect(pending.outcome).toBeUndefined();
  expect(pending.failures).toEqual(["linked"]);
});

it("flags stale dispatches and stalled reservations without inferring delivery", () => {
  for (const recoveryStartedAt of [undefined, base.recoveryStartedAt]) {
    expect(
      recoveryOutcome({
        ...base,
        status: "dispatched",
        createdAt: "2001-01-01T00:00:00Z",
        recoveryStartedAt,
      }),
    ).toMatchObject({ status: "stalled", reason: "stalled" });
  }
  expect(
    recoveryOutcome({
      ...base,
      status: "failed",
      failureReason: "recovery_exhausted",
    }),
  ).toMatchObject({ status: "failed", reason: "exhausted" });
});
