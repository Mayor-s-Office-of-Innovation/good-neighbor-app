import { afterAll, expect, it } from "vitest";
import { portfolio } from "./seed-dev-dashboard-test.mjs";
import { buildFromRows } from "../src/reporting/test-build.js";
import {
  openTables,
  closeTestSnapshots,
} from "../src/reporting/api/test-projection.js";
import { overview } from "../src/reporting/api/read-model.js";
import {
  parseListQuery,
  parsePeriodParams,
} from "../src/reporting/api/requests.js";

afterAll(closeTestSnapshots);

it("reports the exercise week with checks, required totals and Birch's low-check warning", async () => {
  const { items } = portfolio(
    0,
    { email: "test@example.org", userId: "test" },
    "2026-12-15",
  );
  const rows = (type) => items.filter((item) => item.type === type);
  const sites = rows("site");
  const checks = rows("check");
  expect(sites).toHaveLength(5);
  for (const site of sites) {
    const first = checks.find((check) => check.siteId === site.siteId);
    expect(Date.parse(site.createdAt)).toBeLessThan(
      Date.parse(first.startedAt),
    );
    expect(site.perimeter.trim()).not.toBe("");
  }
  const evaluatedAt = "2026-12-15T20:00:00.000Z";
  const projection = await buildFromRows(
    {
      sites,
      checks,
      terms: rows("complianceTerms"),
      tasks: rows("action"),
      asOf: evaluatedAt,
    },
    evaluatedAt,
  );
  const snapshot = await openTables(projection);
  const from = "2026-12-07",
    to = "2026-12-14"; // Exclusive end of the December 7–13 exercise week.
  const result = await overview(snapshot, {
    interval: parsePeriodParams(
      { period: "custom", from, to },
      evaluatedAt,
      snapshot.dataDays,
    ),
    filter: {},
    list: parseListQuery("sites", {}),
    now: Date.parse(evaluatedAt),
  });
  const weekly = sites.map(({ siteId }) => {
    const row = result.sites.find((site) => site.siteId === siteId);
    const owed = projection.tables.checks_owed.filter(
      (day) => day.siteId === siteId && day.day >= from && day.day < to,
    );
    return [
      row.activity.completedPerimeterChecks,
      row.checksOwedPerDay === null
        ? null
        : owed.reduce((sum, day) => sum + day.checksOwed, 0),
      row.concerns.includes("fewChecks"),
    ];
  });
  expect(weekly).toEqual([
    [14, 14, false],
    [21, 35, true],
    [14, 14, false],
    [7, null, false],
    [14, 14, false],
  ]);
});
