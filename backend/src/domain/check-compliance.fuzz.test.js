import assert from "node:assert/strict";
import { it } from "vitest";
import { addDays, pacificDayStartIso } from "../lib/pacific-dates.js";
import { many, one, whole } from "../test-support/fuzz.js";
import { requiredOnResolver, summarizeCheckDays } from "./check-compliance.js";

const today = "2027-01-04";

/**
 * Keep both days in view. The second day is empty so surplus work on the
 * first day can never hide a shortfall on the second.
 * @param {import("../test-support/fuzz.js").Random} random
 * @returns {{day: string, quota: number, count: number, issues: number, beforeMs: number, afterMs: number}}
 */
function history(random) {
  const day = one(random, [
    "2026-03-08", // 23 hours
    "2026-11-01", // 25 hours
    addDays("2026-01-01", whole(random, 365)),
  ]);
  const quota = 1 + whole(random, 5);
  return {
    day,
    quota,
    count: one(random, [0, quota - 1, quota, quota + 1, whole(random, 9)]),
    issues: 1 + whole(random, 4),
    beforeMs: 2 + whole(random, 60_000),
    afterMs: whole(random, 60_000),
  };
}

// Expand the compact replay input into check headers only when running the test.
const scenario = (/** @type {ReturnType<typeof history>} */ input) => {
  const { day, quota, count, issues, beforeMs, afterMs } = input;
  const next = addDays(day, 1);
  const midnight = Date.parse(pacificDayStartIso(next));
  const report = {
    dayKeys: [day, next],
    today,
    requirement: { required: true, requiredPerDay: quota },
  };
  // Pairs of devices can start at the same instant.
  const checks = Array.from({ length: count }, (_, i) => {
    const start = midnight - (1 + Math.floor(i / 2)) * 3_600_000;
    return {
      checkId: `check-${i}`,
      status: "completed",
      startedAt: new Date(start).toISOString(),
      completedAt: new Date(start + 60_000).toISOString(),
      issueCount: 0,
    };
  });
  const check = {
    checkId: "last",
    status: "completed",
    flowType: "perimeter",
    startedAt: new Date(midnight - beforeMs).toISOString(),
    completedAt: new Date(midnight - 1).toISOString(),
    receivedAt: new Date(midnight - 1).toISOString(),
    issueCount: issues,
  };
  const later = new Date(midnight + afterMs).toISOString();
  return { report, checks, check, later };
};

it("records every completed check but only fills the start day's remaining quota", () => {
  many(history, (input) => {
    const { count, quota, issues } = input;
    const { report, checks, check, later } = scenario(input);
    const before = summarizeCheckDays({ ...report, checks });
    const after = summarizeCheckDays({ ...report, checks: [...checks, check] });
    const credit = count < quota ? 1 : 0;
    assert.deepEqual(before.totals, {
      possible: 2 * quota,
      recorded: count,
      completed: Math.min(count, quota),
      missed: quota + Math.max(0, quota - count),
      issueCount: 0,
    });
    assert.deepEqual(after.totals, {
      ...before.totals,
      recorded: count + 1,
      completed: before.totals.completed + credit,
      missed: before.totals.missed - credit,
      issueCount: issues,
    });
    assert.equal(after.days[0].completed, count + 1);
    assert.deepEqual(after.days[1], before.days[1]);

    const overnight = { ...check, completedAt: later, receivedAt: later };
    assert.deepEqual(
      summarizeCheckDays({ ...report, checks: [...checks, overnight] }),
      after,
    );
  });
});

it("counts issues from single reports without crediting reports or unfinished work", () => {
  many(history, (input) => {
    const { report, checks, check } = scenario(input);
    const before = summarizeCheckDays({ ...report, checks });
    const single = { ...check, flowType: "single-problem" };
    const after = summarizeCheckDays({
      ...report,
      checks: [...checks, single],
    });
    assert.deepEqual(after.totals, {
      ...before.totals,
      issueCount: input.issues,
    });
    assert.deepEqual(after.days[0], {
      ...before.days[0],
      reports: 1,
      issueCount: input.issues,
      checkIds: [...before.days[0].checkIds, single.checkId],
    });
    assert.deepEqual(after.days[1], before.days[1]);

    const pending = {
      checkId: "pending",
      status: "in_progress",
      startedAt: check.startedAt,
      issueCount: input.issues,
    };
    const mixed = [...checks, single, pending];
    assert.deepEqual(summarizeCheckDays({ ...report, checks: mixed }), after);
    const reversed = summarizeCheckDays({ ...report, checks: mixed.reverse() });
    assert.deepEqual(reversed.totals, after.totals);
    // Tied timestamps can change display order, never membership or counts.
    for (const day of [...after.days, ...reversed.days]) day.checkIds.sort();
    assert.deepEqual(reversed.days, after.days);
  });
});

it("keeps historical quotas through gaps, cancellations and a change tomorrow", () => {
  const dayKeys = Array.from({ length: 8 }, (_, i) => addDays(today, i - 5));
  const [, first, cancelled, gap, renewal, , tomorrow, end] = dayKeys;
  many(
    (random) => ({
      old: 1 + whole(random, 5),
      current: 1 + whole(random, 5),
      future: 1 + whole(random, 5),
      count: whole(random, 8),
    }),
    ({ old, current, future, count }) => {
      const requirement = { required: true, requiredPerDay: current };
      const terms = [
        {
          effectiveStart: first,
          expiresOnExclusive: gap,
          requiredChecksPerDay: old,
        },
        { effectiveStart: renewal, requiredChecksPerDay: current },
      ];
      // All completed work was under the first quota. Its second day is empty.
      const checks = Array.from({ length: count }, (_, i) => ({
        checkId: `old-${i}`,
        status: "completed",
        startedAt: `${first}T16:${String(i).padStart(2, "0")}:00.000Z`,
      }));
      const summarize = (
        /** @type {import("./check-compliance.js").ComplianceTermsVersion[]} */ versions,
      ) =>
        summarizeCheckDays({
          checks,
          dayKeys,
          today,
          requirement,
          resolveRequired: requiredOnResolver(requirement, versions),
        });
      const before = summarize(terms);
      const withCancellation = [
        {
          effectiveStart: cancelled,
          status: "cancelled",
          requiredChecksPerDay: old + 1,
        },
        ...terms,
      ];
      assert.deepEqual(summarize(withCancellation), before);
      const after = summarize([
        {
          effectiveStart: tomorrow,
          expiresOnExclusive: end,
          requiredChecksPerDay: future,
        },
        ...withCancellation,
      ]);
      assert.deepEqual(
        after.days.map((day) => day.required),
        [0, old, old, 0, current, current, future, 0],
      );
      assert.deepEqual(after.days.slice(0, 6), before.days.slice(0, 6));
      assert.deepEqual(after.totals, before.totals);
      const credit = Math.min(old, count);
      assert.deepEqual(after.totals, {
        possible: 2 * old + 2 * current,
        recorded: count,
        completed: credit,
        missed: 2 * old + current - credit,
        issueCount: 0,
      });
    },
  );
});
