import { test, vi } from "vitest";
import assert from "node:assert/strict";
import {
  $,
  $$,
  click,
  fill,
  missing,
  pageError,
  routeTo,
  settle,
  window,
} from "../test-support/admin-dom.js";
import { mountAdmin, waitFor } from "../test-support/app-mount.js";
import { gate } from "../../e2e/admin-tests/admin-mock.js";
import { failTimes } from "../../e2e/admin-tests/directory-helpers.js";
import { t } from "../../frontend/src/i18n/i18n.js";
import { appMessageError } from "./admin-error-messages.js";

// admin-app.js and pages/directory/directory.templates.js have no catalog key for this copy, so tests match their English.

const CONFIG_ERROR = "Admin login is not configured for this environment.";
const heading = () => $("admin-app h1").textContent.trim();
const url = () => window.location.pathname + window.location.search;

/** Page loads would leave the test document, so record them instead. */
function stubPageLoads() {
  return {
    assign: vi.spyOn(window.location, "assign").mockImplementation(() => {}),
    reload: vi.spyOn(window.location, "reload").mockImplementation(() => {}),
  };
}

/** Hold GET requests matching `pattern` until released. @param {any} api @param {RegExp} pattern */
function hold(api, pattern) {
  const held = gate();
  api.on("GET", pattern, async () => {
    await held.promise;
    return undefined;
  });
  return held;
}

/** @param {object} config */
const signedOut = (config) => () => {
  /** @type {any} */ (window).GOOD_NEIGHBOR_ADMIN_CONFIG = {
    apiBase: window.location.origin,
    localDebugAdmin: false,
    ...config,
  };
};

test("a failed session read offers a reload, without the server's own text", async () => {
  const loads = stubPageLoads();
  await mountAdmin("/sites", {
    setup: (api) => api.on("GET", /^session$/, failTimes(1)),
  });
  assert.equal(pageError(), t("admin.toast.requestFailed"));
  await click("#retry-page-load");
  assert.equal(loads.reload.mock.calls.length, 1);
});

test("an app moved in the page whose session read fails offers a reload", async () => {
  const loads = stubPageLoads();
  const { app, api } = await mountAdmin("/sites");
  api.on("GET", /^session$/, failTimes(1));
  app.remove();
  document.body.append(app);
  await settle();
  assert.equal(pageError(), t("admin.toast.requestFailed"));
  await click("#retry-page-load");
  assert.equal(loads.reload.mock.calls.length, 1);
});

test("an app moved in the page drops unsaved 311 changes", async () => {
  const { app } = await mountAdmin("/sites");
  await fill('[data-site-311="s1"]', false);
  app.remove();
  document.body.append(app);
  await settle();
  assert.equal($('[data-site-311="s1"]').checked, true);
  assert.ok(missing("[data-discard-311]"));
  // An unsaved-changes prompt would keep the user on /sites.
  await click("a[href='/providers']");
  assert.equal(url(), "/providers");
});

test("a remount doesn't join the old mount's held read", async () => {
  const held = gate();
  await mountAdmin("/sites", {
    setup: (api) =>
      api.on("GET", /^session$/, async () => {
        await held.promise;
        return undefined;
      }),
  });
  await mountAdmin("/sites");
  assert.ok($("admin-app").textContent.includes("Example Site"));
});

test("a failed route read retries the route once the role is known", async () => {
  const { api } = await mountAdmin("/sites");
  api.on("GET", /^sites\/s1(\?|$)/, failTimes(1, 503, "Site read failed"));
  await click('a[href="/sites/s1"]');
  assert.equal(pageError(), t("admin.toast.requestFailed"));
  await click("#retry-page-load");
  assert.equal(heading(), "Example Site");
  assert.ok(missing("#retry-page-load"));
});

test("a route read that fails after the user moves on stays silent", async () => {
  const { api } = await mountAdmin("/sites");
  const held = gate();
  api.on("GET", /^programs\/p1$/, async () => {
    await held.promise;
    return { status: 500, json: { error: "Late failure" } };
  });
  await routeTo("/programs/p1");
  await routeTo("/providers");
  held.release();
  await settle();
  assert.equal(pageError(), "");
  assert.ok(!missing('a[href="/providers/v1"]'));
});

test("a sign-in callback error is shown on load", async () => {
  await mountAdmin("/sites?error=access_denied");
  assert.equal(pageError(), t("admin.errors.loginFailed"));
});

test("a sign-in callback's own words never reach the error line", async () => {
  await mountAdmin("/sites?error=Any+sentence");
  assert.equal(pageError(), t("admin.toast.requestFailed"));
});

test("a valid sign-in callback exchanges its code and opens the dashboard", async () => {
  /** @type {any[]} */
  const exchanges = [];
  await mountAdmin("/sites?code=c1&state=s1", {
    setup: () => {
      signedOut({
        cognitoDomain: "https://auth.example.org",
        clientId: "example-client",
        redirectUri: "http://localhost/",
      })();
      window.sessionStorage.setItem("good-neighbor-admin-oauth-state", "s1");
      window.sessionStorage.setItem("good-neighbor-admin-pkce-verifier", "v1");
    },
    fetch: (requestUrl, init) => {
      if (requestUrl !== "https://auth.example.org/oauth2/token") return;
      exchanges.push(Object.fromEntries(new URLSearchParams(init.body)));
      return new Response(
        JSON.stringify({ access_token: "token-1", expires_in: 3600 }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.deepEqual(
    exchanges.map(({ code, code_verifier }) => [code, code_verifier]),
    [["c1", "v1"]],
  );
  assert.equal(url(), "/sites");
  assert.equal(pageError(), "");
  assert.ok(!missing("#directory-search-input"));
});

test("signed-out visitors without sign-in config see the config error", async () => {
  const { api } = await mountAdmin("/sites", { setup: signedOut({}) });
  assert.ok($("admin-app").textContent.includes(CONFIG_ERROR));
  await click("#sign-in");
  assert.equal(pageError(), t("admin.errors.loginUnavailable"));
  assert.equal($("#sign-in").disabled, false);
  assert.deepEqual(api.requests, []);
});

test("a configured sign-in sends the visitor to the login page", async () => {
  const loads = stubPageLoads();
  await mountAdmin("/sites", {
    setup: signedOut({
      cognitoDomain: "https://auth.example.org",
      clientId: "example-client",
    }),
  });
  assert.ok(!$("admin-app").textContent.includes(CONFIG_ERROR));
  await click("#sign-in");
  // The PKCE digest runs off the event loop, where settle() can't see it.
  await waitFor(() => loads.assign.mock.calls.length > 0);
  await settle();
  assert.equal(
    loads.assign.mock.calls.length,
    1,
    "sign-in should leave for the login page once",
  );
  const target = new URL(loads.assign.mock.calls[0][0]);
  assert.equal(
    target.origin + target.pathname,
    "https://auth.example.org/oauth2/authorize",
  );
  assert.equal(target.searchParams.get("client_id"), "example-client");
});

test("a blocked oversight lookup fails the route and offers a retry", async () => {
  await mountAdmin("/sites", {
    setup: (api) => api.fail("GET", /^oversight-options$/, 403, "forbidden"),
  });
  assert.equal(pageError(), t("admin.errors.forbidden"));
  assert.ok(!missing("#retry-page-load"));
});

test("a failed oversight lookup still loads and is retried on the next route", async () => {
  const { api } = await mountAdmin("/sites", {
    setup: (api) => api.on("GET", /^oversight-options$/, failTimes(1)),
  });
  assert.ok(!missing("#directory-title"));
  assert.equal(pageError(), "");
  await click('a[href="/providers"]');
  assert.ok(!missing('a[href="/providers/v1"]'));
  assert.equal(api.calls("GET", /^oversight-options$/).length, 2);
});

test("an empty session and empty lists still render the directory", async () => {
  await mountAdmin("/sites", {
    setup: (api) => {
      for (const pattern of [
        /^session$/,
        /^providers/,
        /^programs$/,
        /^program-managers$/,
        /^oversight-options$/,
      ])
        api.on("GET", pattern, { json: {} });
    },
  });
  assert.ok(!missing("#directory-title"));
  assert.ok(
    $("admin-app").textContent.includes("No sites match these filters."),
  );
  assert.ok(missing('a[href="/sites/new"]'));
});

test("directory sites pick up manager names and active assignments", async () => {
  await mountAdmin("/sites?manager=id:pm1", {
    setup: (api) => {
      const site = api.data.sites[0];
      site.oversight = { ...site.oversight, cityProgramManager: "Legacy Name" };
      api.data.programManagers.push({
        userId: "pm2",
        name: "Named Manager",
        status: "active",
      });
      api.data.sites.push({
        siteId: "s3",
        name: "Named Site",
        providerId: "v1",
        leadProgramId: "p1",
        status: "active",
        oversight: { cityProgramManagerId: "pm2", cityProgramManager: "Old" },
      });
      api.data.siteItems.s1.push(
        {
          sk: "COMPLIANCE_MANAGER#pm1",
          type: "siteComplianceManagerAssignment",
          managerId: "pm1",
          status: "active",
        },
        {
          sk: "COMPLIANCE_MANAGER#pm9",
          type: "siteComplianceManagerAssignment",
          managerId: "pm9",
          status: "inactive",
        },
      );
      api.on(
        "GET",
        /^providers\?directory=1$/,
        (/** @type {any} */ request) => {
          const reply = api.reply(request);
          reply.json.sites.push({ items: [{ sk: "ASSIGNED_USER#u9" }] });
          return reply;
        },
      );
    },
  });
  const options = $$('wa-select[name="manager"] wa-option').map((option) =>
    option.textContent.trim(),
  );
  assert.ok(options.includes("Casey Manager"));
  assert.ok(options.includes("Named Manager"));
  assert.ok(!options.includes("Legacy Name"));
  assert.ok(!options.includes("Old"));
  const rows = $$('[aria-labelledby="sites-title"] li');
  assert.equal(rows.length, 1);
  assert.ok(rows[0].textContent.includes("Example Site"));
  await fill('wa-select[name="manager"]', "id:pm9");
  assert.ok(
    $("admin-app").textContent.includes("No sites match these filters."),
  );
});

test("a Compliance manager is sent away from Supervisor-only pages", async () => {
  for (const path of [
    "/administrators",
    "/administrators/new",
    "/system-status",
    "/provider-managers",
    "/provider-managers/v1/m1",
  ]) {
    await mountAdmin(path, { role: "compliance-manager" });
    assert.equal(url(), "/sites", path);
    assert.ok(!missing("#directory-title"));
  }
});

test("a Compliance manager's profile loads at startup and gates creation", async () => {
  const { api } = await mountAdmin("/sites", { role: "compliance-manager" });
  assert.equal(api.calls("GET", /^profile$/).length, 1);
  for (const link of ["/sites/new", "/administrators", "/sites/import"])
    assert.ok(missing(`a[href="${link}"]`), link);
});

test("System links a Supervisor to admin pages and the account menu links to My profile", async () => {
  await mountAdmin("/sites");
  const menu = "#admin-settings-menu";
  for (const link of ["/administrators", "/sites/import", "/system-status"]) {
    assert.ok(!missing(`#admin-nav-system ~ a[href="${link}"]`), link);
    assert.ok(missing(`${menu} a[href="${link}"]`), link);
  }
  await click(`${menu} a[href="/profile"]`);
  assert.ok(!missing("#profile-title"));
});

test("the shell navigation opens each directory and keeps its active section on record pages", async () => {
  await mountAdmin("/sites");
  const nav = `nav[aria-label="${t("admin.modes.label")}"]`;
  for (const [path, key] of [
    ["managers", "admin.directory.managers"],
    ["providers", "admin.directory.providersPrograms"],
    ["provider-managers", "admin.providerManagers.title"],
    ["sites", "admin.directory.sites"],
  ]) {
    await click(`${nav} a[href="/${path}"]`);
    assert.equal(url(), `/${path}`);
    assert.equal($("#directory-title").textContent, t(key));
    assert.equal(
      $(`${nav} a[aria-current="page"]`).getAttribute("href"),
      `/${path}`,
    );
  }
  await routeTo("/sites/s1");
  assert.equal(
    $(`${nav} a[aria-current="page"]`).getAttribute("href"),
    "/sites",
  );
  await routeTo("/programs/p1");
  assert.equal(
    $(`${nav} a[aria-current="page"]`).getAttribute("href"),
    "/providers",
  );
});

test("a supervisor can open User management when the account profile is unavailable", async () => {
  const { api } = await mountAdmin("/sites", {
    setup: (api) => api.fail("GET", /^profile$/),
  });
  assert.equal(api.calls("GET", /^profile$/).length, 1);
  assert.equal(pageError(), "");
  await click('#admin-nav-links a[href="/administrators"]');
  assert.ok(!missing("#administrators-title"));
});

test("signing out clears the session and leaves through the logout page", async () => {
  const loads = stubPageLoads();
  await mountAdmin("/sites");
  window.sessionStorage.setItem("good-neighbor-admin-access-token", "stale");
  window.localStorage.setItem("good-neighbor-admin-session", "{}");
  await click("#clear-token");
  assert.equal(
    window.sessionStorage.getItem("good-neighbor-admin-access-token"),
    null,
  );
  assert.equal(
    window.localStorage.getItem("good-neighbor-admin-session"),
    null,
  );
  assert.equal(loads.assign.mock.calls.length, 1);
  assert.equal(loads.assign.mock.calls[0][0], `${window.location.origin}/`);
});

test("the local role switch reloads as the chosen role", async () => {
  const loads = stubPageLoads();
  await mountAdmin("/sites");
  await fill("#local-role-switch", "manager");
  assert.equal(loads.reload.mock.calls.length, 1);
  const stored = { ...window.sessionStorage };
  // The reload keeps session storage; mounting again stands in for it.
  const { api } = await mountAdmin("/sites", {
    setup: () => {
      for (const [key, value] of Object.entries(stored))
        window.sessionStorage.setItem(key, String(value));
    },
  });
  assert.equal($("#local-role-switch").value, "manager");
  assert.equal(
    api.calls("GET", /^session$/).at(-1).headers["x-debug-groups"],
    "compliance-manager",
  );
});

test("the local role switch asks first about unsaved 311 choices on the Sites list", async () => {
  const loads = stubPageLoads();
  await mountAdmin("/sites");
  // The Sites list keeps 311 choices in its own batch, not in a form marked dirty.
  await fill('[data-site-311="s1"]', false);
  await fill("#local-role-switch", "manager");
  assert.equal(loads.reload.mock.calls.length, 0);
  assert.equal($("#local-role-switch").value, "supervisor");
});

test("a shell redraw leaves the page and its typing in place", async () => {
  const { app } = await mountAdmin("/profile");
  const field = '#my-profile-form wa-input[name="firstName"]';
  await fill(field, "Typed");
  const typedInto = $(field);
  app.render();
  await settle();
  assert.ok($(field) === typedInto, "the page kept its field");
  assert.equal($(field).value, "Typed");
});

test("showing or clearing an error leaves the page and its typing in place", async () => {
  await mountAdmin("/profile");
  const field = '#my-profile-form wa-input[name="firstName"]';
  await fill(field, "Typed");
  const typedInto = $(field);
  const page = $("admin-users-page");
  page.reportError(appMessageError("Something went wrong here."));
  await settle();
  assert.equal(pageError(), "Something went wrong here.");
  page.reportError(new Error(""));
  await settle();
  assert.equal(pageError(), "");
  assert.ok($(field) === typedInto, "the page kept its field");
  assert.equal($(field).value, "Typed");
});

test("the local role switch keeps unsaved edits when the user cancels", async () => {
  const loads = stubPageLoads();
  await mountAdmin("/profile");
  await fill('#my-profile-form wa-input[name="firstName"]', "Changed");
  await fill("#local-role-switch", "manager");
  assert.equal(loads.reload.mock.calls.length, 0);
  assert.equal($("#local-role-switch").value, "supervisor");
  assert.equal(
    $('#my-profile-form wa-input[name="firstName"]').value,
    "Changed",
  );
});

for (const [path, pattern] of [
  ["/administrators", /^admin-users$/],
  ["/profile", /^profile$/],
  ["/administrators/new", /^oversight-options$/],
  ["/provider-managers", /^providers\/v1\/manager-memberships$/],
  ["/sites/import", /^site-imports$/],
  ["/sites/import?importId=i9", /^site-imports\/i9$/],
  ["/managers", /^people$/],
  ["/managers/new", /^people$/],
])
  test(`a read for ${path} abandoned by a newer navigation does not render`, async () => {
    const { api } = await mountAdmin("/sites");
    const held = hold(api, /** @type {RegExp} */ (pattern));
    // Counted first: /sites may already have made the same read.
    const before = api.calls("GET", /** @type {RegExp} */ (pattern)).length;
    await routeTo(/** @type {string} */ (path));
    assert.ok(
      api.calls("GET", /** @type {RegExp} */ (pattern)).length > before,
    );
    await routeTo("/sites/s2");
    held.release();
    await settle();
    assert.equal(url(), "/sites/s2");
    assert.equal(heading(), "Quiet Site");
    assert.equal(pageError(), "");
  });

test("a directory load still in flight is shared with the next route", async () => {
  /** @type {any} */
  let held;
  const { api } = await mountAdmin("/sites", {
    setup: (api) => (held = hold(api, /^programs$/)),
  });
  await routeTo("/providers");
  await routeTo("/managers");
  held.release();
  await settle();
  assert.equal(url(), "/managers");
  assert.ok(!missing("#managers-title"));
  assert.equal(api.calls("GET", /^programs$/).length, 1);
});

test("loading shows a status line while the route reads", async () => {
  const { api } = await mountAdmin("/sites");
  const held = hold(api, /^admin-users$/);
  await routeTo("/administrators");
  assert.equal(
    $("admin-app p[role='status']").textContent.trim(),
    t("admin.status.loading"),
  );
  held.release();
  await settle();
  assert.ok(!missing("#administrators-title"));
});

test("the navigation stays open and focused when a pending page appears", async () => {
  const { api } = await mountAdmin("/sites");
  const held = hold(api, /^admin-users$/);
  await routeTo("/administrators");
  const toggle = "#admin-nav-toggle";
  $(toggle).focus();
  await click(toggle);
  held.release();
  await settle();
  assert.ok(!missing("#administrators-title"));
  assert.equal($(toggle).getAttribute("aria-expanded"), "true");
  assert.equal(document.activeElement, $(toggle));
});

test("choosing System status again closes the navigation and focuses its toggle", async () => {
  await mountAdmin("/system-status", {
    setup: (api) => api.on("GET", /^system-status$/, { json: {} }),
  });
  const toggle = "#admin-nav-toggle";
  await click(toggle);
  assert.equal($(toggle).getAttribute("aria-expanded"), "true");
  const statusLink = $('#admin-nav-links a[href="/system-status"]');
  statusLink.focus();
  await click(statusLink);
  assert.equal($(toggle).getAttribute("aria-expanded"), "false");
  assert.equal(document.activeElement?.id, "admin-nav-toggle");
});

test("the Site list reloads a directory read that skipped Sites", async () => {
  /** @type {any} */
  let held;
  const { api } = await mountAdmin("/sites/new", {
    setup: (api) => (held = hold(api, /^programs$/)),
  });
  await routeTo("/sites");
  held.release();
  await settle();
  assert.ok(!missing('[aria-labelledby="sites-title"] a[href="/sites/s1"]'));
  assert.equal(api.calls("GET", /^providers\?directory=1$/).length, 1);
});

// <admin-app> with the Program page: the page answers for its own edits and
// reads, and the shell routes, shares the catalog and shows the error line.

test("leaving a Program with an unsaved name asks first, by link or Back", async () => {
  await mountAdmin("/programs/p1");
  await fill('#program-details-form wa-input[name="program-name"]', "Draft");
  await click("a[href='/sites/s1']");
  assert.equal($("#site-unsaved-dialog").open, true);
  assert.equal(url(), "/programs/p1");
  await click('#site-unsaved-dialog button[value="keep"]');
  await routeTo("/sites");
  assert.equal(url(), "/programs/p1");
  assert.equal($("#site-unsaved-dialog").open, true);
  await click('#site-unsaved-dialog button[value="discard"]');
  assert.equal(url(), "/sites");
});

test("keeping unsaved edits leaves the navigation open until a destination is accepted", async () => {
  await mountAdmin("/programs/p1");
  await fill('#program-details-form wa-input[name="program-name"]', "Draft");
  const toggle = "#admin-nav-toggle";
  const destination = '#admin-nav-links a[href="/sites"]';
  await click(toggle);
  await click(destination);
  await click('#site-unsaved-dialog button[value="keep"]');
  assert.equal(url(), "/programs/p1");
  assert.equal($(toggle).getAttribute("aria-expanded"), "true");
  await click(destination);
  await click('#site-unsaved-dialog button[value="discard"]');
  assert.equal(url(), "/sites");
  assert.equal($(toggle).getAttribute("aria-expanded"), "false");
});

test("opening a Program or the new Program form focuses its heading", async () => {
  await mountAdmin("/programs/p1");
  assert.ok(document.activeElement === $("admin-program-page h1"));
  await routeTo("/programs/new");
  assert.ok(document.activeElement === $("#new-program-title"));
});

test("a failed Program read shows in the error line", async () => {
  const { api } = await mountAdmin("/programs/p1");
  api.fail("GET", /^programs\/p2$/, 500, "program_read_failed");
  await routeTo("/programs/p2");
  assert.ok(missing("admin-program-page"));
  assert.equal(pageError(), t("admin.toast.requestFailed"));
});

test("a Program page's error after the user leaves it still shows in the error line", async () => {
  const held = gate();
  await mountAdmin("/programs/p1", {
    setup: (api) =>
      api.on("PATCH", /^programs\/p1\/users\/u1$/, () => {
        api.on("GET", /^programs\/p1$/, {
          delay: held.promise,
          status: 503,
          json: {
            error: "program_read_failed",
            message: "program_read_failed",
          },
        });
        return undefined;
      }),
  });
  await click("[data-edit-program-staff='u1']");
  await click("#edit-program-staff-u1 form button[type='submit']");
  await routeTo("/sites");
  held.release();
  await settle();
  assert.ok(!missing("#directory-title"));
  assert.equal(pageError(), t("admin.toast.requestFailed"));
});

test("a Program created on its page shows in directory search without a reload", async () => {
  const { api } = await mountAdmin("/sites");
  await routeTo("/programs/new?providerId=v1");
  await fill("#program-form wa-input[name='program-name']", "Harbor Outreach");
  await click("#program-form button[type='submit']");
  const programReads = api.calls("GET", /^programs$/).length;
  await routeTo("/sites?q=Harbor");
  assert.match($("#directory-results").textContent, /Harbor Outreach/);
  assert.equal(api.calls("GET", /^programs$/).length, programReads);
});

test("after the session ends, the next route change hides the new Program form", async () => {
  await mountAdmin("/programs/new");
  const config = /** @type {any} */ (window).GOOD_NEIGHBOR_ADMIN_CONFIG;
  const signedIn = config.localDebugAdmin;
  config.localDebugAdmin = false;
  try {
    await routeTo("/programs/new?providerId=v1");
    assert.ok(!missing("#sign-in"));
    assert.ok(missing("#program-form"));
  } finally {
    config.localDebugAdmin = signedIn;
  }
});

test("after the session ends, the next route change hides the Provider page", async () => {
  await mountAdmin("/providers/v1");
  assert.ok(!missing("#provider-details-form"));
  const config = /** @type {any} */ (window).GOOD_NEIGHBOR_ADMIN_CONFIG;
  const signedIn = config.localDebugAdmin;
  config.localDebugAdmin = false;
  try {
    await routeTo("/providers/v1?tab=managers");
    assert.ok(!missing("#sign-in"));
    assert.ok(missing("#provider-details-form"));
  } finally {
    config.localDebugAdmin = signedIn;
  }
});

test("Provider edits hidden by sign-in still warn before the tab closes and come back after", async () => {
  await mountAdmin("/providers/v1");
  const name = '#provider-details-form wa-input[name="provider-name"]';
  await fill(name, "Renamed Provider");
  const page = $("admin-provider-page");
  const config = /** @type {any} */ (window).GOOD_NEIGHBOR_ADMIN_CONFIG;
  const signedIn = config.localDebugAdmin;
  config.localDebugAdmin = false;
  try {
    // What a failed action does; <admin-app> redraws and, signed out, hides the page.
    page.reportError(appMessageError("Something failed"));
    await settle();
    assert.ok(missing(name));
    const unload = new window.Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    assert.equal(unload.defaultPrevented, true);
  } finally {
    config.localDebugAdmin = signedIn;
  }
  page.reportError(appMessageError("Something else"));
  await settle();
  assert.equal($(name).value, "Renamed Provider");
});
