import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { t } from "../helpers/i18n.js";
import { initialPolicyDocument } from "../../backend/src/analysis/guidance/policy-import.js";
import {
  validatePolicy,
  compilePolicy,
} from "../../backend/src/analysis/guidance/policy-document.js";
import { evaluateCondition } from "../../backend/src/analysis/guidance/evaluator.js";

/** @type {WeakMap<import('@playwright/test').Page,string[]>} */
const pageErrors = new WeakMap();
test.beforeEach(async ({ page }) => {
  pageErrors.set(page, []);
  page.on("pageerror", (error) => pageErrors.get(page)?.push(error.message));
});
test.afterEach(async ({ page }) => {
  expect(pageErrors.get(page)).toEqual([]);
});

/** @param {import('@playwright/test').Page} page @param {boolean} [supervisor] @param {boolean} [translationFixture] @param {boolean} [policyEnabled] @param {boolean} [publicationFixture] @param {boolean} [staleDraftFixture] */
async function setup(
  page,
  supervisor = true,
  translationFixture = false,
  policyEnabled = true,
  publicationFixture = false,
  staleDraftFixture = false,
) {
  let document = initialPolicyDocument(),
    revision = 0;
  const releaseId = "bf37625e-a5e0-45f3-a342-0bedc321f86a";
  const bundledVersion = document.baseVersion;
  let active = { revision: 0, releaseId: /** @type {string | null} */ (null) };
  if (staleDraftFixture) {
    active = { revision: 2, releaseId: null };
    document.baseVersion = `policy-${releaseId}`;
    document.categories[0].name = "Stale draft title";
    revision = 5;
  }
  if (translationFixture) {
    document.categories[0].name = "Example source for review";
    document.translations.es = {
      "category.litter.name": "Traducción revisada",
    };
  }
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
    const body = route.request().postDataJSON();
    let json = {};
    if (path.endsWith("/session"))
      json = {
        role: supervisor ? "compliance-supervisor" : "compliance-manager",
        capabilities: {
          ...(supervisor && policyEnabled ? { managePolicies: true } : {}),
          manageAdminUsers: supervisor,
          createEntities: supervisor,
        },
      };
    else if (path.endsWith("/policy/draft")) {
      if (route.request().method() === "PUT") {
        document = body.document;
        revision++;
      }
      json = {
        draft: { document, revision },
        activeVersion: active.releaseId
          ? `policy-${active.releaseId}`
          : bundledVersion,
        active,
        activationAvailable: publicationFixture,
      };
    } else if (path.endsWith("/policy/draft/reset")) {
      expect(body).toEqual({ revision, activeRevision: active.revision });
      document = initialPolicyDocument();
      json = { draft: { document, revision: ++revision } };
    } else if (path.endsWith("/policy/releases")) {
      json = {
        releases: publicationFixture
          ? [
              {
                releaseId,
                baseVersion: bundledVersion,
                status: active.releaseId
                  ? "active"
                  : active.revision
                    ? "published"
                    : "prepared",
                reason: "Synthetic release",
                createdAt: "2026-12-05T15:00:00Z",
              },
            ]
          : [],
      };
    } else if (
      path.endsWith("/policy/publish") ||
      path.endsWith("/policy/rollback")
    ) {
      expect(body.revision).toBe(active.revision);
      active = { revision: active.revision + 1, releaseId: body.releaseId };
      json = { active };
    } else if (path.endsWith("/policy/translations"))
      json = {
        suggestions: /** @type {string[]} */ (body.texts).map((source) =>
          source === "Example source for review"
            ? `Sample ${body.locale}`
            : null,
        ),
      };
    else if (path.endsWith("/policy/validate"))
      json = validatePolicy(body.document, { translations: body.translations });
    else if (path.endsWith("/policy/preview"))
      json = {
        result: evaluateCondition({
          condition: {
            category: body.scenario.category,
            severity: body.scenario.severity,
          },
          answers: body.scenario.answers,
          reportedAt: body.scenario.reportedAt,
          catalog: compilePolicy(body.document),
        }),
      };
    else if (path.endsWith("/providers")) json = { providers: [] };
    else if (path.endsWith("/sites")) json = { sites: [] };
    else if (path.endsWith("/programs")) json = { programs: [] };
    else if (path.endsWith("/program-managers")) json = { programManagers: [] };
    await route.fulfill({ json });
  });
  await page.goto("/policies");
}

test("category and rule tables lead to stacked saved edits", async ({
  page,
}) => {
  await setup(page);
  const systemNavigation = page.getByRole("group", {
    name: t("admin.nav.system"),
  });
  await expect(systemNavigation.locator('a[href="/policies"]')).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.locator("#policy-categories-table tbody tr")).toHaveCount(
    14,
  );
  await page.locator('[data-edit-category="litter"]').click();
  await expect(page.locator("#policy-categories-table")).toHaveCount(0);
  const name = page.locator('[data-path="categories/0/name"] input');
  await name.fill("Example category name");
  const saved = page.waitForRequest(
    (r) => r.url().endsWith("/policy/draft") && r.method() === "PUT",
  );
  await page.locator("#policy-save").click();
  expect((await saved).postDataJSON().document.categories[0].name).toBe(
    "Example category name",
  );
  await expect(page.locator("#policy-categories-table")).toContainText(
    "Example category name",
  );
  await page.locator('[data-category-rules="litter"]').click();
  await expect(page.locator("#policy-rules-table tbody tr")).toHaveCount(2);
  await page.locator('[data-edit-rule="LITTER-1"]').click();
  await expect(page.locator('[data-path="rules/0/label"]')).toBeVisible();
  await page.locator("#policy-cancel").click();
  await expect(page.locator("#policy-rules-table")).toBeVisible();
  await page.locator("#policy-preview").click();
  await expect(
    page.getByRole("heading", { name: t("admin.policy.result.outcome") }),
  ).toBeVisible();
  await page.locator("#policy-back").click();
  await page.locator("#policy-validate").click();
  await expect(
    page.getByRole("heading", { name: t("admin.policy.valid") }),
  ).toBeVisible();
  await expect(page.locator("#policy-release")).toBeDisabled();
});

test("Cancel and Back guard edits and restore shared question changes", async ({
  page,
}) => {
  await setup(page);
  await page.locator('[data-category-rules="bulky-items"]').click();
  await page.locator('[data-edit-rule="BULKY-1"]').click();
  const prompt = page.locator('[data-path$="/prompt"] textarea');
  const before = await prompt.inputValue();
  await prompt.fill("Synthetic changed question?");
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.locator("#policy-back").click();
  await expect(prompt).toHaveValue("Synthetic changed question?");
  page.once("dialog", (dialog) => dialog.accept());
  await page.locator("#policy-cancel").click();
  await expect(page.locator("#policy-rules-table")).toBeVisible();
  await page.locator('[data-edit-rule="BULKY-1"]').click();
  await expect(page.locator('[data-path$="/prompt"] textarea')).toHaveValue(
    before,
  );
});

test("new category and rule cancellation leaves no phantom records", async ({
  page,
}) => {
  await setup(page);
  await page.locator("#policy-add-category").click();
  page.once("dialog", (dialog) => dialog.accept());
  await page.locator("#policy-cancel").click();
  await expect(page.locator("#policy-categories-table tbody tr")).toHaveCount(
    14,
  );
  await page.locator('[data-category-rules="litter"]').click();
  await page.locator("#policy-add-rule").click();
  await page.locator("#policy-add-question").click();
  page.once("dialog", (dialog) => dialog.accept());
  await page.locator("#policy-cancel").click();
  await expect(page.locator("#policy-rules-table tbody tr")).toHaveCount(2);
});

test("failed save retains the edit and does not return to the table", async ({
  page,
}) => {
  await setup(page);
  await page.route("**/admin/v1/policy/draft", (route) =>
    route.request().method() === "PUT"
      ? route.fulfill({
          status: 409,
          json: { error: "policy_revision_conflict" },
        })
      : route.fallback(),
  );
  await page.locator('[data-edit-category="litter"]').click();
  await page
    .locator('[data-path="categories/0/name"] input')
    .fill("Example unsaved name");
  await page.locator("#policy-save").click();
  await expect(page.getByRole("alert")).toContainText(
    t("admin.policy.conflict"),
  );
  await expect(
    page.locator('[data-path="categories/0/name"] input'),
  ).toHaveValue("Example unsaved name");
  await expect(page.locator("#policy-categories-table")).toHaveCount(0);
});

test("a supervisor cannot open or discover the editor while disabled", async ({
  page,
}) => {
  /** @type {string[]} */
  const policyRequests = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/admin/v1/policy/")) policyRequests.push(path);
  });
  await setup(page, true, false, false);
  await expect(page).toHaveURL(/\/sites$/);
  await expect(page.locator('a[href="/policies"]')).toHaveCount(0);
  await expect(page.locator("policy-editor")).toHaveCount(0);
  expect(policyRequests).toEqual([]);
});

test("manager cannot open the editor", async ({ page }) => {
  await setup(page, false);
  await expect(page).toHaveURL(/\/sites/);
  await expect(page.locator("policy-editor")).toHaveCount(0);
});

test("every field has keyboard-operable plain-language help and accessible forms", async ({
  page,
}) => {
  await setup(page);
  await page.locator('[data-edit-category="litter"]').click();
  const field = page
    .locator(".policy-field")
    .filter({ has: page.locator('[data-path="categories/0/definition"]') });
  const help = field.locator("button[data-help]");
  await help.focus();
  await page.keyboard.press("Enter");
  await expect(help).toHaveAttribute("aria-expanded", "true");
  await expect(field.locator(".policy-field-description")).toBeVisible();
  await expect(field.locator(".policy-field-description")).toHaveText(
    t("admin.policy.help.definition"),
  );
  await page.keyboard.press("Enter");
  await expect(field.locator(".policy-field-description")).toBeHidden();
  await help.click();
  const categoryResults = await new AxeBuilder({ page })
    .include("policy-editor")
    .analyze();
  expect(
    categoryResults.violations.filter(
      (v) => v.impact === "serious" || v.impact === "critical",
    ),
  ).toEqual([]);
  await page.locator("#policy-cancel").click();
  await page.locator('[data-category-rules="litter"]').click();
  await page.locator('[data-edit-rule="LITTER-1"]').click();
  await expect(page.locator(".policy-field")).toHaveCount(
    await page
      .locator(
        "policy-editor wa-input,policy-editor wa-select,policy-editor wa-textarea,policy-editor wa-checkbox",
      )
      .count(),
  );
  const ruleResults = await new AxeBuilder({ page })
    .include("policy-editor")
    .analyze();
  expect(
    ruleResults.violations.filter(
      (v) => v.impact === "serious" || v.impact === "critical",
    ),
  ).toEqual([]);
  await page.screenshot({ path: "/tmp/gnp-policy-stacked-rule.png" });
});

test("new records save to their tables and browser Back protects an in-progress edit", async ({
  page,
}) => {
  await setup(page);
  await page.locator("#policy-add-category").click();
  await page
    .locator('[data-path$="/name"] input')
    .fill("Synthetic new category");
  await page.locator("#policy-save").click();
  const row = page
    .locator("#policy-categories-table tr")
    .filter({ hasText: "Synthetic new category" });
  await expect(row).toBeVisible();
  await row.locator("[data-category-rules]").click();
  await page.locator("#policy-add-rule").click();
  await page
    .locator('[data-path$="/label"] textarea')
    .fill("Synthetic new instruction");
  await page.locator("#policy-save").click();
  await expect(page.locator("#policy-rules-table")).toContainText(
    "Synthetic new instruction",
  );
  await page.locator("#policy-back").click();
  await page.evaluate(() =>
    window.history.pushState({}, "", "/policies?testBack=1"),
  );
  await row.locator("[data-edit-category]").click();
  await page
    .locator('[data-path$="/name"] input')
    .fill("Synthetic unsaved edit");
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.evaluate(() => window.history.back());
  await expect(page.locator('[data-path$="/name"] input')).toHaveValue(
    "Synthetic unsaved edit",
  );
});

test("saving automatically generates missing translations for review", async ({
  page,
}) => {
  await setup(page, true, true);
  const categoryId = initialPolicyDocument().categories[1].id;
  await page.locator(`[data-edit-category="${categoryId}"]`).click();
  await page.getByText(t("admin.policy.translations"), { exact: true }).click();
  const knownCategory = page.locator(
    `[data-translation="category.${categoryId}.name"][data-locale="es"] textarea`,
  );
  await expect(knownCategory).not.toHaveValue("");
  await page.locator("#policy-cancel").click();

  // The save persists existing values and starts suggestion generation afterward.
  const save = () =>
    page.waitForRequest(
      (r) => r.url().endsWith("/policy/draft") && r.method() === "PUT",
    );
  let saved = save();
  await page.locator("#policy-save").click();
  let translations = (await saved).postDataJSON().document.translations;
  expect(translations.es["category.litter.name"]).toBe("Traducción revisada");
  expect(translations.fil["category.litter.name"]).toBeUndefined();
  await expect(page.locator("[data-suggestion]")).toHaveCount(3);
  await expect(page.locator("#policy-release")).toBeDisabled();

  await page.locator('[data-edit-category="litter"]').click();
  await page.getByText(t("admin.policy.translations"), { exact: true }).click();
  await expect(page.locator("#policy-inline-suggestions li")).toHaveCount(3);
  await expect(page.locator("#policy-inline-suggestions")).toContainText(
    "Sample fil",
  );
  await page.locator("#policy-review-suggestions").click();
  await expect(page.locator("#policy-review-title")).toBeFocused();

  await page
    .locator('[data-suggestion="0"] textarea')
    .fill("Reviewed Filipino example");
  await page.locator('[data-suggestion="1"] textarea').fill("");
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.locator("#policy-reload").click();
  await expect(page.locator('[data-suggestion="0"] textarea')).toHaveValue(
    "Reviewed Filipino example",
  );
  await page.locator("#policy-accept-suggestions").click();
  await expect(page.locator("[data-suggestion]")).toHaveCount(0);
  saved = save();
  await page.locator("#policy-save").click();
  translations = (await saved).postDataJSON().document.translations;
  expect(translations.es["category.litter.name"]).toBe("Traducción revisada");
  expect(translations.fil["category.litter.name"]).toBe(
    "Reviewed Filipino example",
  );
  expect(translations.vi["category.litter.name"]).toBeUndefined();
  expect(translations["zh-Hant"]["category.litter.name"]).toBe(
    "Sample zh-Hant",
  );
  await expect(page.locator("#policy-save-state")).toHaveText(
    t("admin.policy.savedState"),
  );
  await expect(page.locator("[data-suggestion]")).toHaveCount(0);
  await expect(page.locator("#policy-fill-translations")).toBeEnabled();
  await page.locator("#policy-fill-translations").click();
  await expect(page.locator("[data-suggestion]")).toHaveCount(1);
  await expect(page.locator('[data-suggestion="0"] textarea')).toHaveValue(
    "Sample vi",
  );
});

test("changing the agency preset clears translations for the old agency", async ({
  page,
}) => {
  await setup(page);
  const document = initialPolicyDocument();
  const rule = document.rules.find((r) => r.id === "LITTER-1");
  const replacement = document.rules.find((r) => r.agency !== rule?.agency);
  expect(rule).toBeDefined();
  expect(replacement).toBeDefined();

  await page.locator('[data-category-rules="litter"]').click();
  await page.locator('[data-edit-rule="LITTER-1"]').click();
  await page.getByText(t("admin.policy.translations"), { exact: true }).click();
  await page
    .locator(
      '[data-translation="rule.LITTER-1.agency"][data-locale="es"] textarea',
    )
    .fill("Synthetic reviewed translation for the old agency");
  const preset = page.locator("#policy-agency-preset");
  const replacementLabel = [replacement?.agency, replacement?.phone]
    .filter(Boolean)
    .join(" ");
  await preset.getByRole("combobox").click();
  await page
    .getByRole("option", { name: replacementLabel, exact: true })
    .click();

  const saved = page.waitForRequest(
    (r) => r.url().endsWith("/policy/draft") && r.method() === "PUT",
  );
  await page.locator("#policy-save").click();
  const { document: edited } =
    /** @type {{document: ReturnType<typeof initialPolicyDocument>}} */ (
      (await saved).postDataJSON()
    );
  expect(edited.rules.find((r) => r.id === "LITTER-1")?.agency).toBe(
    replacement?.agency,
  );
  expect(edited.translations.es["rule.LITTER-1.agency"]).not.toBe(
    "Synthetic reviewed translation for the old agency",
  );
});

test("release history loads older pages without replacing the newest releases", async ({
  page,
}) => {
  await setup(page);
  const newer = {
    releaseId: "00000000-0000-4000-8000-000000000001",
    createdAt: "2026-12-01T15:00:00Z",
    reason: "Synthetic newer release",
  };
  const older = {
    releaseId: "00000000-0000-4000-8000-000000000000",
    createdAt: "2026-11-01T15:00:00Z",
    reason: "Synthetic older release",
  };
  await page.route("**/admin/v1/policy/releases**", (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    return route.fulfill({
      json:
        cursor === newer.releaseId
          ? { releases: [older], nextCursor: null }
          : { releases: [newer], nextCursor: newer.releaseId },
    });
  });
  await page.reload();
  const entries = page.locator("#policy-release-history li");
  await expect(entries).toHaveCount(1);
  await page.locator("#policy-load-older-releases").click();
  await expect(entries).toHaveCount(2);
  await expect(entries.first()).toContainText(newer.reason);
  await expect(entries.last()).toContainText(older.reason);
  await expect(entries.last().locator("[data-download]")).toBeFocused();
  await expect(page.locator("#policy-load-older-releases")).toHaveCount(0);
});

test("keyboard publication and rollback update release history", async ({
  page,
}) => {
  await setup(page, true, false, true, true);
  page.on("dialog", (dialog) => dialog.accept());
  const publish = page.locator('[data-activation="publish"]');
  await publish.focus();
  await expect(publish).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#policy-release-history")).toContainText(
    t("admin.policy.activeStatus"),
  );
  const rollback = page.locator(
    '[data-activation="rollback"][data-release=""]',
  );
  await rollback.focus();
  await expect(rollback).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#policy-release-history")).toContainText(
    t("admin.policy.publishedStatus"),
  );
  await expect(page.locator("#policy-view-title")).toBeFocused();
  const accessibility = await new AxeBuilder({ page })
    .include("policy-editor")
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(accessibility.violations).toEqual([]);
});

test("resets a stale shared draft after confirmation", async ({ page }) => {
  await setup(page, true, false, true, true, true);
  const reset = page.locator("#policy-reset-draft");
  await expect(reset).toBeVisible();
  await expect(page.locator("#policy-categories-table")).toContainText(
    "Stale draft title",
  );
  page.once("dialog", (dialog) => dialog.dismiss());
  await reset.click();
  await expect(page.locator("#policy-categories-table")).toContainText(
    "Stale draft title",
  );
  page.once("dialog", (dialog) => dialog.accept());
  await reset.click();
  await expect(reset).toHaveCount(0);
  await expect(page.locator("#policy-categories-table")).not.toContainText(
    "Stale draft title",
  );
});
