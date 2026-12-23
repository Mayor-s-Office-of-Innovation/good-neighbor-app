import { test, expect } from "@playwright/test";

/** @param {import("@playwright/test").Page} page */
async function openStoragePage(page) {
  await page.route("**/binding-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Binding storage test</title>",
    }),
  );
  await page.goto("/binding-test");
}

test("a discovery write queued behind sign-out cannot recreate saved sites", async ({
  page,
}) => {
  await openStoragePage(page);
  const result = await page.evaluate(async () => {
    const url = "/src/db.js";
    const db = await import(url);
    const expectedSession = await db.setSite("Synthetic active site", {
      siteId: "active",
      deviceId: "device",
      physicalDeviceId: "physical",
      token: "synthetic-access",
      refreshToken: "synthetic-refresh",
    });
    // Discovery has read/validated the old session. Sign-out queues its clear
    // transaction before discovery opens the write transaction.
    const clearing = db.clearSiteSession();
    const saving = db.saveDiscoveredBindings(
      [
        {
          siteId: "second",
          siteName: "Synthetic second site",
          bindingId: "second-binding",
        },
      ],
      "physical",
      { expectedSession },
    );
    await clearing;
    return {
      saved: await saving,
      current: await db.getSite(),
      sites: await db.listBoundSites(),
    };
  });
  expect(result.saved).toBe(false);
  expect(result.current).toBeUndefined();
  expect(result.sites).toEqual([]);
});

for (const replacement of ["other-site", "same-site-new-session"]) {
  test(`discovery rejects a queued ${replacement} replacement`, async ({
    page,
  }) => {
    await openStoragePage(page);
    const result = await page.evaluate(async (replacement) => {
      const url = "/src/db.js";
      const db = await import(url);
      const meta = {
        siteId: "active",
        deviceId: "device",
        physicalDeviceId: "physical",
      };
      const expectedSession = await db.setSite("Synthetic active site", meta);
      const replacing = db.setSite("Synthetic replacement", {
        ...meta,
        ...(replacement === "other-site"
          ? { siteId: "other", deviceId: "other-device" }
          : {}),
      });
      const saving = db.saveDiscoveredBindings(
        [
          {
            siteId: "late",
            siteName: "Synthetic stale result",
            bindingId: "late-binding",
          },
        ],
        "physical",
        { expectedSession },
      );
      await replacing;
      return { saved: await saving, sites: await db.listBoundSites() };
    }, replacement);
    expect(result.saved).toBe(false);
    expect(
      result.sites.some(
        (/** @type {{siteId: string}} */ site) => site.siteId === "late",
      ),
    ).toBe(false);
  });
}

for (const bindings of [
  [],
  [
    {
      siteId: "live",
      siteName: "Synthetic live site",
      bindingId: "live-binding",
    },
  ],
]) {
  test(`complete discovery removes revoked and expired siblings (${bindings.length} live siblings)`, async ({
    page,
  }) => {
    await openStoragePage(page);
    const result = await page.evaluate(async (bindings) => {
      const url = "/src/db.js";
      const db = await import(url);
      const expectedSession = await db.setSite("Synthetic active site", {
        siteId: "active",
        deviceId: "device",
        physicalDeviceId: "physical",
        token: "synthetic-access",
        refreshToken: "synthetic-refresh",
      });
      await db.saveDiscoveredBindings(
        [
          {
            siteId: "revoked",
            siteName: "Synthetic revoked site",
            bindingId: "revoked-binding",
          },
          {
            siteId: "expired",
            siteName: "Synthetic expired site",
            bindingId: "expired-binding",
          },
        ],
        "physical",
      );
      await db.saveDiscoveredBindings(
        [
          {
            siteId: "unrelated",
            siteName: "Synthetic separate device",
            bindingId: "unrelated-binding",
          },
        ],
        "other-physical",
      );
      const saved = await db.saveDiscoveredBindings(bindings, "physical", {
        expectedSession,
      });
      return {
        saved,
        current: await db.getSite(),
        sites: await db.listBoundSites(),
      };
    }, bindings);
    expect(result.saved).toBe(true);
    expect(
      result.sites
        .map((/** @type {{siteId: string}} */ site) => site.siteId)
        .sort(),
    ).toEqual(
      ["active", "unrelated", ...bindings.map((site) => site.siteId)].sort(),
    );
    expect(result.current.token).toBe("synthetic-access");
    expect(result.current.refreshToken).toBe("synthetic-refresh");
  });
}

test("manager access wins in either discovery order and a later downgrade clears old credentials", async ({
  page,
}) => {
  await openStoragePage(page);
  const result = await page.evaluate(async () => {
    const url = "/src/db.js";
    const db = await import(url);
    const general = {
      siteId: "overlap",
      siteName: "Shared site",
      bindingId: "staff",
      accessLevel: "general",
    };
    const manager = {
      ...general,
      bindingId: "provider",
      accessLevel: "manager",
    };
    await db.setSite("Shared site", {
      siteId: "overlap",
      physicalDeviceId: "phone",
      deviceId: "provider",
      bindingId: "provider",
      token: "synthetic-token",
      refreshToken: "synthetic-refresh",
    });
    const expectedSession = await db.setSite("Current", {
      siteId: "current",
      physicalDeviceId: "phone",
      deviceId: "current",
    });
    const results = [];
    for (const bindings of [
      [manager, general],
      [general, manager],
      [general],
    ]) {
      await db.saveDiscoveredBindings(bindings, "phone", { expectedSession });
      results.push(
        (await db.listBoundSites()).find(
          (/** @type {{siteId:string}} */ s) => s.siteId === "overlap",
        ),
      );
    }
    return results;
  });
  for (const row of result.slice(0, 2))
    expect(row).toMatchObject({
      bindingId: "provider",
      accessLevel: "manager",
    });
  expect(result[2]).toMatchObject({
    bindingId: "staff",
    accessLevel: "general",
  });
  expect(result[2].token).toBeUndefined();
  expect(result[2].refreshToken).toBeUndefined();
});

test("leaving a general session preserves a discovered manager choice on that site", async ({
  page,
}) => {
  await openStoragePage(page);
  const result = await page.evaluate(async () => {
    const url = "/src/db.js";
    const db = await import(url);
    const expectedSession = await db.setSite("Shared", {
      siteId: "shared",
      physicalDeviceId: "phone",
      bindingId: "staff",
      deviceId: "staff",
      accessLevel: "general",
      refreshToken: "synthetic-refresh",
    });
    const shared = { siteId: "shared", siteName: "Shared" };
    await db.saveDiscoveredBindings(
      [
        { ...shared, bindingId: "provider", accessLevel: "manager" },
        { ...shared, bindingId: "staff", accessLevel: "general" },
      ],
      "phone",
      { expectedSession },
    );
    await db.prepareRefreshAttempt("shared", "synthetic-refresh");
    const active = await db.getSite();
    await db.setSite("Next", {
      siteId: "next",
      physicalDeviceId: "phone",
      deviceId: "next",
    });
    const saved = (await db.listBoundSites()).find(
      (/** @type {{siteId:string}} */ s) => s.siteId === "shared",
    );
    return { active, saved };
  });
  expect(result.active.accessLevel).toBe("general");
  expect(result.saved).toMatchObject({
    bindingId: "provider",
    accessLevel: "manager",
  });
  expect(result.saved.refreshToken).toBeUndefined();
});
