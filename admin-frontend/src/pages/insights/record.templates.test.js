import { test } from "vitest";
import assert from "node:assert/strict";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { applyIssueContext } from "./issue-explanation.js";
import { formatInstant } from "./insights.templates.js";
import { issueBodyView, recordFailedView } from "./record.templates.js";

/** @param {string} html */
function parse(html) {
  const box = document.createElement("div");
  box.innerHTML = html;
  return box;
}

/** @param {Record<string, any>} issue */
const issueBody = (issue) =>
  parse(
    issueBodyView({
      reply: {
        issue: {
          issueId: "t1",
          siteId: "s1",
          category: "Unsecured gate",
          severity: 3,
          createdAt: "2026-10-02T17:00:00.000Z",
          ...issue,
        },
        check: null,
      },
      checkHref: "",
      level: 2,
      idPrefix: "insights-record",
    }),
  );

test("an Issue sent to 311 names its primary action", () => {
  const body = issueBody({ type: "city_escalation" });
  assert.equal(
    body.querySelector('[data-fact="action"] dd')?.textContent,
    t("admin.insights.record.action.cityEscalation"),
  );
});

test("an Issue with no recorded type says so as its primary action", () => {
  const body = issueBody({ type: null });
  assert.equal(
    body.querySelector('[data-fact="action"] dd')?.textContent,
    t("admin.insights.raw.notRecorded"),
  );
});

test("latest activity at the same moment as the response isn't listed twice", () => {
  const body = issueBody({
    firstResponseAt: "2026-10-03T17:00:00.000Z",
    latestActivityAt: "2026-10-03T17:00:00Z",
  });
  assert.deepEqual(
    [...body.querySelectorAll("[data-event]")].map((li) =>
      li.getAttribute("data-event"),
    ),
    ["created", "firstResponse"],
  );
});

test("latest activity after the response is listed last", () => {
  const body = issueBody({
    firstResponseAt: "2026-10-03T17:00:00.000Z",
    latestActivityAt: "2026-10-04T09:00:00.000Z",
  });
  assert.deepEqual(
    [...body.querySelectorAll("[data-event]")].map((li) => [
      li.getAttribute("data-event"),
      li.querySelector("time")?.textContent,
    ]),
    [
      ["created", formatInstant("2026-10-02T17:00:00.000Z")],
      ["firstResponse", formatInstant("2026-10-03T17:00:00.000Z")],
      ["latest", formatInstant("2026-10-04T09:00:00.000Z")],
    ],
  );
});

test("a record that isn't there says so for good, with no Retry", () => {
  const view = parse(
    recordFailedView("check", new Error("check_not_found"), "x-retry"),
  );
  assert.equal(
    view.querySelector('[data-insights-empty="check_not_found"]')?.textContent,
    t("admin.insights.record.notFound.check"),
  );
  assert.equal(view.querySelector("#x-retry"), null);
  const twoSites = parse(
    recordFailedView("issue", new Error("site_id_required"), "x-retry"),
  );
  assert.equal(
    twoSites.querySelector('[data-insights-empty="site_id_required"]')
      ?.textContent,
    t("admin.insights.record.needsSite.issue"),
  );
});

test("any other failure says why and offers Retry", () => {
  const view = parse(
    recordFailedView("issue", new Error("unavailable"), "x-retry"),
  );
  assert.ok(
    view
      .querySelector("[data-insights-failed] p")
      ?.textContent?.startsWith(t("admin.insights.record.failed.issue")),
  );
  assert.equal(view.querySelector("#x-retry")?.textContent, t("common.retry"));
});

test("first response compares the recommendation, elapsed time and overrun independently of resolution", () => {
  const body = issueBody({
    deadlineAt: "2026-10-03T17:00:00Z",
    firstResponseAt: "2026-10-04T00:00:00Z",
    resolvedAt: "2026-10-06T00:00:00Z",
    responseState: "late",
  });
  for (const [fact, count] of Object.entries({
    target: 24,
    elapsed: 31,
    beyond: 7,
  })) {
    assert.equal(
      body.querySelector(`[data-fact="${fact}"] dd`)?.textContent,
      t("reports.issues.duration.hours", { count }),
    );
  }
  assert.equal(
    body.querySelector('[data-response="late"]')?.textContent,
    t("admin.insights.response.late"),
  );
});

test("overdue, untimed and unknown records do not invent a first response or overrun", () => {
  for (const responseState of ["overdue", "unknown", "notTimed", "awaiting"]) {
    const body = issueBody({
      responseState,
      deadlineAt: responseState === "notTimed" ? null : "2026-10-03T17:00:00Z",
    });
    assert.equal(
      body.querySelector('[data-fact="elapsed"],[data-fact="beyond"]'),
      null,
    );
    assert.equal(
      Boolean(body.querySelector('[data-fact="target"]')),
      responseState !== "notTimed",
    );
    assert.equal(
      body.querySelector("[data-response]")?.textContent,
      t(`admin.insights.response.${responseState}`),
    );
  }
});

test("the rating source stays hidden until a matching assessment confirms it", () => {
  const issue = { category: "Litter", checkId: "c1", severity: 4 };
  const body = issueBody(issue);
  const region = /** @type {HTMLElement} */ (
    body.querySelector("[data-record-photos]")
  );
  const source = body.querySelector("[data-analysis-source]");
  assert.ok(source?.hasAttribute("hidden"));
  applyIssueContext(region, { ...issue, aiIdentified: false }, { issue });
  assert.ok(source?.hasAttribute("hidden"));
  applyIssueContext(
    region,
    { ...issue, aiIdentified: true, originalCategory: issue.category },
    { issue },
  );
  assert.equal(source?.hasAttribute("hidden"), false);
  assert.ok(source?.querySelector('[data-source-label="ai"]'));
});

test("a change after the snapshot does not rewrite the historical recommendation or rating", () => {
  const body = issueBody({ type: "onsite" });
  const region = /** @type {HTMLElement} */ (
    body.querySelector("[data-record-photos]")
  );
  const issue = { category: "Unsecured gate", checkId: "c1", severity: 3 };
  applyIssueContext(
    region,
    {
      ...issue,
      updatedAt: "2026-10-06T00:00:00Z",
      owner: "city",
      aiIdentified: true,
      actionChanged: true,
      ruleAction: "New action",
    },
    { issue, meta: { asOf: "2026-10-04T00:00:00Z" } },
  );
  assert.equal(
    body.querySelector("[data-analysis-source]")?.textContent,
    t("admin.insights.origin.newer"),
  );
  assert.ok(
    body
      .querySelector("[data-staff-edits]")
      ?.textContent?.includes(t("admin.insights.origin.changed")),
  );
  assert.equal(
    body.querySelector('[data-fact="action"] dd')?.textContent,
    t("admin.insights.record.action.onsite"),
  );
  assert.equal(body.querySelector("[data-action-owner]")?.textContent, "");
  assert.equal(body.querySelector('[data-source-label="ai"]'), null);
});
