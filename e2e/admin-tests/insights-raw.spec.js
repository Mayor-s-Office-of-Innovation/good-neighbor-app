import AxeBuilder from "@axe-core/playwright";
import { test, expect, mockAdmin } from "./admin-mock.js";
import { t } from "../helpers/i18n.js";
import { insightsReplies } from "./insights-mock.js";
import { setControl } from "./directory-helpers.js";

test("a supervisor opens a Severe Issue beside the list, sees its photos and notes, follows its Check, opens the full record and comes back to the same row", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true });
  await page.goto("/insights/raw/issues?period=2026-10");
  await setControl(
    page.locator('wa-select[data-filter="severityBand"]'),
    "severe",
  );
  await expect(page).toHaveURL(/severityBand=severe/);
  await expect(
    page.locator("[data-insights-table] [data-record-link]"),
  ).toHaveCount(1);
  await page.locator('[data-record-link="s1|t1"]').click();
  const panel = page.getByRole("dialog", {
    name: t("admin.insights.panel.issue"),
  });
  await expect(panel).toBeVisible();
  await expect(panel.locator('[data-photo-open="t1-u2-p1"] img')).toBeVisible();
  await expect(panel.locator("[data-record-notes]")).toContainText(
    "Synthetic note",
  );
  await expect(panel.locator("[data-rating-context]")).toContainText(
    t("admin.insights.origin.ai"),
  );
  await expect(panel.locator("[data-action-owner]")).toHaveText(
    t("admin.insights.record.provider"),
  );
  await panel.locator("[data-issue-origin] summary").press("Enter");
  await expect(panel.locator("[data-staff-edits]")).toContainText(
    t("admin.insights.origin.edited"),
  );
  for (const source of ["staff", "ai", "system"])
    await expect(
      panel
        .locator(`[data-issue-origin] [data-source-label="${source}"]`)
        .first(),
    ).toBeVisible();
  await panel.locator("[data-severity-guide] summary").press("Space");
  await expect(panel.locator("[data-severity-guide] li")).toHaveCount(3);
  // The list stays where it was behind the panel.
  await expect(page).toHaveURL(
    /\/insights\/raw\/issues\?period=2026-10&severityBand=severe$/,
  );
  await panel.locator("[data-parent-check]").click();
  await expect(
    page.getByRole("dialog", { name: t("admin.insights.panel.check") }),
  ).toBeVisible();
  await page.locator("#insights-panel-full").click();
  await expect(page).toHaveURL(/\/insights\/raw\/checks\/c1\?/);
  await page.locator('[data-crumb="root"]').click();
  await expect(page).toHaveURL(
    /\/insights\/raw\/issues\?period=2026-10&severityBand=severe$/,
  );
  await expect(page.locator('[data-record-link="s1|t1"]')).toBeFocused();
});

test("expanded issue guidance and response facts fit a narrow panel", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true });
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto("/insights/raw/issues?period=2026-10");
  await page.locator('[data-record-link="s1|t1"]').click();
  const panel = page.locator(".insights__panel");
  await expect(panel.locator("[data-action-owner]")).toBeVisible();
  await panel.locator("[data-severity-guide] summary").click();
  await panel.locator("[data-issue-origin] summary").click();
  await expect(panel.locator("[data-analysis-source]")).toBeVisible();
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
});

test("a compliance manager sees an Issue's record and its photos", async ({
  page,
}) => {
  await mockAdmin(page, {
    insights: true,
    role: "compliance-manager",
  });
  await page.goto("/insights/raw/issues?period=2026-10");
  await page.locator('[data-record-link="s1|t1"]').click();
  const panel = page.getByRole("dialog", {
    name: t("admin.insights.panel.issue"),
  });
  await expect(panel.locator("[data-parent-check]")).toBeVisible();
  await expect(panel.locator("[data-record-photos] img").first()).toBeVisible();
});

test("a supervisor exports every filtered Issue as CSV and stays on the list", async ({
  page,
}) => {
  const api = await mockAdmin(page, { insights: true });
  // The export polls every 2 seconds; a fake clock skips the wait.
  await page.clock.install();
  await page.goto("/insights/raw/issues?period=2026-10&severityBand=severe");
  await expect(
    page.locator("[data-insights-table] [data-record-link]"),
  ).toHaveCount(1);
  await page.locator("#insights-export").click();
  // The dialog counts what the list counted.
  await expect(page.locator("#insights-export-title")).toHaveText(
    t("admin.insights.export.title.issues", { count: 1 }),
  );
  await page.locator("#insights-export-confirm").click();
  await expect(page.locator("#insights-export")).toHaveText(
    t("admin.insights.export.exporting"),
  );
  // The poll's timer starts only once the POST returns, so step the clock until it fires.
  await expect(async () => {
    await page.clock.runFor(2000);
    await expect(page.getByRole("dialog")).toHaveAccessibleName(
      t("admin.insights.export.done"),
      { timeout: 500 },
    );
  }).toPass();
  await expect(page.locator("#insights-export-download")).toBeVisible();
  const [post] = api.calls("POST", /^reporting\/exports$/);
  expect(post.body).toEqual({
    dataset: "issues",
    period: "month",
    month: "2026-10",
    severityBand: "severe",
    sort: "latestActivityAt",
  });
  await expect(page).toHaveURL(
    /\/insights\/raw\/issues\?period=2026-10&severityBand=severe$/,
  );
});

test("on a phone, a Check's panel shows each Issue card's open marker and every fact in full", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/insights/raw/checks?period=2026-10");
  await expect(page.locator("[data-check-attribution]")).toHaveText(
    t("admin.insights.checkAttribution"),
  );
  await page.locator('[data-record-link="s1|c1"]').click();
  const panel = page.getByRole("dialog", {
    name: t("admin.insights.panel.check"),
  });
  await expect(panel.locator("[data-check-attribution]")).toHaveText(
    t("admin.insights.checkAttribution"),
  );
  const cards = panel.locator("[data-issue-row]");
  await expect(cards.first()).toBeVisible();
  for (const card of await cards.all()) {
    await expect(card.locator("[data-open-marker]")).toBeVisible();
    // The category is the card's heading, so a "Category" line above it would repeat it.
    const label = await card
      .locator("th[data-label]")
      .evaluate((th) => window.getComputedStyle(th, "::before").content);
    expect(label).toBe("none");
    // Each field reads "Label: value" on one line, so the card stays short.
    const stacked = await card
      .locator("td[data-label]")
      .evaluateAll(
        (cells) =>
          cells.filter(
            (td) =>
              window.getComputedStyle(td, "::before").display !== "inline",
          ).length,
      );
    expect(stacked).toBe(0);
  }
  const box = await panel.boundingBox();
  await expect(panel.locator("[data-fact]").first()).toBeVisible();
  for (const fact of await panel.locator("[data-fact] > *").all()) {
    const part = await fact.boundingBox();
    expect(
      part &&
        box &&
        part.x >= box.x &&
        part.x + part.width <= box.x + box.width,
    ).toBe(true);
  }
});

test("Raw Issues Group by control is named and Raw pages pass WCAG 2.2 AA Axe checks at desktop and narrow widths", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true, role: "compliance-manager" });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/insights/raw/issues?period=2026-10");
    await expect(page.locator("[data-insights-freshness]")).toContainText(
      "Nov",
    );
    await expect(
      page.getByRole("combobox", { name: t("admin.insights.raw.group") }),
    ).toBeVisible();
    for (const route of [
      "/insights/raw/issues?period=2026-10",
      "/insights/raw/checks?period=2026-10",
      "/insights/raw/proactive-care?period=2026-10",
      "/insights/raw/complaints?period=2026-10",
      "/insights/raw/issues/t1?siteId=s1&period=2026-10",
    ]) {
      if (route !== "/insights/raw/issues?period=2026-10") {
        await page.goto(route);
        await expect(page.locator("[data-insights-freshness]")).toContainText(
          "Nov",
        );
      }
      const audit = await new AxeBuilder({ page })
        .include("#main-content")
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(audit.violations).toEqual([]);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(overflow).toBe(false);
    }
  }
});

test("a compliance manager filters proactive care and opens complaint metadata in Raw data", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true, role: "compliance-manager" });
  await page.route(
    "**/admin/v1/sites/*/complaints/synthetic-complaint",
    (route) =>
      route.fulfill({
        json: {
          fields: {
            description: "Synthetic original description. ".repeat(45),
            detail: "Synthetic complaint summary",
          },
          files: [],
        },
      }),
  );
  await page.goto("/insights/raw/issues?period=2026-10");
  await page
    .getByRole("link", { name: t("admin.insights.proactive-care") })
    .click();
  await expect(
    page.getByRole("cell", { name: t("care.kind.powerWashed") }),
  ).toBeVisible();
  await setControl(page.locator("#activity-type"), "offered_help");
  await expect(
    page.getByText(t("admin.insights.activity.empty")),
  ).toBeVisible();
  await expect(page).toHaveURL(/activityType=offered_help/);
  await page
    .getByRole("link", { name: t("admin.insights.complaints") })
    .click();
  await expect(
    page.getByRole("cell", {
      name: t("admin.insights.activity.summaryAvailable"),
    }),
  ).toBeVisible();
  await page
    .getByRole("cell", { name: t("admin.insights.activity.summaryAvailable") })
    .click();
  const detail = page.getByRole("dialog", {
    name: t("admin.insights.activity.complaintDetail"),
  });
  await expect(
    detail.getByRole("region", {
      name: t("admin.insights.activity.complaintOriginal"),
    }),
  ).toContainText("Synthetic original description");
  await expect(
    detail.getByRole("region", {
      name: t("admin.insights.activity.complaintAiSummary"),
    }),
  ).toContainText("Synthetic complaint summary");
  await expect(
    detail.getByText(t("admin.insights.activity.summaryAvailable")),
  ).toHaveCount(0);
  const heading = detail.getByRole("heading", {
    name: t("admin.insights.activity.complaintDetail"),
  });
  const metadata = detail.locator("[data-complaint-meta]");
  const content = detail.locator("[data-complaint-content]");
  const headerTop = (await heading.boundingBox())?.y;
  const metadataTop = (await metadata.boundingBox())?.y;
  await content.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  expect(
    await content.evaluate((element) => element.scrollTop),
  ).toBeGreaterThan(0);
  expect((await heading.boundingBox())?.y).toBe(headerTop);
  expect((await metadata.boundingBox())?.y).toBe(metadataTop);
  await detail.getByRole("button", { name: t("common.close") }).click();
  await page.locator(".activity-detail-button").first().focus();
  await page.keyboard.press("Enter");
  await expect(detail).toBeVisible();
  await page.mouse.click(4, 4);
  await expect(detail).toBeHidden();
  await page.locator("#insights-export").click();
  await expect(page.locator("#insights-export-copy")).toHaveText(
    t("admin.insights.export.body.complaints"),
  );
});

test("activity paging preserves rows on failure and restarts after a snapshot change", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true });
  const first = insightsReplies["GET reporting/activity"].json;
  let cursorReads = 0;
  await page.route("**/admin/v1/reporting/activity?*", async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    if (!cursor)
      return route.fulfill({
        json: { ...first, nextCursor: cursorReads < 2 ? "next-page" : null },
      });
    cursorReads++;
    return route.fulfill({
      status: cursorReads === 1 ? 502 : 409,
      json: {
        error: cursorReads === 1 ? "reporting_failed" : "snapshot_changed",
      },
    });
  });
  await page.goto("/insights/raw/complaints?period=2026-10");
  const record = page.getByRole("cell", {
    name: t("admin.insights.activity.summaryAvailable"),
  });
  const more = page.locator("#activity-more");
  await more.click();
  await expect(
    page.getByText(t("admin.insights.raw.moreFailed"), { exact: false }),
  ).toBeVisible();
  await expect(record).toBeVisible();
  await more.click();
  await expect(page.getByText(t("admin.insights.raw.restarted"))).toBeVisible();
  await expect(record).toBeVisible();
  await expect(more).toHaveCount(0);
});

test("changing the complaint period updates the Trend analysis sidebar link", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true });
  await page.goto("/insights/raw/complaints?period=2026-10");
  await page.locator('[data-period-step="-1"]').click();
  const trends = page.getByRole("link", { name: t("admin.insights.trends") });
  await expect(trends).toHaveAttribute(
    "href",
    "/insights/trends?period=2026-09",
  );
  await trends.click();
  await expect(page).toHaveURL(/\/insights\/trends\?period=2026-09$/);
});

test("keyboard paging focuses the first newly added complaint on the last page", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true });
  const first = insightsReplies["GET reporting/activity"].json;
  await page.route("**/admin/v1/reporting/activity?*", (route) => {
    if (!new URL(route.request().url()).searchParams.has("cursor"))
      return route.fulfill({
        json: { ...first, total: 2, nextCursor: "next-page" },
      });
    return route.fulfill({
      json: {
        ...first,
        total: 2,
        records: [{ ...first.records[0], activityId: "second-complaint" }],
      },
    });
  });
  await page.goto("/insights/raw/complaints?period=2026-10");
  const more = page.locator("#activity-more");
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".activity-detail-button").nth(1)).toBeFocused();
  await expect(more).toHaveCount(0);
});
