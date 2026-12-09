import AxeBuilder from "@axe-core/playwright";
import { test, expect, mockAdmin } from "./admin-mock.js";
import { t, tPattern } from "../helpers/i18n.js";

/** @param {import("@playwright/test").Page} page
 * @param {Parameters<typeof mockAdmin>[1]} [options] */
async function mockChat(page, options) {
  const api = await mockAdmin(page, options);
  api.on("GET", /^session$/, (request) => {
    const reply = api.reply(request);
    reply.json.capabilities.askDashboardHelp = true;
    return reply;
  });
  return api;
}

test("opens by keyboard, displays cited help, reads a fresh count, and restores focus", async ({
  page,
}) => {
  await mockChat(page, { insights: true });
  /** @type {unknown[]} */
  const requests = [];
  await page.route("**/admin/v1/support", async (route) => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({
      json: {
        outcome: "answered",
        answer:
          "Open the Site from Sites. Use the search and filters to find the record you need. Check the Site name before opening its details. "
            .repeat(5)
            .trim(),
        sources: [
          { id: "DASH-04", title: "How do I find a Site?" },
          { id: "WORKFLOW-04", title: "Find records behind an Insights count" },
        ],
      },
    });
  });
  await page.route("**/admin/v1/reporting/issues?**", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has("limit")) return route.fallback();
    expect(params.get("responseState")).toBe("overdue");
    expect(params.get("period")).toBe("month");
    expect(params.get("limit")).toBe("1");
    if (params.has("month")) {
      await route.fulfill({ status: 400, json: { error: "future_period" } });
      return;
    }
    await route.fulfill({
      json: {
        total: 12,
        meta: {
          asOf: "2026-11-04T19:00:00Z",
          interval: {
            kind: "month",
            startDay: "2026-10-01",
            endDay: "2026-11-01",
          },
        },
      },
    });
  });

  await page.setViewportSize({ width: 825, height: 943 });
  await page.goto("/sites");
  const help = page.locator("dashboard-help");
  const launcher = help.locator(".dashboard-help__launcher");
  await expect(launcher).toHaveAccessibleName(t("admin.help.open"));
  await expect(launcher).toHaveText("");
  await launcher.focus();
  await page.keyboard.press("Enter");
  const dialog = help.getByRole("dialog", { name: t("admin.help.title") });
  const question = dialog.getByRole("textbox", {
    name: t("admin.help.question"),
  });
  await expect(question).toBeFocused();
  await expect(
    dialog.getByRole("button", { name: t("common.close") }),
  ).toBeVisible();
  const card = dialog.locator('[data-query="overdue"]');
  const contentBottomGap = await card.evaluate((button) => {
    const span = button.querySelector("span");
    if (!span) throw new Error("Missing question text");
    const text = span.getBoundingClientRect();
    return button.getBoundingClientRect().bottom - text.bottom;
  });
  expect(contentBottomGap).toBeGreaterThanOrEqual(12);
  const axe = await new AxeBuilder({ page })
    .include(".dashboard-help__panel")
    .analyze();
  expect(axe.violations).toEqual([]);
  await question.fill("How do I find a Site?");
  await dialog.locator('button[type="submit"]').click();
  const log = dialog.getByRole("log");
  await expect(log).toContainText("Open the Site from Sites.");
  await expect(log).toContainText("How do I find a Site?");
  await expect(log).toContainText(
    t("admin.help.sourceFaq", { question: "How do I find a Site?" }),
  );
  await expect(log).toContainText(t("admin.help.sourceCode"));
  expect(requests).toEqual([
    { question: "How do I find a Site?", locale: "en" },
  ]);

  await dialog.locator('[data-query="overdue"]').click();
  await expect(log).toContainText(t("admin.help.periodFallback"));
  await expect(log).toContainText(tPattern("admin.help.overdue"));
  await expect(log).toContainText("October 2026");
  await expect(
    log.getByRole("link", { name: t("admin.insights.raw") }),
  ).toHaveAttribute("href", /period=2026-10&responseState=overdue/);
  expect(requests).toHaveLength(1);

  const layout = await dialog.evaluate((panel) => {
    const scroll = panel.querySelector(".dashboard-help__scroll");
    const form = panel.querySelector("form");
    const lastReply = scroll?.querySelector('[role="log"]')?.lastElementChild;
    if (!scroll || !form || !lastReply) throw new Error("Missing chat layout");
    const composer = form.getBoundingClientRect();
    return {
      transcriptBottom: scroll.getBoundingClientRect().bottom,
      composerTop: composer.top,
      replyBottom: lastReply.getBoundingClientRect().bottom,
      scrolls: scroll.scrollHeight > scroll.clientHeight,
    };
  });
  expect(layout.scrolls).toBe(true);
  expect(layout.transcriptBottom).toBeLessThanOrEqual(layout.composerTop + 1);
  expect(layout.replyBottom).toBeLessThan(layout.composerTop);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(launcher).toBeFocused();
  await launcher.press("Enter");
  await dialog.getByRole("button", { name: t("common.close") }).click();
  await expect(dialog).toBeHidden();
  await expect(launcher).toBeFocused();
  await launcher.press("Enter");
  const records = dialog.getByRole("link", { name: t("admin.insights.raw") });
  await records.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/insights\/raw\/issues/);
  await expect(page.locator("#main-content h1")).toBeFocused();
});

test("keeps a supervisor-only data read out of a manager's session", async ({
  page,
}) => {
  await mockChat(page, { role: "compliance-manager" });
  let statusCalls = 0;
  await page.route("**/admin/v1/system-status", (route) => {
    statusCalls++;
    return route.fulfill({ json: {} });
  });
  await page.route("**/admin/v1/support", (route) =>
    route.fulfill({ json: { outcome: "live", query: "active" } }),
  );
  await page.goto("/sites");
  const help = page.locator("dashboard-help");
  await help.locator(".dashboard-help__launcher").click();
  await expect(help.locator('[data-query="active"]')).toHaveCount(0);
  await help
    .getByRole("textbox")
    .fill("How many Sites have recorded a check photo today?");
  await help.locator('button[type="submit"]').click();
  await expect(help.getByRole("log")).toContainText(
    t("admin.help.supervisorOnly"),
  );
  expect(statusCalls).toBe(0);
});

test("a typed data question renders the exact reporting breakdown", async ({
  page,
}) => {
  await mockChat(page, { insights: true });
  await page.route("**/admin/v1/support", (route) =>
    route.fulfill({
      json: {
        outcome: "live",
        query: {
          dataset: "issues",
          period: "latest",
          groupBy: "category",
          filters: { severityBand: "severe" },
        },
      },
    }),
  );
  await page.route("**/admin/v1/reporting/issues?**", (route) => {
    const { searchParams } = new URL(route.request().url());
    expect(searchParams.get("month")).toBe("latest");
    expect(searchParams.get("groupBy")).toBe("category");
    expect(searchParams.get("severityBand")).toBe("severe");
    return route.fulfill({
      json: {
        total: 9,
        groups: [{ label: "Synthetic category", count: 7 }],
        meta: {
          asOf: "2026-11-04T19:00:00Z",
          interval: { kind: "month", startDay: "2026-11-01" },
        },
      },
    });
  });
  await page.goto("/sites");
  const help = page.locator("dashboard-help");
  await help.locator(".dashboard-help__launcher").click();
  await help
    .getByRole("textbox")
    .fill("What types of issues were severe in the latest available month?");
  await help.locator('button[type="submit"]').click();
  await expect(help.getByRole("log")).toContainText(
    t("admin.help.dataGroup", { label: "Synthetic category", count: 7 }),
  );
  await expect(help.getByRole("log")).toContainText(
    t("admin.help.dataOther", { count: 2 }),
  );
  await expect(
    help.getByRole("link", { name: t("admin.insights.raw") }),
  ).toHaveAttribute("href", /period=2026-11&severityBand=severe/);
});

test("a comparison labels each period and distinguishes unavailable groups from zero", async ({
  page,
}) => {
  await mockChat(page, { insights: true });
  await page.route("**/admin/v1/support", (route) =>
    route.fulfill({
      json: {
        outcome: "live",
        query: {
          dataset: "issues",
          period: "2026-10",
          compareTo: "2026-11",
          groupBy: "category",
          filters: { severityBand: "severe" },
        },
      },
    }),
  );
  await page.route("**/admin/v1/reporting/issues?**", (route) => {
    const { searchParams } = new URL(route.request().url());
    const month = searchParams.get("month");
    expect(searchParams.get("groupBy")).toBe("category");
    expect(searchParams.get("severityBand")).toBe("severe");
    expect(["2026-10", "2026-11"]).toContain(month);
    const first = month === "2026-10";
    return route.fulfill({
      json: {
        total: first ? 9 : 2,
        groups: first
          ? [{ label: "Litter", count: 7 }]
          : [{ label: "Graffiti", count: 2 }],
        meta: {
          snapshotId: "comparison-fixture",
          asOf: "2026-11-04T19:00:00Z",
          interval: {
            kind: "month",
            startDay: `${month}-01`,
            incomplete: !first,
          },
        },
      },
    });
  });
  await page.goto("/sites");
  const help = page.locator("dashboard-help");
  await help.locator(".dashboard-help__launcher").click();
  await help
    .getByRole("textbox")
    .fill(
      "How did the number and types of severe issues change from October to November?",
    );
  await help.locator('button[type="submit"]').click();
  const log = help.getByRole("log");
  await expect(log).toContainText(
    t("admin.help.compareGroup", { label: "Litter", first: 7, second: 0 }),
  );
  await expect(log).toContainText(
    t("admin.help.compareGroup", { label: "Graffiti", first: "—", second: 2 }),
  );
  await expect(log).toContainText(t("admin.help.comparePartial"));
  await expect(log).toContainText(t("admin.help.compareTruncated"));
  await expect(
    log.getByRole("link", {
      name: t("admin.help.compareOpen", { period: "October 2026" }),
    }),
  ).toHaveAttribute("href", /period=2026-10/);
  await expect(
    log.getByRole("link", {
      name: t("admin.help.compareOpen", { period: "November 2026" }),
    }),
  ).toHaveAttribute("href", /period=2026-11/);
});

test("long date ranges ask the user to shorten each period", async ({
  page,
}) => {
  await mockChat(page, { insights: true });
  await page.route("**/admin/v1/support", (route) =>
    route.fulfill({ json: { outcome: "period_too_long" } }),
  );
  await page.goto("/sites");
  const help = page.locator("dashboard-help");
  await help.locator(".dashboard-help__launcher").click();
  await help
    .getByRole("textbox")
    .fill("How many complaints were reported in 2024 and 2025 combined?");
  await help.locator('button[type="submit"]').click();
  await expect(help.getByRole("log")).toContainText(
    t("admin.help.dataPeriodTooLong"),
  );
});

test("rollout off hides the composer while keeping data shortcuts", async ({
  page,
}) => {
  const api = await mockAdmin(page, { insights: true });
  await page.goto("/sites");
  const help = page.locator("dashboard-help");
  await help.locator(".dashboard-help__launcher").click();
  await expect(help.getByRole("textbox")).toHaveCount(0);
  await expect(help).toContainText(t("admin.help.shortcutsOnly"));
  await expect(help.locator('[data-query="overdue"]')).toBeVisible();
  await expect(help.locator('[data-query="active"]')).toBeVisible();
  expect(api.requests.some(({ path }) => path === "support")).toBe(false);
});

test("omitting a date leaves the month selection to the reporting API", async ({
  page,
}) => {
  await mockChat(page, { insights: true });
  await page.route("**/admin/v1/support", (route) =>
    route.fulfill({
      json: {
        outcome: "live",
        query: { dataset: "issues", period: "default" },
      },
    }),
  );
  await page.route("**/admin/v1/reporting/issues?**", (route) => {
    const { searchParams } = new URL(route.request().url());
    expect(searchParams.get("period")).toBe("month");
    expect(searchParams.has("month")).toBe(false);
    return route.fulfill({
      json: {
        total: 9,
        meta: {
          asOf: "2026-11-04T19:00:00Z",
          interval: { kind: "month", startDay: "2026-10-01" },
        },
      },
    });
  });
  await page.goto("/sites");
  const help = page.locator("dashboard-help");
  await help.locator(".dashboard-help__launcher").click();
  await help.getByRole("textbox").fill("How many issues were reported?");
  await help.locator('button[type="submit"]').click();
  await expect(help.getByRole("log")).toContainText("October 2026");
});
