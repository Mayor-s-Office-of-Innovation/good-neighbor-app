import { expect, it } from "vitest";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { chartData } from "./trends-charts.js";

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
