import { it, expect } from "vitest";
import { createHash } from "node:crypto";
import { mergeBackgroundResult } from "../src/workers/sf311-job.js";
import { eligibleTicketsForClosure } from "../src/analysis/guidance/app-actions.js";
import { planRecovery } from "./sf311-recovery-plan.mjs";

const link = "https://media.example.test/photo";
function fixture() {
  const results = [
    {
      code: "create_311_ticket",
      status: "failed",
      reason: "attachment_submission_failed",
      payload: {
        tickets: [
          { srNum: "11", attachments: [{ status: "submitted" }] },
          {
            srNum: "22",
            serviceCode: "test-service",
            responsibleAgency: "76",
            attachments: [
              {
                status: "pending",
                urlHash: createHash("sha256").update(link).digest("hex"),
              },
            ],
          },
        ],
      },
    },
  ];
  const task = {
    taskId: "t",
    sk: "TASK#t",
    status: "in_progress",
    inProgressActionKind: "311_filed",
    canBeInProgress: true,
    appActionStatus: "failed",
    appActionResults: results,
  };
  const jobs = ["a", "b"].map((id) => ({
    taskId: "t",
    sk: "SF311_JOB#t#" + id,
    status: "failed",
    trigger: "user_confirmed",
    results,
    createdAt: "2026-12-01T00:00:00Z",
  }));
  const record = {
    SRNum: "22",
    Updates: [{ UpdateType: "8", TextSubType: link }],
  };
  return { task, jobs, record, srNum: "22", siteId: "site", tableName: "test" };
}
it("repairs both failed attempts, one task and one timeline without closing the issue", () => {
  const f = fixture();
  const { items, summary } = planRecovery(f);
  expect(summary).toEqual({
    attachmentJobs: 2,
    taskRepaired: true,
    lockRepaired: false,
    timelineAdded: true,
    notes: 0,
  });
  expect(items.filter((i) => i.Put)).toHaveLength(2);
  expect(items.filter((i) => i.Update)).toHaveLength(3);
  expect(
    items.every(
      (i) => (i.Put || i.Update || i.ConditionCheck).ConditionExpression,
    ),
  ).toBe(true);
  expect(JSON.stringify(items)).not.toContain(link);
  const task = items.find((i) => i.Update?.Key.sk === "TASK#t").Update;
  expect(Object.values(task.ExpressionAttributeNames)).not.toContain(
    "completedAt",
  );
  const next = task.ExpressionAttributeValues[":f0"];
  expect(next[0].status).toBe("submitted");
  expect(next[0].payload.tickets[1].attachments[0].reconciled).toBe(true);
  expect(f.task.appActionResults[0].status).toBe("failed");
  expect(
    planRecovery({
      ...f,
      task: { ...f.task, appActionResults: next },
      jobs: f.jobs.map((j) => ({ ...j, status: "complete" })),
    }).items,
  ).toEqual([]);
});
it("leaves unmatched deliveries untouched and preserves other failures", () => {
  const f = fixture();
  expect(
    planRecovery({ ...f, record: { ...f.record, SRNum: "33" } }).items,
  ).toEqual([]);
  expect(
    planRecovery({ ...f, record: { ...f.record, Updates: [] } }).items,
  ).toEqual([]);
  f.task.appActionResults[0].payload.tickets[0].attachments[0].status =
    "pending";
  const plan = planRecovery(f);
  expect(plan.summary.timelineAdded).toBe(false);
  expect(plan.items[0].Update.ExpressionAttributeValues[":f1"]).toBe("failed");
});
it("recovers an exact unknown note with no resend", () => {
  const f = fixture();
  const payload = {
    SRnum: "22",
    Notes: "Example note",
    SendingAgency: "76",
    UpdateType: "5",
    EffectiveDate: "2026-12-02 09:12:34",
  };
  const job = {
    taskId: "t",
    sk: "SF311_JOB#t#note-1",
    status: "failed",
    failureReason: "note_delivery_unknown",
  };
  const event = {
    sk: "TASK#t#UPDATE#1",
    cityNoteStatus: "unknown",
    cityNotePayload: payload,
  };
  const input = {
    ...f,
    jobs: [job],
    updates: new Map([[job.sk, event]]),
    record: { SRNum: "22", Updates: [payload] },
  };
  expect(planRecovery(input).summary.notes).toBe(1);
  expect(
    planRecovery({
      ...input,
      record: { SRNum: "22", Updates: [{ ...payload, Notes: "Other" }] },
    }).items,
  ).toEqual([]);
});

it.each([
  ["2026-12-02T00:00:00Z", false],
  ["2026-12-01T00:00:00Z", false],
  [undefined, false],
  ["2026-11-30T00:00:00Z", true],
])(
  "backfills filing without displacing a newer, tied or unknown note (%s)",
  (occurredAt, replace) => {
    const f = fixture();
    const { items, summary } = planRecovery({
      ...f,
      task: { ...f.task, latestUpdateId: "note", latestUpdateLabel: "Note" },
      latestUpdate: occurredAt
        ? { taskId: "t", updateId: "note", occurredAt }
        : undefined,
    });
    const write = items.find((i) => i.Update?.Key.sk === "TASK#t").Update;
    const names = Object.entries(write.ExpressionAttributeNames)
      .filter(([key]) => key.startsWith("#f"))
      .map(([, name]) => name);
    expect(summary.timelineAdded).toBe(true);
    expect(names).toContain("notifiedAt");
    expect(names.includes("latestUpdateId")).toBe(replace);
    expect(names.includes("latestUpdateLabel")).toBe(replace);
    expect(Object.values(write.ExpressionAttributeValues)).toContain("note");
  },
);

it("repairs the worker checkpoint atomically and keeps the ticket eligible for closure", () => {
  const f = fixture();
  const other = { code: "other", status: "submitted" };
  const lock = { results: [...f.task.appActionResults, other] };
  const { items, summary } = planRecovery({ ...f, lock });
  expect(summary.lockRepaired).toBe(true);
  const writes = items.filter(
    (i) => (i.Update || i.ConditionCheck)?.Key.sk === "SF311_LOCK#t",
  );
  expect(writes).toHaveLength(1);
  const write = writes[0].Update;
  expect(write.ExpressionAttributeNames).toMatchObject({
    "#f0": "results",
    "#c0": "sf311Lease",
    "#c1": "results",
  });
  expect(write.ConditionExpression).toBe(
    "attribute_not_exists(#c0) AND #c1 = :c1",
  );
  expect(write.ExpressionAttributeValues[":c1"]).toEqual(lock.results);
  const saved = write.ExpressionAttributeValues[":f0"];
  expect(saved[1]).toEqual(other);
  const taskResults = items.find((i) => i.Update?.Key.sk === "TASK#t").Update
    .ExpressionAttributeValues[":f0"];
  const eligible = (checkpoint) =>
    eligibleTicketsForClosure(
      checkpoint.reduce(mergeBackgroundResult, taskResults),
    );
  expect(eligible(lock.results).size).toBe(0);
  expect(eligible(saved).get("test-service")?.ticket.srNum).toBe("22");

  const priorRepair = {
    ...f,
    task: { ...f.task, appActionResults: taskResults },
    jobs: [],
  };
  expect(planRecovery({ ...priorRepair, lock }).items).toEqual(writes);
  expect(
    planRecovery({ ...priorRepair, lock: { results: saved } }).items,
  ).toEqual([]);
});
it("guards an unchanged checkpoint against intervening worker writes", () => {
  const f = fixture();
  const lock = { results: [{ code: "other", status: "submitted" }] };
  const { items } = planRecovery({ ...f, lock });
  const guard = items.find((i) => i.ConditionCheck).ConditionCheck;
  expect(guard.ConditionExpression).toContain(
    "attribute_not_exists(sf311Lease)",
  );
  expect(guard.ConditionExpression).toContain("#results = :prior");
  expect(guard.ExpressionAttributeValues[":prior"]).toEqual(lock.results);
  expect(
    planRecovery(f).items.at(-1).ConditionCheck.ConditionExpression,
  ).toContain("attribute_not_exists(#results)");
});
