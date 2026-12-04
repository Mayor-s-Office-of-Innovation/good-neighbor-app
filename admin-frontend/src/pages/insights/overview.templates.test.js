import { test } from "vitest";
import assert from "node:assert/strict";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { readOverview } from "./insights-query.js";
import { filtersView, resultsView } from "./overview.templates.js";

const october = {
  kind: "month",
  startDay: "2026-10-01",
  endDay: "2026-11-01",
  incomplete: false,
};

/** @param {Record<string, unknown>} change */
const row = (change) => ({
  siteId: "s1",
  name: "Example Site",
  managerId: "",
  status: "active",
  activity: { issuesCreated: 3 },
  response: { overdue: 0, late: 0 },
  maxSeverity: 3,
  checksPerDay: 2,
  checksOwedPerDay: 4,
  checksPerOwedDay: 2,
  issuesPer30Days: 2.9,
  publicContact: { state: "available" },
  ...change,
});

/** @param {Record<string, unknown>[]} sites */
function table(sites, search = "") {
  const html = resultsView({
    reply: {
      sites,
      siteCount: sites.length,
      meta: {
        interval: october,
        dataQuality: { reasons: [], coverageStart: "2026-01-01" },
      },
    },
    state: readOverview(search),
    siteHref: (id) => `/insights/sites/${id}`,
    names: { managerId: new Map(), providerId: new Map() },
  });
  const box = document.createElement("div");
  box.innerHTML = html;
  return box;
}

test("the Overview omits the issue-rate column and names the severity column", () => {
  const box = table([row({})]);
  assert.ok(
    !box.querySelector("[data-issues-rate], [data-sort-key=issuesPer30Days]"),
  );
  assert.match(
    box.querySelector("[data-sort-key=maxSeverity]")?.textContent ?? "",
    new RegExp(t("admin.insights.col.severity")),
  );
});

test("a Site that owes no Checks shows its average with no target bar", () => {
  const box = table([
    row({ checksOwedPerDay: null, checksPerOwedDay: null, checksPerDay: 1.2 }),
  ]);
  assert.equal(box.querySelector("[data-checks-per-day]")?.textContent, "1.2");
  assert.ok(!box.querySelector("[data-checks-meter]"));
});

test("a Site that owes Checks gets a bar against its own daily number", () => {
  const box = table([row({})]);
  assert.equal(
    box.querySelector("[data-checks-meter]")?.getAttribute("aria-label"),
    t("admin.insights.checksMeter", { value: "2.0", owed: 4, completed: "50" }),
  );
});

test("completion bands cover the threshold boundaries and cap the bar at 100%", () => {
  for (const [percent, band] of [
    [25, "red"],
    [26, "orange"],
    [50, "orange"],
    [51, "yellow"],
    [75, "yellow"],
    [76, "green"],
    [105, "green"],
  ]) {
    const box = table([row({ checksPerDay: percent, checksOwedPerDay: 100 })]);
    const meter = box.querySelector("[data-checks-meter]");
    assert.equal(meter?.getAttribute("data-checks-meter"), band);
    assert.equal(
      meter?.querySelector("span")?.style.inlineSize,
      `${Math.min(Number(percent), 100)}%`,
    );
  }
});

test("a manager's line carries their ID, so a late name fills in place", () => {
  const box = table([row({ managerId: "pm1" })]);
  assert.equal(box.querySelector('[data-manager="pm1"]')?.textContent, "pm1");
});

test("the overdue share rounds 23 of 80 to 28.8 percent", () => {
  const box = table([
    row({
      activity: { issuesCreated: 80 },
      response: { overdue: 23, notTimed: 0 },
    }),
  ]);
  assert.equal(
    box.querySelector("[data-overdue-percent]")?.textContent,
    t("admin.insights.overduePercent", { value: "28.8" }),
  );
});

test("the response column uses only overdue issues and excludes issues without a deadline", () => {
  const box = table([
    row({
      activity: { issuesCreated: 8 },
      response: { overdue: 1, late: 2, unknown: 1, notTimed: 4 },
    }),
  ]);
  assert.equal(
    box.querySelector("[data-overdue-percent]")?.textContent,
    t("admin.insights.overduePercent", { value: "25" }),
  );
  assert.equal(
    box.querySelector("[data-response-cell] .insights__meter"),
    null,
  );
  const empty = table([
    row({ activity: { issuesCreated: 1 }, response: { notTimed: 1 } }),
  ]);
  assert.equal(
    empty.querySelector("[data-response-cell]")?.textContent,
    t("admin.insights.none"),
  );
});

test("each filter is named by its field, so a picked value still says what it filters", () => {
  const box = document.createElement("div");
  box.innerHTML = filtersView(readOverview(""), {
    managerId: [],
    providerId: [],
    department: [],
  });
  for (const name of ["managerId", "providerId", "department"])
    assert.equal(
      box.querySelector(`[data-filter="${name}"]`)?.getAttribute("aria-label"),
      t(`admin.insights.field.${name}`),
    );
});

test("Missing data shows applicable reasons in both site status views", () => {
  const sites = [
    row({
      unknownEvidence: ["response", "publicContact", "siteContact", "terms"],
    }),
  ];
  for (const show of ["all", "top"]) {
    const box = table(sites, `?show=${show}`);
    const cell = box.querySelector("[data-missing-data]");
    assert.deepEqual(
      [...(cell?.querySelectorAll("[data-missing-reason]") ?? [])].map(
        (pill) => pill.textContent,
      ),
      [
        t("admin.insights.unknownReason.publicContact"),
        t("admin.insights.unknownReason.siteContact"),
        t("admin.insights.noTerms"),
      ],
    );
    assert.equal(cell?.querySelectorAll("wa-tooltip").length, 3);
  }
});
