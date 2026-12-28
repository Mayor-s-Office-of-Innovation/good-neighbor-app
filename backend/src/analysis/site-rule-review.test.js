import { it, expect, vi, afterEach } from "vitest";
import {
  stageReview,
  settleReview,
  originalFindings,
} from "./site-rule-review.js";
import { statusRecords } from "../domain/system-status.js";
import { needsDuplicateJob } from "./duplicates/jobs.js";
const send = vi.hoisted(() => vi.fn());
vi.mock("../db.js", () => ({ ddb: { send } }));
afterEach(() => {
  vi.unstubAllEnvs();
  send.mockReset();
});
const wall = { conditionId: "w", category: "Graffiti", rating: 2 };
const litter = { conditionId: "l", category: "Litter", rating: 1 };
const item = {
  pk: "SITE#demo",
  sk: "CHECK#c#ANALYSIS#p",
  checkId: "c",
  artifactId: "p",
  analysisId: "a",
  analysisGeneration: "g",
  status: "analyzed",
  concerns: [wall, litter],
  analyzedAt: "2026-01-01T00:00:00.000Z",
};
it("exposes unrelated concerns to duplicate matching and schedules retained graffiti after review", async () => {
  const staged = stageReview(item, "demo");
  expect(staged.concerns).toEqual([litter]);
  expect(originalFindings(staged)).toEqual(item.concerns);
  expect(needsDuplicateJob(undefined, staged)).toBe(true);
  expect(
    needsDuplicateJob(
      undefined,
      stageReview({ ...item, concerns: [wall] }, "demo"),
    ),
  ).toBe(false);
  const final = await settleReview("table", "demo", staged, []);
  if (!final) throw new Error("Missing settled analysis");
  expect(needsDuplicateJob(staged, final)).toBe(true);
  expect(final.concerns).toEqual(item.concerns);
  expect(
    send.mock.calls[0][0].input.TransactItems[1].Put.ConditionExpression,
  ).toContain("analysisGeneration = :g");
});
it("keeps findings when the deadline expires or the rule has changed", async () => {
  vi.stubEnv("EXCEPTION_MODE", "active");
  vi.stubEnv("EXCEPTION_SITE_IDS", "");
  const staged = stageReview(item, "demo");
  const matches = [{ conditionId: "w", exceptionId: "e", exceptionVersion: 1 }];
  send.mockRejectedValueOnce(
    Object.assign(new Error(), {
      name: "TransactionCanceledException",
      CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
    }),
  );
  expect(
    (await settleReview("table", "demo", staged, matches))?.concerns,
  ).toEqual(item.concerns);
  expect(send).toHaveBeenCalledTimes(2);
  staged.siteRuleReview.expiresAt = 0;
  expect(
    (await settleReview("table", "demo", staged, matches))?.concerns,
  ).toEqual(item.concerns);
  expect(send).toHaveBeenCalledTimes(3);
});

it("preserves accepted graffiti across a counter conflict", async () => {
  vi.stubEnv("EXCEPTION_MODE", "active");
  vi.stubEnv("EXCEPTION_SITE_IDS", "");
  const staged = stageReview(item, "demo");
  const matches = [{ conditionId: "w", exceptionId: "e", exceptionVersion: 1 }];
  send.mockRejectedValueOnce(
    Object.assign(new Error(), {
      name: "TransactionCanceledException",
      CancellationReasons: [
        { Code: "None" },
        { Code: "None" },
        { Code: "TransactionConflict" },
      ],
    }),
  );
  const final = await settleReview("table", "demo", staged, matches);
  expect(final?.concerns).toEqual([litter]);
  expect(final?.appliedExceptions).toEqual(matches);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0].input.TransactItems).toEqual(
    send.mock.calls[0][0].input.TransactItems,
  );
});

it.each([true, false])(
  "counts a finding without a condition ID only in its final position (graffiti matched=%s)",
  async (matched) => {
    vi.stubEnv("EXCEPTION_MODE", "active");
    vi.stubEnv("EXCEPTION_SITE_IDS", "");
    const staged = stageReview(
      { ...item, concerns: [wall, { category: "Litter", rating: 1 }] },
      "demo",
    );
    const final = await settleReview(
      "table",
      "demo",
      staged,
      matched
        ? [{ conditionId: "w", exceptionId: "e", exceptionVersion: 1 }]
        : [],
    );
    if (!final) throw new Error("Missing settled analysis");
    expect(statusRecords(staged)).toEqual([]);
    expect(statusRecords(final).map((row) => row.issueId)).toEqual(
      matched ? ["c:p:p-001-litter"] : ["c:p:w", "c:p:p-002-litter"],
    );
  },
);
