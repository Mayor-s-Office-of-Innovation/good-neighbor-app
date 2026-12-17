import assert from "node:assert/strict";
import { it } from "vitest";
import { addDays, pacificDayStartIso } from "../lib/pacific-dates.js";
import { many, one, whole } from "../test-support/fuzz.js";
import { requiredOnResolver, summarizeCheckDays } from "./check-compliance.js";

/** @typedef {import("../test-support/fuzz.js").Random} Random */
/** @typedef {ReturnType<typeof history>} History */
/** @typedef {ReturnType<typeof summarizeCheckDays>} Summary */

const HOUR = 3_600_000;

// Records that are in the table but are not a finished check on a known day.
const STRAY = [
  null,
  "x",
  7,
  [],
  {},
  { checkId: "stray", status: "completed" },
  { checkId: "stray", status: "completed", startedAt: "not a date" },
  { checkId: "stray", status: "completed", completedAt: "soon" },
  { checkId: "stray", status: "COMPLETED", startedAt: "2026-07-01T19:00:00Z" },
  { checkId: "stray", startedAt: "2026-07-01T19:00:00Z", issueCount: 9 },
];

/**
 * A reporting period of a few days, a requirement, and whatever checks a
 * site might have on record: on any day in or around the period, at any time
 * of day, finished or not, of either kind, old records without a start.
 * @param {Random} random
 */
function history(random) {
  const span = 1 + whole(random, 6);
  // Days are counted from `first`. One before and one after the period are
  // in reach, for checks and for today.
  const near = () => whole(random, span + 2) - 1;
  const check = () => ({
    day: near(),
    // How far through its Pacific day the check began: 0 is midnight, 1 the
    // last millisecond.
    part: one(random, [0, 1, random()]),
    status: one(random, [
      "completed",
      "completed",
      "completed",
      "in_progress",
      "abandoned",
      null,
    ]),
    flowType: one(random, ["perimeter", "perimeter", null, "single-problem"]),
    issues: whole(random, 5),
    // Checks from before start times were kept have only a finish.
    legacy: random() < 0.15,
    // Some finish, or reach the server, well into another day.
    finishMs: one(random, [60_000, 36 * HOUR]),
  });
  const bound = () => one(random, [null, near()]);
  return {
    first: one(random, [
      "2026-03-06", // the 23 hour day is in reach
      "2026-10-30", // the 25 hour day is in reach
      "2026-12-29",
      addDays("2026-01-01", whole(random, 365)),
    ]),
    span,
    today: near(),
    required: random() < 0.85,
    requiredPerDay: whole(random, 6),
    periodStart: bound(),
    periodEnd: bound(),
    checks: Array.from({ length: whole(random, 13) }, check),
    stray: Array.from({ length: whole(random, 3) }, () => one(random, STRAY)),
    extra: { ...check(), status: "completed" },
    order: Array.from({ length: 12 }, () => random()),
  };
}

/**
 * @param {History} input
 * @param {History["checks"][number]} spec
 * @param {string} checkId
 */
function header(input, spec, checkId) {
  const day = addDays(input.first, spec.day);
  const start = Date.parse(pacificDayStartIso(day));
  const length = Date.parse(pacificDayStartIso(addDays(day, 1))) - start;
  const began = start + Math.min(length - 1, Math.floor(spec.part * length));
  const iso = (/** @type {number} */ ms) => new Date(ms).toISOString();
  return {
    checkId,
    ...(spec.status ? { status: spec.status } : {}),
    ...(spec.flowType ? { flowType: spec.flowType } : {}),
    issueCount: spec.issues,
    ...(spec.legacy
      ? { completedAt: iso(began) }
      : { startedAt: iso(began), completedAt: iso(began + spec.finishMs) }),
    receivedAt: iso(began + spec.finishMs + 1000),
  };
}

/**
 * What must be so of any summary at all.
 * @param {Summary} summary
 * @param {string[]} dayKeys
 * @param {string} today
 * @param {number} perDay
 */
function sound({ days, totals }, dayKeys, today, perDay) {
  assert.deepEqual(
    days.map((day) => day.date),
    dayKeys,
  );
  for (const day of days) {
    const { date, required, completed, reports, issueCount } = day;
    for (const count of [required, completed, reports, issueCount])
      assert(Number.isInteger(count) && count >= 0, `Bad count on ${date}`);
    assert(required === 0 || required === perDay, `Bad quota on ${date}`);
    assert.equal(day.checkIds.length, completed + reports);
    // The meaning of each status, as the report states it.
    const status =
      required === 0
        ? "exempt"
        : date > today
          ? "upcoming"
          : completed >= required
            ? "complete"
            : date === today
              ? "pending"
              : completed > 0
                ? "partial"
                : "missed";
    assert.equal(day.status, status, date);
  }

  // Parts make the whole: the totals are the elapsed days added up, with
  // credit capped at each day's quota and nothing missed until a day is over.
  const elapsed = days.filter((day) => day.date <= today);
  const past = elapsed.filter((day) => day.date < today);
  const credit = (/** @type {Summary["days"][number]} */ day) =>
    Math.min(day.completed, day.required);
  const sum = (
    /** @type {Summary["days"]} */ list,
    /** @type {(day: Summary["days"][number]) => number} */ count,
  ) => list.reduce((total, day) => total + count(day), 0);
  assert.deepEqual(totals, {
    possible: sum(elapsed, (day) => day.required),
    completed: sum(elapsed, credit),
    recorded: sum(elapsed, (day) => day.completed),
    missed: sum(past, (day) => day.required - credit(day)),
    issueCount: sum(elapsed, (day) => day.issueCount),
  });
  // Every check owed on a past day was either done or missed.
  assert.equal(
    sum(past, credit) + totals.missed,
    sum(past, (day) => day.required),
  );
}

/**
 * Expand the compact replay input into what the handler would pass in.
 * Every summary made here is checked by `sound`.
 * @param {History} input
 */
function world(input) {
  const dayKeys = Array.from({ length: input.span }, (_, i) =>
    addDays(input.first, i),
  );
  const todayKey = addDays(input.first, input.today);
  const { periodStart, periodEnd } = input;
  const requirement = {
    required: input.required,
    requiredPerDay: input.requiredPerDay,
    ...(periodStart === null
      ? {}
      : { periodStart: addDays(input.first, periodStart) }),
    ...(periodEnd === null
      ? {}
      : { periodEnd: addDays(input.first, periodEnd) }),
  };
  const checks = input.checks.map((spec, i) => header(input, spec, `c${i}`));
  const summarize = (/** @type {any[]} */ list) => {
    const summary = summarizeCheckDays({
      checks: list,
      dayKeys,
      today: todayKey,
      requirement,
    });
    sound(summary, dayKeys, todayKey, input.requiredPerDay);
    return summary;
  };
  return { checks, summarize, todayKey };
}

/**
 * Checks that began in the same millisecond may be listed in either order.
 * @param {Summary} summary
 */
function settled({ days, totals }) {
  return {
    totals,
    days: days.map((day) => ({ ...day, checkIds: [...day.checkIds].sort() })),
  };
}

it("puts each finished check on the Pacific day it began, and on no other", () => {
  many(history, (input) => {
    const { checks, summarize } = world(input);
    const { days } = summarize(checks);
    days.forEach((day, i) => {
      const mine = input.checks
        .map((spec, n) => ({ ...spec, checkId: `c${n}` }))
        .filter((spec) => spec.status === "completed" && spec.day === i);
      const reports = mine.filter((spec) => spec.flowType === "single-problem");
      assert.deepEqual(
        {
          completed: day.completed,
          reports: day.reports,
          issueCount: day.issueCount,
          checkIds: [...day.checkIds].sort(),
        },
        {
          completed: mine.length - reports.length,
          reports: reports.length,
          issueCount: mine.reduce((total, spec) => total + spec.issues, 0),
          checkIds: mine.map((spec) => spec.checkId).sort(),
        },
        day.date,
      );
    });
  });
});

it("counts the same in any order, with or without stray records", () => {
  many(history, (input) => {
    const { checks, summarize } = world(input);
    const shuffled = checks
      .map((check, i) => ({ check, key: input.order[i] }))
      .sort((a, b) => a.key - b.key)
      .map(({ check }) => check);
    const expected = settled(summarize(checks));
    assert.deepEqual(settled(summarize(shuffled)), expected);
    assert.deepEqual(
      settled(summarize([...input.stray, ...shuffled, ...input.stray])),
      expected,
    );
  });
});

it("gives one more check to its own day only, and never takes credit away", () => {
  many(history, (input) => {
    const { checks, summarize, todayKey } = world(input);
    const before = summarize(checks);
    const { day: at, issues } = input.extra;
    const counted = at >= 0 && at < input.span;
    for (const flowType of ["perimeter", "single-problem"]) {
      const perimeter = flowType === "perimeter";
      const extra = { ...header(input, input.extra, "extra"), flowType };
      const after = summarize([...checks, extra]);
      if (!counted) {
        assert.deepEqual(after, before, "A check outside the period counted");
        continue;
      }
      after.days.forEach((day, i) => {
        if (i !== at) assert.deepEqual(day, before.days[i], day.date);
      });
      const was = before.days[at];
      assert.deepEqual(
        { ...after.days[at], checkIds: [...after.days[at].checkIds].sort() },
        {
          ...was,
          // Only the status may follow from the new count.
          status: after.days[at].status,
          completed: was.completed + (perimeter ? 1 : 0),
          reports: was.reports + (perimeter ? 0 : 1),
          issueCount: was.issueCount + issues,
          checkIds: [...was.checkIds, "extra"].sort(),
        },
      );

      const elapsed = was.date <= todayKey;
      assert.deepEqual(after.totals, {
        ...before.totals,
        // A single report finds issues but earns no credit.
        completed: perimeter ? after.totals.completed : before.totals.completed,
        missed: perimeter ? after.totals.missed : before.totals.missed,
        recorded: before.totals.recorded + (perimeter && elapsed ? 1 : 0),
        issueCount: before.totals.issueCount + (elapsed ? issues : 0),
      });
      // Never less: a new check earns at most one credit and never a miss.
      // On a past day the credit is a miss taken back. Today has no misses
      // yet, and a day still to come has neither.
      const gained = after.totals.completed - before.totals.completed;
      const forgiven = before.totals.missed - after.totals.missed;
      assert(gained === 0 || gained === 1, `Credit moved by ${gained}`);
      assert.equal(forgiven, was.date < todayKey ? gained : 0);
      if (!elapsed) assert.equal(gained, 0, "Credit for a day not yet begun");
    }
  });
});

const today = "2027-01-04";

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
