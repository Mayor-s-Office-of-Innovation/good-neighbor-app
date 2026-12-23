import { test } from "vitest";
import assert from "node:assert/strict";
import { $, click, fill, routeTo, settle } from "../test-support/admin-dom.js";
import { mountAdmin, waitFor } from "../test-support/app-mount.js";
import { filterPages } from "../../frontend/src/domain/admin-filters.js";

const views = [
  ...[
    "sites",
    "providers",
    "programs",
    "managers",
    "provider-managers",
    "policies",
  ].map((page) => [page, "/" + page, "q=Example"]),
  ["training-progress", "/training?view=progress", "q=Example"],
  ["status-checks", "/system-status/checks", "state=finished"],
  [
    "administrators",
    "/administrators",
    "userStatus=suspended&userRole=compliance-manager&q=sample",
  ],
  ["insights", "/insights", "show=all"],
  [
    "insights-site",
    "/insights/sites/s1",
    "responseState=onTime&severityBand=minor",
  ],
  ["insights-reports", "/insights/reports", "reportType=export"],
  ["insights-trends", "/insights/trends", "period=2026-10"],
  ["insights-issues", "/insights/raw/issues", "issueStatus=open"],
  ["insights-checks", "/insights/raw/checks", "state=finished"],
  ["proactive-care", "/insights/raw/proactive-care", "period=2026-10"],
  ["complaints", "/insights/raw/complaints", "period=2026-10"],
];
test("every account filter page has a restore case", () =>
  assert.deepEqual(new Set(views.map(([page]) => page)), filterPages));
function setupFilters(page, query) {
  return (api) => {
    api.on("GET", /^session$/, (request) => {
      const reply = api.reply(request);
      return {
        ...reply,
        json: {
          ...reply.json,
          capabilities: { ...reply.json.capabilities, managePolicies: true },
          filters: { [page]: { query } },
        },
      };
    });
    api.on("GET", /^system-status$/, {
      json: {
        sites: [],
        now: "2026-10-24T10:00:00Z",
        start: "2026-10-24T07:00:00Z",
        trackingSince: "2026-10-20T07:00:00Z",
      },
    });
    api.on("GET", /^training\?progress=1/, {
      json: {
        providers: [],
        sites: [{ siteId: "a", name: "Example", count: 1 }],
      },
    });
    api.on("GET", /^policy\/draft$/, {
      json: {
        live: { document: { categories: [], rules: [] }, versionNumber: 1 },
        draft: { revision: 0 },
        active: {},
        draftVersionNumber: 2,
      },
    });
    api.on("GET", /^policy\/releases$/, { json: { releases: [] } });
    api.on("PUT", /^filters$/, { json: { saved: true } });
  };
}
test.each(views)(
  "restores and clears account filters for %s",
  async (page, path, query) => {
    const { api } = await mountAdmin(path, {
      insights: true,
      setup: setupFilters(page, query),
    });
    await settle();
    await waitFor(() => document.querySelector('[data-drop-filter="*"]'));
    for (const [k, v] of new URLSearchParams(query))
      assert.equal(new URLSearchParams(location.search).get(k), v);
    await click('[data-drop-filter="*"]');
    assert.deepEqual(api.calls("PUT", /^filters$/).at(-1)?.body, {
      page,
      query: "",
    });
    await routeTo(page === "sites" ? "/providers" : "/sites");
    await routeTo(path);
    for (const k of new URLSearchParams(query).keys())
      assert.equal(new URLSearchParams(location.search).has(k), false);
  },
);
test.each([
  [
    "administrators",
    "/administrators",
    "#admin-user-status-filter",
    "userStatus",
    "invited",
  ],
  [
    "insights-reports",
    "/insights/reports",
    "#insights-history-type",
    "reportType",
    "report",
  ],
  ["policies", "/policies", "#policy-search", "q", "Example"],
])(
  "saves %s changes through the control",
  async (page, path, selector, key, value) => {
    const { api } = await mountAdmin(path, {
      insights: true,
      setup: setupFilters(page, ""),
    });
    await waitFor(() => document.querySelector(selector));
    await fill(selector, value);
    assert.deepEqual(api.calls("PUT", /^filters$/).at(-1)?.body, {
      page,
      query: key + "=" + value,
    });
    await routeTo("/sites");
    await routeTo(path);
    await waitFor(() => document.querySelector(selector));
    assert.equal($(selector).value, value);
  },
);

test("an omitted filter read at sign-in still allows changes and resets", async () => {
  const { api } = await mountAdmin("/insights/reports?period=2026-Q4", {
    insights: true,
    setup(mock) {
      mock.on("GET", /^session$/, (request) => {
        const response = mock.reply(request);
        return { ...response, json: { ...response.json, filters: undefined } };
      });
      mock.on("PUT", /^filters$/, { json: { saved: true } });
    },
  });
  const writes = () =>
    api.calls("PUT", /^filters$/).map((request) => request.body);
  assert.deepEqual(writes(), []);
  await fill("#insights-history-type", "export");
  await routeTo("/sites");
  await routeTo("/insights/reports");
  assert.equal($("#insights-history-type").value, "export");
  await click('[data-drop-filter="*"]');
  assert.deepEqual(writes(), [
    { page: "insights-reports", query: "reportType=export" },
    { page: "insights-reports", query: "" },
  ]);
});
