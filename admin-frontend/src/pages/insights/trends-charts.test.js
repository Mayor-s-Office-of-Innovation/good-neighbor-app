import { expect, it } from "vitest";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import {
  chartData,
  loggedActivityCharts,
  trendCharts,
} from "./trends-charts.js";

it("shows the partial day but ends the linear fit at the last complete day", () => {
  const html = chartData({
    metric: "checks",
    kind: "bar",
    points: [
      { day: "2026-11-02", value: 6 },
      { day: "2026-11-03", value: 6 },
      { day: "2026-11-04", value: 1, partial: true },
    ],
  });
  expect(html).toContain(t("admin.insights.trend.partialDay"));
  expect(html).toContain(t("admin.insights.trend.partialDayNote"));
  expect(html).toMatch(/class="trends__fit"[^>]*d="M144.67 ([\d.]+) L294 \1"/);
});
it("filters care by type and buckets complaint submissions with partial coverage", () => {
  const days = Array.from({ length: 45 }, (_, index) => ({
    day: new Date(Date.UTC(2026, 9, index + 1)).toISOString().slice(0, 10),
    checks: null,
    issues: null,
    severity: null,
    categories: [],
    actions: {},
    resolutionHours: null,
    resolutionByAction: {},
    ...(index >= 2
      ? { care: { power_washed: 1, offered_help: 2 }, complaints: 2 }
      : {}),
  }));
  const [care, complaints] = loggedActivityCharts(days, "power_washed", true);
  expect(care.points.slice(0, 3).map(({ value }) => value)).toEqual([
    null,
    null,
    1,
  ]);
  expect(complaints.metric).toBe("complaintsWeekly");
  expect(complaints.points[0]).toEqual({
    day: "2026-10-01",
    endDay: "2026-10-07",
    value: 10,
    partial: true,
  });
  expect(complaints.points.at(-1)).toMatchObject({ value: 6, partial: true });
  expect(chartData(complaints)).toContain(
    t("admin.insights.trend.partialWeek"),
  );
});

it("keeps the retention edge out of activity fits without marking Checks partial", () => {
  const days = Array.from({ length: 45 }, (_, index) => ({
    day: new Date(Date.UTC(2026, 9, index + 1)).toISOString().slice(0, 10),
    checks: 2,
    issues: 0,
    severity: null,
    categories: [],
    actions: {},
    resolutionHours: null,
    resolutionByAction: {},
    care: { power_washed: 2 },
    complaints: 2,
    activityPartial: index === 0,
  }));
  const [care, complaints] = loggedActivityCharts(days, "", true);
  expect(care.points.slice(0, 2)).toMatchObject([
    { value: 2, partial: true },
    { value: 2, partial: false },
  ]);
  expect(complaints.points.slice(0, 2)).toMatchObject([
    { value: 14, partial: true },
    { value: 14, partial: false },
  ]);
  expect(trendCharts(days, "", "", true)[0].points[0].partial).toBeUndefined();
});
