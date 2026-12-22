import { t } from "../helpers/i18n.js";
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
const sampleSite = {
  siteId: "one",
  name: "Example Site",
  providerName: "Example & Partners",
  counts: {
    submissions: 2,
    checks: 2,
    issues: 1,
    actions: 1,
    deletions: 0,
    duplicates: 1,
  },
  groups: {
    issues: { Graffiti: 1 },
    actions: { task_completed: 1 },
    deletions: {},
  },
  active: true,
  submissionHours: [0, 1, 1],
  analysisHours: [null, 100, 0],
  succeeded: 1,
  failed: 1,
  pending: 0,
  analysis: { state: "red", percent: 50 },
  checks: { finished: 1, unfinished: 1 },
};
const summary = {
  now: "2026-10-24T10:00:00Z",
  start: "2026-10-24T07:00:00Z",
  trackingSince: "2026-10-20T07:00:00Z",
  sites: [sampleSite],
  network: { state: "green", percent: 100 },
  analysis: { state: "red", percent: 50 },
  pending: 0,
  duplicatesAvailable: false,
};
/** @param {import("@playwright/test").Page} page @param {boolean} [supervisor] */
async function setup(page, supervisor = true) {
  await page.addInitScript(() => {
    /** @type {any} */ (window).GOOD_NEIGHBOR_ADMIN_CONFIG = {
      apiBase: window.location.origin,
      localDebugAdmin: true,
    };
  });
  await page.route("http://127.0.0.1:5176/config.js", (route) =>
    route.fulfill({ contentType: "application/javascript", body: "" }),
  );
  await page.route("**/admin/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let json = {};
    if (path.endsWith("/session"))
      json = {
        role: supervisor ? "compliance-supervisor" : "compliance-manager",
        capabilities: {
          manageAdminUsers: supervisor,
          createEntities: supervisor,
        },
      };
    else if (path.endsWith("/profile")) json = { profile: {} };
    else if (path.endsWith("/system-status")) json = summary;
    else if (path.endsWith("/one/submissions"))
      json = {
        entries: [
          {
            id: "entry",
            at: summary.now,
            checkId: "c",
            artifactId: "a",
            text: "Litter near entrance",
          },
        ],
        cursor: null,
      };
    else if (path.endsWith("/one/duplicates"))
      json = {
        entries: [
          {
            id: "duplicate",
            eventKey: "duplicate",
            at: summary.now,
            taskId: "task",
          },
        ],
        cursor: null,
      };
    else if (path.endsWith("/duplicates/task"))
      json = {
        separated: true,
        pair: [{ text: "New observation" }, { text: "Earlier observation" }],
      };
    else if (path.endsWith("/media/c/a"))
      json = { text: "Litter near entrance" };
    await route.fulfill({ json });
  });
}
test("supervisor navigation, status drilldowns, filters and previews", async ({
  page,
}) => {
  await setup(page);
  await page.goto("/sites");
  await page
    .getByRole("link", { name: t("admin.status.menu"), exact: true })
    .click();
  await expect(page.locator("#status-title")).toHaveText(
    t("admin.status.title"),
  );
  await expect(page.locator(".status-page .site-back-link")).toHaveCount(0);
  await expect(page.locator(".status-row")).toHaveCount(8);
  await page.screenshot({
    path: "/tmp/system-status-overview.png",
    fullPage: true,
  });
  await page.locator('a[href="/system-status/checks"]').focus();
  await page.keyboard.press("Enter");
  await page
    .getByRole("button", { name: t("admin.status.unfinished"), exact: true })
    .click();
  await expect(page.locator("[data-filter=unfinished]")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.locator(".status-site-heading")).toContainText("1");
  await page.locator('a[data-status-route][href="/system-status"]').click();
  await page.locator('a[href="/system-status/submissions"]').click();
  await page.getByRole("button", { name: /Litter near entrance/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.locator('a[data-status-route][href="/system-status"]').click();
  await page.locator('a[href="/system-status/duplicates"]').click();
  await page.locator("[data-preview]").click();
  await expect(page.getByRole("dialog")).toContainText(
    t("admin.status.separated"),
  );
  await expect(page.getByRole("dialog")).toContainText("Earlier observation");
});
test("manager cannot open status or see its navigation link", async ({
  page,
}) => {
  await setup(page, false);
  await page.goto("/system-status");
  await expect(page).toHaveURL(/\/sites$/);
  await expect(page.locator("system-status-view")).toHaveCount(0);
  await expect(page.locator('a[href="/system-status"]')).toHaveCount(0);
});
test("sorts by submissions and returns to Status from both health views", async ({
  page,
}) => {
  await setup(page);
  await page.route("**/admin/v1/system-status", (route) =>
    route.fulfill({
      json: {
        ...summary,
        sites: [
          sampleSite,
          {
            ...sampleSite,
            siteId: "two",
            name: "Alpha",
            counts: { ...sampleSite.counts, submissions: 0 },
          },
          { ...sampleSite, siteId: "three", name: "Zulu" },
        ],
      },
    }),
  );
  await page.goto("/system-status/network");
  const names = page.locator(".status-site-heading h3");
  await expect(names).toHaveText(["Example Site", "Zulu", "Alpha"]);
  await expect(page.locator(".status-site-identity small").first()).toHaveText(
    sampleSite.providerName,
  );
  const sort = page.locator("#status-sort");
  const width = () => sort.evaluate((element) => element.clientWidth);
  const activityWidth = await width();
  await sort.click();
  await page.getByRole("option", { name: t("admin.status.siteName") }).click();
  await expect.poll(width).toBeLessThan(activityWidth);
  await sort.click();
  await page
    .getByRole("option", { name: t("admin.status.fewestSubmissions") })
    .click();
  await expect(names).toHaveText(["Alpha", "Example Site", "Zulu"]);
  await sort.click();
  await page
    .getByRole("option", { name: t("admin.status.mostSubmissions") })
    .click();
  await expect(names).toHaveText(["Example Site", "Zulu", "Alpha"]);
  const back = page.locator("#status-panel-status").getByRole("link", {
    name: t("admin.status.back"),
  });
  await expect(back).toHaveText("");
  await back.press("Enter");
  await expect(page.locator("#status-row-network")).toBeVisible();
  await page.locator("#status-row-analysis").click();
  await expect(names).toHaveText(["Alpha", "Example Site", "Zulu"]);
  await expect(back).toBeVisible();
  await page.locator("#status-tab-control").click();
  await expect(page.locator("a[data-status-route]")).toHaveCount(0);
  await page.locator("#status-tab-status").click();
  await expect(page).toHaveURL(/\/system-status$/);
  await expect(page.locator("#status-row-analysis")).toBeVisible();
});
test("keyboard tab navigation preserves the Status detail and tab focus", async ({
  page,
}) => {
  await setup(page);
  await page.goto("/system-status/network");
  await expect(page.locator(".status-site")).toHaveCount(1);
  const status = page.locator("#status-tab-status");
  const control = page.locator("#status-tab-control");
  await status.press("Home");
  await expect(status).toBeFocused();
  await status.press("ArrowRight");
  await expect(control).toBeFocused();
  await control.press("ArrowLeft");
  await expect(status).toBeFocused();
  await expect(page).toHaveURL(/\/system-status\/network$/);
  await expect(page.locator("#status-detail-title")).toHaveText(
    t("admin.status.network"),
  );
  await status.press("Enter");
  await expect(page).toHaveURL(/\/system-status$/);
});

test("health view is accessible and fits mobile", async ({ page }) => {
  await setup(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/system-status/network");
  await expect(page.locator(".status-site")).toHaveCount(1);
  const results = await new AxeBuilder({ page })
    .include(".status-page")
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(results.violations).toEqual([]);
  for (const width of [320, 360, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
  await page.screenshot({
    path: "/tmp/system-status-mobile.png",
    fullPage: true,
  });
});

test("health indicators explain their thresholds on hover and focus", async ({
  page,
}) => {
  await setup(page);
  await page.goto("/system-status");
  await expect(page.locator(".status-notice")).toHaveCount(0);
  await expect(page.locator(".status-row-value small")).toHaveCount(0);
  await page.locator("#status-row-network .status-dot").hover();
  const network = page.locator('wa-tooltip[for="status-row-network"]');
  await expect(network).toHaveAttribute("open", "");
  await expect(network).toHaveText(t("admin.status.networkTooltip.green"));
  await page.locator("#status-row-analysis").focus();
  const analysis = page.locator('wa-tooltip[for="status-row-analysis"]');
  await expect(analysis).toHaveAttribute("open", "");
  await expect(analysis).toHaveText(t("admin.status.analysisTooltip.red"));
  await page.keyboard.press("Escape");
  await expect(analysis).not.toHaveAttribute("open", "");
  for (const kind of ["network", "analysis"]) {
    await page.goto(`/system-status/${kind}`);
    await expect(page.locator("h1#status-title")).toHaveText(
      t("admin.status.title"),
    );
    await expect(
      page.locator(".status-detail-heading .site-back-link + h2"),
    ).toHaveText(t(`admin.status.${kind}`));
    const info = page.locator(
      ".status-detail-header .status-updated #status-window-info",
    );
    const tooltip = page.locator('wa-tooltip[for="status-window-info"]');
    await info.hover();
    await expect(tooltip).toHaveAttribute("open", "");
    await expect(tooltip).toHaveText(t("admin.status.today"));
    await page.keyboard.press("Escape");
    await expect(tooltip).not.toHaveAttribute("open", "");
    await info.focus();
    await expect(tooltip).toHaveAttribute("open", "");
  }
});

test("renews cached thumbnail URLs without discarding loaded submissions", async ({
  page,
}) => {
  await setup(page);
  let lists = 0;
  await page.route("**/one/submissions", (route) => {
    lists++;
    return route.fulfill({
      json: {
        entries: [
          {
            id: "photo",
            checkId: "c",
            artifactId: "a",
            at: summary.now,
            url: "/old-thumbnail.svg",
            urlExpiresAt: new Date(Date.now() + 30000).toISOString(),
          },
        ],
        cursor: null,
      },
    });
  });
  await page.route("**/*thumbnail.svg", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
    }),
  );
  await page.route("**/media/c/a?thumbnail=true", (route) =>
    route.fulfill({
      json: {
        url: "/renewed-thumbnail.svg",
        urlExpiresAt: new Date(Date.now() + 300000).toISOString(),
        checkId: "c",
        artifactId: "a",
      },
    }),
  );
  await page.goto("/system-status/submissions");
  await expect(page.locator(".status-tile img")).toHaveAttribute(
    "src",
    "/old-thumbnail.svg",
  );
  await page.locator("#status-refresh").click();
  await expect(page.locator(".status-tile img")).toHaveAttribute(
    "src",
    "/renewed-thumbnail.svg",
  );
  expect(lists).toBe(1);
});

for (const obsoleteFails of [false, true]) {
  test(`refresh ignores obsolete entry ${obsoleteFails ? "errors" : "responses"}`, async ({
    page,
  }) => {
    await setup(page);
    let refreshes = 0;
    await page.route("**/admin/v1/system-status", (route) =>
      route.fulfill({
        json: {
          ...summary,
          sites: [
            {
              ...sampleSite,
              counts: {
                ...sampleSite.counts,
                submissions: ++refreshes === 1 ? 2 : 3,
              },
            },
          ],
        },
      }),
    );
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    let lists = 0;
    await page.route("**/one/submissions", async (route) => {
      const first = ++lists === 1;
      if (first) await gate;
      if (first && obsoleteFails)
        return route.fulfill({ status: 500, json: { error: "old failure" } });
      return route.fulfill({
        json: {
          entries: [
            {
              id: first ? "old" : "new",
              at: summary.now,
              text: first ? "Stale submission" : "Fresh submission",
            },
          ],
          cursor: null,
        },
      });
    });
    await page.goto("/system-status/submissions");
    await expect.poll(() => lists).toBe(1);
    await page.locator("#status-refresh").click();
    await expect(page.locator(".status-filmstrip")).toContainText(
      "Fresh submission",
    );
    release();
    // Wait for the obsolete request to settle, then check that no stale cache
    // or error can replace the new generation's content.
    await page.waitForResponse((response) =>
      response.url().endsWith("/one/submissions"),
    );
    await page.locator("#status-refresh").click();
    await expect(page.locator(".status-filmstrip")).toContainText(
      "Fresh submission",
    );
    await expect(page.locator(".status-filmstrip")).not.toContainText(
      "Stale submission",
    );
    await expect(page.locator("[data-load]")).toHaveCount(0);
  });
}

test("global silent filing control confirms both directions, cancels safely, and preserves failed drafts", async ({
  page,
}) => {
  const errors = /** @type {string[]} */ ([]);
  page.on("pageerror", (error) => errors.push(error.message));
  await setup(page);
  let saved = { enabled: true, revision: 0 };
  let fail = false;
  const writes =
    /** @type {Array<{enabled: boolean, revision: number}>} */ ([]);
  await page.route("**/admin/v1/system-controls", (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON();
      writes.push(body);
      if (fail)
        return route.fulfill({
          status: 409,
          json: { error: "control_changed" },
        });
      saved = { enabled: body.enabled, revision: saved.revision + 1 };
    }
    return route.fulfill({ json: { silent311: saved } });
  });
  await page.goto("/system-status");
  const statusTab = page.getByRole("tab", {
    name: t("admin.status.tab.status"),
    exact: true,
  });
  await expect(statusTab).toHaveAttribute("aria-selected", "true");
  await statusTab.focus();
  await page.keyboard.press("ArrowRight");
  const panel = page.locator("#status-panel-control");
  await expect(panel).toBeVisible();
  const select = page.locator("#silent-311-enabled");
  const save = page.locator("#silent-311-save");
  await expect(select).toHaveJSProperty("value", "true");
  await expect(save).toBeDisabled();
  await select.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await save.click();
  const dialog = page.locator("#silent-311-confirm");
  await expect(dialog).toContainText(t("admin.status.control.confirmDisable"));
  await expect(page.locator("#silent-311-confirm-save")).toHaveClass(
    /btn-danger/,
  );
  await page.locator("#silent-311-cancel").click();
  expect(writes).toHaveLength(0);
  await expect(select).toHaveJSProperty("value", "false");
  await save.click();
  await page.locator("#silent-311-confirm-save").click();
  await expect(save).toBeDisabled();
  expect(writes).toEqual([{ enabled: false, revision: 0 }]);
  await select.click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await save.click();
  await expect(dialog).toContainText(t("admin.status.control.confirmEnable"));
  await expect(page.locator("#silent-311-confirm-save")).toHaveClass(
    /btn-primary/,
  );
  fail = true;
  await page.locator("#silent-311-confirm-save").click();
  await expect(panel.getByRole("alert")).toHaveText(
    t("admin.status.control.changed"),
  );
  await expect(select).toHaveJSProperty("value", "true");
  await expect(save).toBeEnabled();
  await page.locator("#silent-311-reload").click();
  await expect(select).toHaveJSProperty("value", "false");
  fail = false;
  await select.click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await save.click();
  await page.locator("#silent-311-confirm-save").click();
  await expect(save).toBeDisabled();
  expect(saved.enabled).toBe(true);
  const accessibility = await new AxeBuilder({ page })
    .include(".status-page")
    .analyze();
  expect(accessibility.violations).toEqual([]);
  expect(errors).toEqual([]);
  await page.screenshot({ path: "/private/tmp/silent-filing-control.png" });
});

test("silent filing cannot be edited or saved while reloading its revision", async ({
  page,
}) => {
  await setup(page);
  let reads = 0;
  let release = () => {};
  const pending = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  await page.route("**/admin/v1/system-controls", async (route) => {
    if (++reads > 1) await pending;
    await route.fulfill({
      json: { silent311: { enabled: true, revision: 0 } },
    });
  });
  await page.goto("/system-status");
  await page.locator("#status-tab-control").click();
  const select = page.locator("#silent-311-enabled");
  await expect(select).toHaveJSProperty("disabled", false);
  await select.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(page.locator("#silent-311-save")).toBeEnabled();
  await page.locator("#silent-311-reload").click();
  await expect(select).toHaveJSProperty("disabled", true);
  await expect(page.locator("#silent-311-save")).toBeDisabled();
  release();
  await expect(select).toHaveJSProperty("disabled", false);
  await expect(select).toHaveJSProperty("value", "true");
  await expect(page.locator("#silent-311-save")).toBeDisabled();
});

test("311 recovery groups jobs, loads evidence on demand and discards incomplete reads", async ({
  page,
}) => {
  await setup(page);
  let fail = false;
  let reads = 0;
  const item = {
    siteName: "Example <Site>",
    siteId: "one",
    taskId: "sample-task",
    state: "completed",
    category: "Graffiti",
    failures: ["creation"],
    recommendation: "verifyEnded",
    references: [{ sourceRequestId: "example-source", serviceCode: "1.2.3" }],
    timeline: ["created", "resolved"].map((phase) => ({
      phase,
      id: "SF311_JOB#sample-task#" + phase,
      status: "retry",
      failure: "creation",
      createdAt: summary.now,
      recordedAt: summary.now,
    })),
    checkId: "c",
    artifactIds: ["a"],
  };
  await page.route("**/admin/v1/system-status/recovery*", (route) => {
    expect(route.request().method()).toBe("GET");
    reads++;
    if (route.request().url().includes("cursor=one"))
      return fail
        ? route.fulfill({ status: 503, json: {} })
        : route.fulfill({ json: { sitesRead: 1, cases: [], cursor: null } });
    return route.fulfill({
      json: { sitesRead: 1, cases: [item], cursor: "one" },
    });
  });
  await page.goto("/system-status");
  const link = page.getByRole("tab", { name: t("admin.status.tab.recovery") });
  await link.focus();
  expect(reads).toBe(0);
  await link.press("Enter");
  await expect(link).toBeFocused();
  await expect(link).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/\/system-status\/recovery$/);
  const panel = page.locator("sf311-recovery");
  await expect(panel.getByRole("status")).toHaveText(
    t("admin.status.recovery.count", { sites: 2, cases: 1, jobs: 2 }),
  );
  await expect(
    panel.locator('[data-section="unresolved"] .recovery-columns > span'),
  ).toHaveText(
    ["site", "issue", "status", "failure"].map((key) =>
      t("admin.status.recovery.column." + key),
    ),
  );
  await expect(panel.locator("summary")).not.toContainText(
    t("admin.status.recovery.jobs", { count: 2 }),
  );
  const search = panel.locator("#recovery-search input");
  await search.fill("absent");
  await expect(panel.locator("details")).toBeHidden();
  await search.fill("EXAMPLE-source");
  await expect(panel.locator("details")).toBeVisible();
  await search.fill("");
  await panel.locator("summary").press("Enter");
  await expect(panel.locator("summary .recovery-task-state")).toHaveCount(0);
  await expect(
    panel.locator(".recovery-body .recovery-task-state"),
  ).toBeVisible();
  await expect(panel.locator(".recovery-body .recovery-job-count")).toHaveText(
    t("admin.status.recovery.jobs", { count: 2 }),
  );
  const warning = panel.locator("wa-callout.recovery-blocked");
  await expect(warning).toBeVisible();
  await expect(warning.locator("strong")).toHaveText(
    t("admin.status.recovery.blocked.title"),
  );
  await expect(warning).toContainText(
    t("admin.status.recovery.blocked.permission"),
  );
  await expect(panel.locator("li")).toHaveCount(2);
  await expect(panel).toContainText(item.siteName);
  await expect(panel).toContainText(
    t("admin.status.recovery.action.verifyEnded"),
  );
  await expect(panel).toContainText("example-source");
  await panel.locator("[data-evidence]").click();
  await expect(panel).toContainText("Litter near entrance");
  await page.setViewportSize({ width: 320, height: 800 });
  expect(
    await panel.evaluate(
      (el) => el.scrollWidth <= document.documentElement.clientWidth,
    ),
  ).toBe(true);
  await expect(panel.locator(".recovery-cell-label")).toHaveCount(4);
  await expect(panel.locator(".recovery-cell-label").first()).toBeVisible();
  const audit = await new AxeBuilder({ page })
    .include(".recovery")
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(audit.violations).toEqual([]);
  fail = true;
  await page.locator("#status-refresh").click();
  await expect(panel.getByRole("status")).toHaveText(
    t("admin.status.recovery.error"),
  );
  await expect(panel.locator("details")).toHaveCount(0);
  await link.press("ArrowLeft");
  await expect(page.locator("#status-tab-control")).toBeFocused();
  await page.keyboard.press("End");
  await expect(link).toBeFocused();
  await link.press("ArrowRight");
  await expect(page.locator("#status-tab-status")).toBeFocused();
  await expect(page.locator("#status-row-network")).toBeVisible();
});

test("recovery accepts a single confirmation and shows the decision on the resolved tab", async ({
  page,
}) => {
  await setup(page);
  const modes = /** @type {string[]} */ ([]);
  let retired = false;
  const sample = {
    siteId: "one",
    siteName: "Sample",
    taskId: "task",
    state: "completed",
    category: "Graffiti",
    failures: ["creation"],
    references: [],
    recommendation: "verifyEnded",
    timeline: [
      {
        id: "sample-job",
        phase: "created",
        status: "retry",
        failure: "creation",
      },
    ],
    artifactIds: [],
  };
  await page.route("**/admin/v1/system-status/recovery", (route) => {
    const req = route.request();
    if (req.method() === "GET")
      return route.fulfill({
        json: {
          canRecover: true,
          sitesRead: 1,
          cases: retired
            ? [{ ...sample, outcome: { status: "recorded", action: "retire" } }]
            : [sample],
        },
      });
    const body = req.postDataJSON();
    modes.push(body.mode);
    expect(body).not.toHaveProperty("justification");
    if (body.mode === "apply") {
      expect(body.confirmation).toBe("preview-id");
      expect(body).not.toHaveProperty("verified");
      retired = true;
    }
    if (body.mode === "history")
      return route.fulfill({
        json: {
          entries: [
            {
              siteId: "one",
              taskId: "task",
              actor: "sample",
              action: "retire",
              at: summary.now,
              jobIds: ["sample-job"],
              justification: "<audit>",
            },
          ],
        },
      });
    return route.fulfill({
      json: {
        siteId: "one",
        taskId: "task",
        actions: ["defer", "retire"],
        action: body.action,
        jobIds: ["sample-job"],
        version: "v1",
        confirmation: "preview-id",
        queued: false,
      },
    });
  });
  await page.goto("/system-status/recovery");
  const recover = page.locator("[data-review]");
  await expect(recover).toHaveAccessibleName(
    t("admin.status.recovery.recover"),
  );
  await expect(page.locator(".recovery-body")).toBeHidden();
  await page.setViewportSize({ width: 320, height: 800 });
  await expect(recover).toBeVisible();
  const audit = await new AxeBuilder({ page })
    .include(".recovery")
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(audit.violations).toEqual([]);
  await recover.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("button", { name: t("common.close"), exact: true }),
  ).toBeVisible();
  await dialog.locator('[data-step="choose-retire"]').click();
  await expect(dialog.locator("wa-textarea")).toHaveCount(0);
  await expect(dialog.locator("wa-checkbox")).toHaveCount(0);
  await dialog.locator('[data-step="cancel"]').click();
  await expect(dialog).toHaveCount(0);
  expect(modes).toEqual(["options"]);
  await recover.click();
  await dialog.locator('[data-step="choose-retire"]').click();
  await dialog.locator('[data-step="apply"]').click();
  await expect(page.locator("#recovery-resolved wa-badge")).toHaveText(
    t("admin.status.recovery.new"),
  );
  await expect(page.locator("#decision-feedback")).toHaveCount(0);
  const resolved = page.locator('[data-section="resolved"] .recovery-case');
  await expect(page.locator("#decision-history")).toHaveCount(0);
  await expect(resolved).toBeHidden();
  await page.locator("#recovery-unresolved").press("ArrowRight");
  await expect(page.locator("#recovery-resolved")).toBeFocused();
  await expect(page.locator("#resolved-notice")).toBeEmpty();
  await resolved.locator("summary").click();
  await expect(resolved.locator(".decision-log")).toContainText(
    t("admin.status.recovery.decision.retire"),
  );
  await expect(resolved.locator(".decision-log")).toContainText("<audit>");
  await expect(resolved.locator("[data-review]")).toHaveCount(0);
  expect(modes).toEqual(["options", "options", "preview", "apply", "history"]);
});

test("recovery moves completed work into Resolved with the retry decision on the ticket", async ({
  page,
}) => {
  await setup(page);
  await page.clock.install();
  const jobId =
    "SF311_JOB#sample#recovery-00000000-0000-4000-8000-000000000001";
  const item = {
    siteName: "Example",
    siteId: "one",
    taskId: "sample",
    state: "open",
    references: [],
    failures: [],
    timeline: [{ id: jobId, phase: "recovery", status: "dispatched" }],
  };
  let polls = 0;
  const result = {
    jobId,
    action: "photo",
    at: summary.now,
    srNum: "1234567890",
  };
  await page.route("**/admin/v1/system-status/recovery*", (route) => {
    const req = route.request();
    if (req.method() === "GET")
      return route.fulfill({
        json: {
          cases: [
            {
              ...item,
              outcome: {
                ...result,
                status: polls >= 2 ? "recovered" : "queued",
              },
            },
          ],
          sitesRead: 1,
          canRecover: true,
        },
      });
    if (req.postDataJSON().mode === "history") {
      expect(req.postDataJSON()).toMatchObject({
        siteId: item.siteId,
        taskId: item.taskId,
      });
      return route.fulfill({
        json: {
          entries: [
            {
              siteId: item.siteId,
              taskId: item.taskId,
              at: summary.now,
              action: "photo",
              queued: true,
              jobIds: ["original"],
              outcome: {
                ...result,
                status: polls >= 2 ? "recovered" : "queued",
              },
            },
          ],
        },
      });
    }
    expect(req.postDataJSON()).toEqual({
      mode: "status",
      targets: [{ siteId: "one", jobId }],
    });
    polls++;
    return route.fulfill({
      json: {
        outcomes: [
          { ...result, status: polls === 1 ? "running" : "recovered" },
        ],
      },
    });
  });
  await page.goto("/system-status/recovery");
  const row = page.locator(".recovery-case");
  await expect(row.locator("summary [data-outcome=queued]")).toBeVisible();
  await expect(row.locator("[data-review]")).toHaveCount(0);
  await row.locator("summary").click();
  await page.clock.fastForward(10100);
  await expect(row.locator("summary wa-spinner")).toBeVisible();
  await expect(row.locator("[data-review]")).toHaveCount(0);
  await page.clock.fastForward(10100);
  await expect(row.locator("summary [data-outcome=recovered]")).toHaveText(
    t("admin.status.recovery.progress.recovered"),
  );
  await expect(page.locator("#recovery-resolved wa-badge")).toBeVisible();
  await page.locator("#recovery-resolved").click();
  await expect(page.locator("#resolved-notice")).toBeEmpty();
  await expect(row.locator("summary .recovery-result")).toHaveCount(0);
  await expect(row.locator("summary")).not.toContainText(result.srNum);
  await expect(
    row.locator(".recovery-body ol .recovery-result").last(),
  ).toContainText(result.srNum);
  await expect(row.locator(".recovery-body")).toBeVisible();
  await expect(row.locator("[data-review]")).toHaveCount(0);
  await page.clock.fastForward(11000);
  expect(polls).toBe(2);
  await page.reload();
  await expect(
    page.locator('[data-section="unresolved"] .recovery-case'),
  ).toHaveCount(0);
  await expect(
    page.locator('[data-section="resolved"] .recovery-case'),
  ).toHaveCount(1);
  await page.locator("#recovery-resolved").click();
  await row.locator("summary").click();
  await expect(row.locator(".decision-log")).toContainText(
    t("admin.status.recovery.decision.photo"),
  );
  await expect(row.locator(".decision-log")).toContainText(
    t("admin.status.recovery.success.photo"),
  );
  await expect(page.locator(".recovery")).not.toContainText(
    "admin.status.recovery.",
  );
});

test("recovery keeps the last status on a read error and restores review on failure", async ({
  page,
}) => {
  await setup(page);
  await page.clock.install();
  const jobId =
    "SF311_JOB#sample#recovery-00000000-0000-4000-8000-000000000002";
  const outcome = { jobId, action: "photo", at: summary.now, status: "queued" };
  const item = {
    siteName: "Example",
    siteId: "one",
    taskId: "sample",
    state: "open",
    references: [],
    failures: [],
    timeline: [{ id: jobId }],
    outcome,
  };
  let checks = 0;
  await page.route("**/admin/v1/system-status/recovery*", (route) => {
    const req = route.request();
    if (req.method() === "GET")
      return route.fulfill({
        json: {
          cases: [
            checks >= 2
              ? {
                  ...item,
                  outcome: {
                    ...outcome,
                    status: "failed",
                    reason: "attachment",
                  },
                  activeJobIds: [jobId],
                }
              : item,
          ],
          sitesRead: 1,
          canRecover: true,
        },
      });
    if (req.postDataJSON().mode === "history")
      return route.fulfill({
        json: {
          entries: [
            {
              siteId: "one",
              taskId: "sample",
              at: summary.now,
              action: "photo",
              jobIds: ["original"],
              queued: true,
              outcome,
            },
          ],
        },
      });
    if (++checks === 1) return route.fulfill({ status: 503, json: {} });
    return route.fulfill({
      json: {
        outcomes: [{ ...outcome, status: "failed", reason: "attachment" }],
      },
    });
  });
  await page.goto("/system-status/recovery");
  const row = page.locator(".recovery-case");
  await expect(row.locator("summary [data-outcome=queued]")).toBeVisible();
  await expect(row.locator("[data-review]")).toHaveCount(0);
  await page.clock.fastForward(10100);
  await expect(page.locator("#recovery-poll")).toHaveText(
    t("admin.status.recovery.pollError"),
  );
  await expect(row.locator("[data-review]")).toHaveCount(0);
  await row.locator("summary").click();
  await expect(
    page.locator(".decision-log [data-outcome=queued]"),
  ).toBeVisible();
  await page.clock.fastForward(10100);
  await expect(
    page.locator(".decision-log [data-outcome=failed]"),
  ).toBeVisible();
  await expect(row.locator("[data-review]")).toBeEnabled();
  await expect(row.locator("summary")).toContainText(
    t("admin.status.recovery.failure.attachment"),
  );
  await expect(page.locator("#recovery-poll")).toBeEmpty();
});

test("confirming a photo retry immediately tracks the new job on the same case", async ({
  page,
}) => {
  await setup(page);
  await page.clock.install();
  const item = {
    siteName: "Example",
    siteId: "one",
    taskId: "sample",
    state: "open",
    references: [],
    failures: ["attachment"],
    recommendation: "inspect",
    timeline: [
      {
        id: "original",
        phase: "created",
        status: "failed",
        failure: "attachment",
      },
    ],
  };
  const recoveryJobId =
    "SF311_JOB#sample#recovery-00000000-0000-4000-8000-000000000003";
  let loads = 0;
  await page.route("**/admin/v1/system-status/recovery*", (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      if (new URL(req.url()).searchParams.get("taskId") === "sample") {
        const outcome = {
          jobId: recoveryJobId,
          status: "recovered",
          action: "photo",
          srNum: "1234567890",
          at: summary.now,
        };
        return route.fulfill({
          json: {
            cases: [
              {
                ...item,
                outcome,
                timeline: [...item.timeline, { id: recoveryJobId, outcome }],
              },
            ],
            sitesRead: 1,
            canRecover: true,
          },
        });
      }
      loads++;
      return route.fulfill({
        json: { cases: [item], sitesRead: 1, canRecover: true },
      });
    }
    const body = req.postDataJSON();
    if (body.mode === "status") {
      expect(body.targets).toEqual([{ siteId: "one", jobId: recoveryJobId }]);
      return route.fulfill({
        json: {
          outcomes: [
            {
              jobId: recoveryJobId,
              status: "recovered",
              action: "photo",
              srNum: "1234567890",
              at: summary.now,
            },
          ],
        },
      });
    }
    return route.fulfill({
      json: {
        ...body,
        actions: ["defer", "photo"],
        jobIds: ["original"],
        version: "sample",
        confirmation: "preview",
        queued: true,
        recoveryJobId,
        queuedAt: summary.now,
      },
    });
  });
  await page.goto("/system-status/recovery");
  const row = page.locator(".recovery-case");
  await row.locator("[data-review]").click();
  const retryPhoto = page.locator('[data-step="choose-photo"]');
  await expect(retryPhoto).toHaveClass(/btn-danger/);
  await expect(page.locator('[data-step="choose-defer"]')).toHaveCount(0);
  await expect(page.getByRole("dialog")).not.toContainText(
    t("admin.status.recovery.restricted"),
  );
  await retryPhoto.click();
  await expect(page.locator("#decision-heading")).toHaveText(
    t("admin.status.recovery.confirmTitle", {
      action: t("admin.status.recovery.decision.photo"),
    }),
  );
  await expect(
    page.locator(".recovery-dialog .recovery-heading + p:has(+ dl)"),
  ).toHaveText(t("admin.status.recovery.effect.photo"));
  await expect(page.locator('[data-step="apply"]')).toHaveText(
    t("admin.status.recovery.confirm.photo"),
  );
  await expect(page.locator('[data-step="apply"]')).toHaveClass(/btn-danger/);
  await page.locator('[data-step="apply"]').click();
  await expect(row.locator("summary [data-outcome=queued]")).toBeVisible();
  await expect(row.locator("[data-review]")).toHaveCount(0);
  await page.clock.fastForward(10100);
  await page.locator("#recovery-resolved").click();
  await expect(row.locator("summary [data-outcome=recovered]")).toBeVisible();
  expect(loads).toBe(1);
});

test("recovery rechecks sibling jobs before resolving a successful retry", async ({
  page,
}) => {
  await setup(page);
  await page.clock.install();
  const jobId =
    "SF311_JOB#sample#recovery-00000000-0000-4000-8000-000000000004";
  const outcome = { jobId, status: "queued", action: "photo" };
  const item = {
    siteId: "one",
    siteName: "Sample",
    taskId: "sample",
    state: "open",
    references: [],
    timeline: [{ id: jobId, outcome }],
    failures: [],
    outcome,
  };
  let polls = 0;
  await page.route("**/admin/v1/system-status/recovery*", (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      const fresh = new URL(req.url()).searchParams.get("taskId") === "sample";
      return route.fulfill({
        json: {
          canRecover: true,
          sitesRead: 1,
          cases: [
            fresh
              ? {
                  ...item,
                  outcome: undefined,
                  unavailableReason: "manual",
                  failures: ["noteUnknown"],
                  timeline: [
                    { id: jobId, outcome: { ...outcome, status: "recovered" } },
                    {
                      id: "note",
                      phase: "note",
                      status: "failed",
                      failure: "noteUnknown",
                    },
                  ],
                }
              : item,
          ],
        },
      });
    }
    if (req.postDataJSON().mode === "history")
      return route.fulfill({ json: { entries: [] } });
    return route.fulfill({
      json: {
        outcomes: [
          { ...outcome, status: ++polls === 1 ? "stalled" : "recovered" },
        ],
      },
    });
  });
  await page.goto("/system-status/recovery");
  const row = page.locator("#cases-unresolved .recovery-case");
  await expect(row.locator("summary [data-outcome=queued]")).toBeVisible();
  await page.clock.fastForward(10100);
  await expect(row.locator("summary [data-outcome=stalled]")).toBeVisible();
  await expect(row.locator("[data-review]")).toHaveCount(0);
  await page.clock.fastForward(10100);
  await expect(row.locator("summary")).toContainText(
    t("admin.status.recovery.failure.noteUnknown"),
  );
  await expect(page.locator("#cases-resolved .recovery-case")).toHaveCount(0);
  await expect(page.locator("#resolved-notice")).toBeEmpty();
  await row.locator("summary").click();
  await expect(
    row.locator(".recovery-body [data-outcome=recovered]"),
  ).toBeVisible();
});
