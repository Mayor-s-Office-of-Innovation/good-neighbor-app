import AxeBuilder from "@axe-core/playwright";
import { test, expect, mockAdmin, gate } from "./admin-mock.js";
import { t } from "../helpers/i18n.js";
import { insightsReplies } from "./insights-mock.js";
import { setControl } from "./directory-helpers.js";

test("a supervisor opens a Severe Issue beside the list, sees its photos and notes, follows its Check, opens the full record and comes back to the same row", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true });
  await page.goto("/insights/raw/issues?period=2026-10");
  await page.locator("#insights-filters-toggle").click();
  await setControl(
    page.locator('wa-select[data-filter="severityBand"]'),
    "severe",
  );
  await expect(page).not.toHaveURL(/severityBand=severe/);
  await page.locator("#insights-filter-apply").click();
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
    const labelStyles = await page
      .locator("#insights-label-period, .insights__sortlabel")
      .evaluateAll((labels) =>
        labels.map((label) => {
          const { color, fontSize, fontWeight, lineHeight } =
            window.getComputedStyle(label);
          return { color, fontSize, fontWeight, lineHeight };
        }),
      );
    expect(labelStyles).toHaveLength(2);
    expect(labelStyles[1]).toEqual(labelStyles[0]);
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
  await page.locator("#insights-filters-toggle").click();
  await setControl(page.locator("#activity-type"), "offered_help");
  await page.locator("#insights-filter-apply").click();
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

test("changing period while saved Trend scope loads never requests all sites", async ({
  page,
}) => {
  const api = await mockAdmin(page, { insights: true });
  const pending = gate();
  api.on("GET", /^session$/, (request) => {
    const reply = api.reply(request);
    return {
      json: {
        ...reply.json,
        filters: {
          "insights-trends": {
            query: "period=2026-10",
            trend: { site: ["s1"] },
          },
        },
      },
    };
  });
  api.on("GET", /^reporting\/scope-options/, (request) => ({
    json: {
      ...api.reply(request).json,
      sites: [
        { siteId: "s1", name: "Example 1" },
        { siteId: "s2", name: "Example 2" },
      ],
    },
    delay: pending.promise,
  }));
  await page.goto("/insights/trends?period=2026-10");
  const trends = /^reporting\/trends$/;
  try {
    await page.locator('[data-period-step="-1"]').click();
    await expect(page).toHaveURL(/period=2026-09/);
    await api.expectNotSent("POST", trends);
  } finally {
    pending.release();
  }
  await expect
    .poll(() => api.calls("POST", trends).map((r) => r.body))
    .toEqual([
      expect.objectContaining({
        month: "2026-09",
        scope: expect.objectContaining({ siteIds: ["s1"] }),
      }),
    ]);
});

test("a Trend drilldown stays temporary when its period changes", async ({
  page,
}) => {
  const api = await mockAdmin(page, { insights: true });
  for (const tab of ["issues", "checks", "proactive-care", "complaints"]) {
    await page.goto(
      "/insights/raw/" + tab + "?period=2026-10&siteIds=s1&fromTrend=1",
    );
    await page.locator('[data-period-step="-1"]').click();
    await expect(page).toHaveURL(/period=2026-09/);
    const params = new URL(page.url()).searchParams;
    expect(params.get("fromTrend")).toBe("1");
    expect(params.get("siteIds")).toBe("s1");
    await api.expectNotSent("PUT", /^filters$/);
  }
});

test("trend points open the matching reporting day and Back restores chart focus", async ({
  page,
}) => {
  const api = await mockAdmin(page, { insights: true });
  api.on("POST", /^reporting\/trends$/, (request) => {
    const reply = api.reply(request);
    return {
      ...reply,
      json: {
        ...reply.json,
        scope: { siteCount: 1, siteIds: ["s1"] },
        days: ["2026-10-01", "2026-10-02"].map((day) => ({
          day,
          checks: 1,
          issues: 2,
          severity: 3,
          categories: [],
          actions: {},
          resolutionHours: null,
          resolutionByAction: {},
          care: {},
          complaints: 0,
        })),
        actionsAvailable: true,
        activityStart: "2026-10-01",
      },
    };
  });
  await page.goto("/insights/trends?period=2026-10");
  await expect(page.locator("#trend-edit")).toBeVisible();
  for (const selector of [
    "#trend-edit",
    "#trend-report",
    ".trends__scope-bar strong",
  ]) {
    await expect(page.locator(selector)).toHaveCSS("font-size", "14px");
  }
  expect((await page.locator("#trend-edit").boundingBox())?.height).toEqual(
    (await page.locator("#trend-report").boundingBox())?.height,
  );
  const styles = await page
    .locator("#insights-label-period, .trends__scope-bar > .insights__clabel")
    .evaluateAll((els) =>
      els.map((el) => {
        const { color, fontSize, fontWeight } = window.getComputedStyle(el);
        return { color, fontSize, fontWeight };
      }),
    );
  expect(styles).toHaveLength(2);
  expect(styles[0]).toEqual(styles[1]);
  const chart = (/** @type {string} */ metric) =>
    page.locator(`[data-trend-chart="${metric}"]`);
  await expect(chart("checks").locator("[data-records]")).toHaveAttribute(
    "href",
    /checks\?.*state=completed/,
  );
  for (const kind of ["actions", "resolution"]) {
    await expect(chart(kind).locator("details")).toBeVisible();
    await expect(chart(kind).locator("[data-records]")).toHaveCount(0);
  }
  const points = chart("issues").locator(".trends__day-target");
  await points.first().focus();
  await page.keyboard.press("ArrowRight");
  await chart("issues").locator("[data-point-records]").click();
  await expect(page.locator('[data-record-link="s1|t1"]')).toBeVisible();
  const params = new URL(page.url()).searchParams;
  expect(params.get("from")).toBe("2026-10-02");
  expect(params.get("to")).toBe("2026-10-02");
  expect(params.get("group")).toBe("created");
  await page.goBack();
  await expect(points.nth(1)).toBeFocused();
});

test("the filter drawer stages edits, restores focus and summarizes only secondary filters", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true });
  await page.goto("/insights?period=2026-10&show=all");
  const trigger = page.locator("#insights-filters-toggle");
  const dialog = page.locator("#insights-filter-drawer");
  const manager = dialog.locator('[data-filter="managerId"]');
  const first = page.locator("[data-site-row]").first();
  await expect(first).toBeVisible();
  await expect(
    page.locator('[data-drop-filter="period"],[data-drop-filter="show"]'),
  ).toHaveCount(0);
  const top = await first.evaluate((el) => el.getBoundingClientRect().top);
  await trigger.click();
  await expect(dialog).toBeVisible();
  expect(await first.evaluate((el) => el.getBoundingClientRect().top)).toBe(
    top,
  );
  await manager.getByRole("combobox").click();
  await manager.locator('wa-option[value="pm1"]').click();
  await expect(manager).toHaveJSProperty("value", "pm1");
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(page).not.toHaveURL(/managerId/);
  await trigger.click();
  await expect(manager).toHaveJSProperty("value", "");
  await setControl(manager, "pm1");
  await setControl(dialog.locator('[data-filter="providerId"]'), "v1");
  await expect(page).not.toHaveURL(/managerId/);
  await dialog.locator("#insights-filter-apply").click();
  await expect(trigger).toBeFocused();
  await expect(page).toHaveURL(/managerId=pm1/);
  await expect(page.locator('[data-drop-filter="providerId"]')).toBeVisible();
  await trigger.click();
  await dialog.locator("#insights-filter-clear").click();
  await dialog.locator("footer [data-dismiss]").click();
  await expect(page).toHaveURL(/providerId=v1/);
  await trigger.click();
  await dialog.locator("#insights-filter-clear").click();
  await dialog.locator("#insights-filter-apply").click();
  await expect(page).not.toHaveURL(/providerId|managerId/);
  await expect(page).toHaveURL(/period=2026-10&show=all/);
});

test("a narrow Raw data drawer keeps actions visible while its fields scroll", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true });
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/insights/raw/issues?period=2026-10");
  await page.locator("#insights-filters-toggle").click();
  const dialog = page.locator("#insights-filter-drawer");
  await expect(dialog).toBeVisible();
  expect(
    await dialog.evaluate((el) => [el.clientWidth, el.scrollWidth]),
  ).toEqual([320, 320]);
  await expect(dialog.locator("#insights-filter-apply")).toBeInViewport();
  await dialog
    .locator('[data-filter="responseState"]')
    .scrollIntoViewIfNeeded();
  await expect(dialog.locator("#insights-filter-apply")).toBeInViewport();
  const audit = await new AxeBuilder({ page })
    .include("#insights-filter-drawer")
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(audit.violations).toEqual([]);
});

test("the last issue filter cannot cover the drawer actions", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true });
  await page.goto("/insights/raw/issues?period=2026-10");
  for (const width of [1129, 390, 320]) {
    await page.setViewportSize({ width, height: 853 });
    await page.locator("#insights-filters-toggle").click();
    const drawer = page.locator("#insights-filter-drawer");
    const fields = drawer.locator(".insights__filter-fields");
    const footer = drawer.locator("footer");
    const buttons = footer.locator("button");
    await expect(buttons).toHaveCount(3);
    expect(
      await fields.evaluate((el) => el.getBoundingClientRect().bottom),
    ).toBeLessThanOrEqual(
      await footer.evaluate((el) => el.getBoundingClientRect().top),
    );
    for (const button of await buttons.all()) {
      expect(
        await button.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return [0.15, 0.5, 0.85].every((y) =>
            el.contains(
              document.elementFromPoint(
                r.left + r.width / 2,
                r.top + r.height * y,
              ),
            ),
          );
        }),
      ).toBe(true);
    }
    expect(
      await buttons.evaluateAll(
        (bs) =>
          new Set(bs.map((b) => window.getComputedStyle(b).paddingInlineStart))
            .size,
      ),
    ).toBe(1);
    const last = drawer.locator('[data-filter="responseState"]');
    await last.scrollIntoViewIfNeeded();
    expect(
      await last.evaluate((el) => el.getBoundingClientRect().bottom),
    ).toBeLessThanOrEqual(
      await footer.evaluate((el) => el.getBoundingClientRect().top),
    );
    await footer.locator("[data-dismiss]").click();
  }
});

test("Issues aligns the response header and opens data notes from the result count", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true });
  await page.setViewportSize({ width: 1129, height: 853 });
  await page.goto("/insights/raw/issues?period=2026-10");
  await expect(
    page.locator('[data-period-alert-row] [data-drop-filter="*"]'),
  ).toBeVisible();
  await expect(page.locator('[data-drop-filter="*"]')).toHaveCount(1);
  const group = page.locator("#insights-group");
  const download = page.locator("#insights-export");
  await expect(group).toBeVisible();
  const center = async (
    /** @type {import("@playwright/test").Locator} */ control,
  ) =>
    control.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return rect.top + rect.height / 2;
    });
  await expect(download).toBeVisible();
  expect(
    Math.abs((await center(group)) - (await center(download))),
  ).toBeLessThan(2);
  await page.setViewportSize({ width: 1110, height: 853 });
  expect((await download.boundingBox())?.height).toEqual(
    (await group.boundingBox())?.height,
  );
  const interval = page.locator("[data-insights-interval]");
  expect(
    Math.abs(
      (await center(interval)) -
        (await center(page.locator("#insights-count"))),
    ),
  ).toBeLessThan(2);
  expect(await center(page.locator("#insights-notes-toggle"))).toBeGreaterThan(
    await center(interval),
  );
  for (const key of ["severity", "response"]) {
    const id = "insights-tip-issue-" + key;
    await page.locator(`[popovertarget="${id}"]`).click();
    const bubble = page.locator("#" + id);
    await expect(bubble).toBeInViewport({ ratio: 0.99 });
    const source = bubble.locator("[data-source-label]");
    await expect(source).toHaveText(
      t(
        key === "severity"
          ? "admin.insights.origin.ai"
          : "admin.insights.origin.system",
      ),
    );
    await expect(source).toHaveCSS("display", "block");
    expect((await bubble.boundingBox())?.width).toBeGreaterThan(280);
    if (key === "severity") await expect(bubble.locator("li")).toHaveCount(3);
    await page.keyboard.press("Escape");
  }
  const headings = page.locator("[data-insights-table] thead th");
  await expect(headings.nth(4)).toBeVisible();
  const tops = await headings.evaluateAll((cells) =>
    cells.slice(0, 5).map((cell) => {
      const text =
        cell.querySelector(".insights__issue-heading")?.firstChild ??
        cell.firstChild;
      if (!text) throw new Error("Missing column heading");
      const range = document.createRange();
      range.selectNodeContents(text);
      return range.getBoundingClientRect().top;
    }),
  );
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
  for (const width of [1129, 390]) {
    await page.setViewportSize({ width, height: 853 });
    const toggle = page.locator("#insights-notes-toggle");
    const drawer = page.getByRole("dialog", {
      name: t("admin.insights.dataNotes"),
    });
    await toggle.click();
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText(t("admin.insights.deadlineNote"));
    await expect(drawer.locator("li")).toHaveCount(3);
    expect(
      await drawer.evaluate((el) => el.getBoundingClientRect().right),
    ).toBe(width);
    await drawer.getByRole("button", { name: t("common.close") }).click();
    await expect(toggle).toBeFocused();
  }
});

test("Data notes identify the sources used in each Insights view", async ({
  page,
}) => {
  await mockAdmin(page, { insights: true });
  for (const path of [
    "",
    "/raw/issues",
    "/raw/checks",
    "/raw/proactive-care",
    "/raw/complaints",
    "/trends",
  ]) {
    await page.goto("/insights" + path + "?period=2026-10");
    const toggle = page.locator("#insights-notes-toggle");
    if (!path) {
      const count = await page.locator("#insights-count").boundingBox();
      expect((await toggle.boundingBox())?.y).toBeGreaterThanOrEqual(
        (count?.y ?? 0) + (count?.height ?? 0),
      );
    }
    await toggle.click();
    const drawer = page.locator("#insights-data-notes");
    await expect(drawer).toBeVisible();
    await expect(
      drawer.getByRole("heading", { name: t("admin.insights.source.heading") }),
    ).toBeVisible();
    for (const source of ["staff", "system", "ai"]) {
      const rows = drawer.locator(`dd [data-source-label="${source}"]`);
      if (source === "ai" && path === "/raw/proactive-care")
        await expect(rows).toHaveCount(0);
      else
        await expect(rows.first()).toHaveText(
          t("admin.insights.origin." + source),
        );
    }
    await page.keyboard.press("Escape");
    await expect(toggle).toBeFocused();
  }
});
