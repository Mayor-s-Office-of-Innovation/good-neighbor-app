import { summarizeCheckDays } from "../domain/check-compliance.js";
import { dayKeysBetween } from "../lib/pacific-dates.js";
import { checksOwedResolver } from "../lib/site-compliance.js";
import { one, whole } from "../test-support/fuzz.js";

// Each window crosses a month boundary and includes a Pacific clock change.
export const windows = [
  dayKeysBetween("2026-02-28", "2026-03-10"),
  dayKeysBetween("2026-10-30", "2026-11-03"),
];

/**
 * Choose what happened on each day before encoding any terms or timestamps.
 * @param {import("../test-support/fuzz.js").Random} random
 * @param {string[]} [dates]
 * @param {string} [siteId]
 * @returns {{siteId: string, days: {date: string, owed: number, recorded: number}[]}}
 */
export function siteHistory(
  random,
  dates = one(random, windows),
  siteId = "site",
) {
  const change = 1 + whole(random, dates.length - 1);
  const first = whole(random, 5);
  const second = whole(random, 5);
  const gap = whole(random, change);
  const days = dates.map((date, i) => ({
    date,
    owed: i >= change ? second : i < change - gap ? first : 0,
    recorded: whole(random, 5),
  }));
  return { siteId, days };
}

/**
 * Run the manager report's two counting functions on the same rows we give
 * Insights. Keep each Site's terms separate, as the handler's queries do.
 * @param {ReturnType<typeof siteHistory>} history
 * @returns {{site: {siteId: string}, checks: Record<string, string>[],
 *   terms: Record<string, unknown>[], evaluatedAt: string,
 *   reports: {key: string, summary: ReturnType<typeof summarizeCheckDays>,
 *     recorded: number, owed: number}[]}}
 */
export function checkReport({ siteId, days }) {
  const site = { siteId };
  const today = days[days.length - 1].date;
  const evaluatedAt = today + "T20:00:00.000Z";
  /** @type {Record<string, string>[]} */
  const checks = [];
  const terms = [];
  for (const [i, { date, owed, recorded }] of days.entries()) {
    if (owed && owed !== days[i - 1]?.owed) {
      const end = days.slice(i + 1).find((day) => day.owed !== owed);
      terms.push({
        siteId,
        termsVersionId: `term-${i}`,
        effectiveStart: date,
        expiresOnExclusive: end?.date,
        requiredChecksPerDay: owed,
        status: "active",
      });
    }
    // One overnight completion per worked day, except on the snapshot day.
    // Use the known evening offset in these 2026 windows independently of
    // the production calendar code that groups the resulting instants.
    const offset =
      date >= "2026-03-08" && date < "2026-11-01" ? "-07:00" : "-08:00";
    for (let n = 0; n < recorded; n++) {
      const start =
        n === 0 && date !== today
          ? Date.parse(date + "T23:59:00" + offset)
          : Date.parse(date + "T17:00:00Z") + n * 600_000;
      checks.push({
        siteId,
        checkId: `${siteId}-${date}-${n}`,
        status: "completed",
        flowType: "perimeter",
        startedAt: new Date(start).toISOString(),
        completedAt: new Date(start + 120_000).toISOString(),
      });
    }
  }
  terms.push({
    siteId,
    termsVersionId: "cancelled",
    effectiveStart: today,
    requiredChecksPerDay: 9,
    status: "cancelled",
  });
  terms.reverse();
  const { requirement, owedOn } = checksOwedResolver(site, terms, today);
  const months = new Set(days.map(({ date }) => date.slice(0, 7)));
  const reports = [...months].map((month) => {
    const scope = days.filter(({ date }) => date.startsWith(month));
    const summary = summarizeCheckDays({
      checks,
      dayKeys: scope.map(({ date }) => date),
      today,
      requirement,
      resolveRequired: owedOn,
    });
    return {
      key: `${siteId}|${month}`,
      summary,
      recorded: scope.reduce((sum, day) => sum + day.recorded, 0),
      owed: scope.reduce((sum, day) => sum + day.owed, 0),
    };
  });
  return { site, checks, terms, evaluatedAt, reports };
}
