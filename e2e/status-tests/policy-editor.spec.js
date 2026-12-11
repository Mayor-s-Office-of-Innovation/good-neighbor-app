/* global structuredClone */
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { t } from "../helpers/i18n.js";
import { initialPolicyDocument } from "../../backend/src/analysis/guidance/policy-import.js";
import {
  validatePolicy,
  compilePolicy,
  policyTexts,
} from "../../backend/src/analysis/guidance/policy-document.js";
import { diffCatalogs } from "../../backend/src/analysis/guidance/rulebase-diff.js";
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

/** @param {import('@playwright/test').Page} page @param {boolean} [supervisor] @param {boolean} [translationFixture] @param {boolean} [policyEnabled] @param {boolean} [publicationFixture] @param {boolean} [staleDraftFixture] @param {boolean} [stayLive] */
async function setup(
  page,
  supervisor = true,
  translationFixture = false,
  policyEnabled = true,
  publicationFixture = false,
  staleDraftFixture = false,
  stayLive = false,
) {
  let document = initialPolicyDocument(),
    revision = 0;
  const releaseId = "bf37625e-a5e0-45f3-a342-0bedc321f86a";
  const bundledVersion = document.baseVersion;
  const bundled = structuredClone(document);
  let live = structuredClone(bundled);
  let reviewedRevision = 0;
  let validatedRevision = 0;
  /** @type {ReturnType<typeof initialPolicyDocument> | undefined} */
  let publishedDocument;
  let hasPublished = false;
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
    const rule = document.rules.find((item) => item.categoryId === "litter");
    if (!rule) throw new Error("Missing synthetic fixture rule");
    rule.guidance = "Updated action guidance for review";
    for (const locale of ["es", "fil", "vi", "zh-Hant"])
      (document.translations[locale] ??= {})[`rule.${rule.id}.guidance`] =
        `Reviewed action ${locale}`;
    document.translations.es[`rule.${rule.id}.label`] =
      "Updated Spanish instruction";
  }
  if (publicationFixture && !staleDraftFixture) {
    live.translations = Object.fromEntries(
      ["es", "fil", "vi", "zh-Hant"].map((locale) => [
        locale,
        policyTexts(live),
      ]),
    );
    document = structuredClone(live);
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
    else if (
      path.endsWith("/policy/draft") &&
      route.request().method() === "DELETE"
    ) {
      expect(body.revision).toBe(revision);
      revision = 0;
      document = structuredClone(live);
      reviewedRevision = validatedRevision = 0;
      json = { deleted: true };
    } else if (path.endsWith("/policy/draft")) {
      if (route.request().method() === "PUT") {
        expect(body.revision).toBe(revision);
        const next = structuredClone(
          /** @type {ReturnType<typeof initialPolicyDocument>} */ (
            body.document
          ),
        );
        for (const category of next.categories) {
          const previous = document.categories.find(
            (item) => item.id === category.id,
          );
          if (
            previous?.name.trim() &&
            previous.name !== category.name &&
            !category.aliases.includes(previous.name)
          )
            category.aliases.push(previous.name);
        }
        document = next;
        revision++;
      }
      json = {
        draft: {
          document,
          revision,
          reviewedRevision,
          validatedRevision,
          updatedBy: "fixture-admin",
        },
        live: { document: live, versionNumber: active.releaseId ? 12 : 11 },
        draftVersionNumber: active.releaseId ? 13 : 12,
        draftDiffersFromLive:
          revision > 0 && JSON.stringify(live) !== JSON.stringify(document),
        activeVersion: active.releaseId
          ? `policy-${active.releaseId}`
          : bundledVersion,
        active,
        activationAvailable: publicationFixture,
      };
    } else if (path.endsWith("/policy/draft/start")) {
      if (!revision) revision = 1;
      json = { draft: { document, revision } };
    } else if (path.endsWith("/policy/draft/review-translations")) {
      expect(body.revision).toBe(revision);
      reviewedRevision = revision;
      json = { reviewedRevision };
    } else if (path.endsWith("/policy/draft/reset")) {
      expect(body).toEqual({ revision, activeRevision: active.revision });
      document = structuredClone(live);
      json = { draft: { document, revision: ++revision } };
    } else if (
      path.endsWith("/policy/releases") &&
      route.request().method() === "POST"
    ) {
      expect(body.revision).toBe(validatedRevision);
      json = { release: { releaseId }, revision };
    } else if (path.includes("/policy/releases/")) {
      const isBundled = path.endsWith("/bundled");
      json = {
        package: {
          document: isBundled ? bundled : publishedDocument,
          versionNumber: isBundled ? 11 : 12,
        },
      };
    } else if (path.endsWith("/policy/releases")) {
      json = {
        releases: hasPublished
          ? [
              {
                releaseId,
                versionNumber: 12,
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
      if (body.releaseId) {
        hasPublished = true;
        live = {
          ...(publishedDocument ?? document),
          baseVersion: `policy-${releaseId}`,
        };
        publishedDocument = structuredClone(live);
      } else live = structuredClone(bundled);
      document = structuredClone(live);
      revision++;

      json = { active };
    } else if (path.endsWith("/policy/translations"))
      json = {
        suggestions: /** @type {string[]} */ (body.texts).map((source) =>
          source === "Example source for review"
            ? `Sample ${body.locale}`
            : null,
        ),
      };
    else if (path.endsWith("/policy/validate")) {
      if (body.revision !== undefined) {
        expect(body.revision).toBe(reviewedRevision);
        validatedRevision = body.revision;
        json = { ...validatePolicy(document), validatedRevision };
      } else {
        const proposed =
          /** @type {ReturnType<typeof initialPolicyDocument>} */ (
            body.document
          );
        json = {
          ...validatePolicy(proposed, { translations: body.translations }),
          diff: diffCatalogs(compilePolicy(live), compilePolicy(proposed)),
          categoryChanges: proposed.categories.flatMap((category) => {
            const before = live.categories.find(
              (item) => item.id === category.id,
            );
            return before?.definition === category.definition
              ? []
              : [
                  {
                    category: category.name,
                    field: "definition",
                    before: before?.definition,
                    after: category.definition,
                  },
                ];
          }),
        };
      }
    } else if (path.endsWith("/policy/preview"))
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
  if (supervisor && policyEnabled && !stayLive) {
    await page.locator('[data-policy-view="draft"]').click();
    if (!revision) await page.locator("#policy-start-draft").click();
  }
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
  await page.locator("#policy-done").click();
  expect((await saved).postDataJSON().document.categories[0].name).toBe(
    "Example category name",
  );
  await expect(page.locator("#policy-categories-table")).toContainText(
    "Example category name",
  );
  await page.locator('[data-category-rules="litter"]').click();
  await expect(page.locator("#policy-rules-table tbody tr")).toHaveCount(2);
  const breadcrumb = page.locator("#policy-progress + .policy-breadcrumb");
  await expect(breadcrumb.locator("#policy-back")).toHaveText(
    t("admin.policy.title"),
  );
  await expect(breadcrumb.locator('[aria-current="page"]')).toHaveText(
    "Example category name",
  );
  const summaries = page.locator(".policy-rule-summary li");
  await expect(summaries).toHaveCount(2);
  await expect(summaries.first()).toContainText(
    t("admin.policy.ruleSummary.range", {
      category: "Example category name",
      min: 1,
      max: 2,
      instruction: "Clean up the litter.",
      instructionEnd: "",
      answerCondition: "",
      action: t("admin.policy.action.site").toLowerCase(),
    }),
  );
  await expect(summaries.first()).toContainText(
    t("admin.policy.ruleSummary.resolved"),
  );
  await expect(summaries.last()).toContainText(
    t("admin.policy.ruleSummary.inProgress"),
  );

  await page.locator('[data-edit-rule="LITTER-1"]').click();
  await expect(page.locator('[data-path="rules/0/label"]')).toBeVisible();
  await page.locator("#policy-cancel").click();
  await expect(page.locator("#policy-rules-table")).toBeVisible();
  const observation = page.locator('wa-input[type="datetime-local"] input');
  await observation.fill("");
  await expect(page.locator("#policy-preview")).toBeDisabled();
  const selectedTime = "2026-07-08T09:30";
  await observation.fill(selectedTime);
  const preview = page.waitForRequest((request) =>
    request.url().endsWith("/policy/preview"),
  );
  await page.locator("#policy-preview").click();
  expect((await preview).postDataJSON().scenario.reportedAt).toBe(
    await page.evaluate((value) => new Date(value).toISOString(), selectedTime),
  );
  await expect(
    page.getByRole("heading", { name: t("admin.policy.result.outcome") }),
  ).toBeVisible();
  await breadcrumb.locator("#policy-back").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-policy-stage="validate"]')).toBeDisabled();
  await expect(page.locator('[data-policy-stage="publish"]')).toBeDisabled();
});

test("Cancel and Back guard edits and restore shared question changes", async ({
  page,
}) => {
  await setup(page);
  await page.locator('[data-category-rules="bulky-items"]').click();
  const summaries = page.locator(".policy-rule-summary li > p:first-child");
  await expect(summaries.first()).toHaveText(
    t("admin.policy.ruleSummary.range", {
      category: "Bulky items",
      min: 1,
      max: 5,
      instruction: "Call Recology for pickup.",
      instructionEnd: "",
      answerCondition: t("admin.policy.ruleSummary.answer", {
        answer: t("common.yes"),
        question: "Are these items from your site?",
      }),
      action: t("admin.policy.action.phone").toLowerCase(),
    }),
  );
  await expect(summaries.last()).toContainText(
    t("admin.policy.ruleSummary.answer", {
      answer: t("common.no"),
      question: "Are these items from your site?",
    }),
  );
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
  await page.locator("#policy-done").click();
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
  await page.locator("#policy-done").click();
  const row = page
    .locator("#policy-categories-table tr")
    .filter({ hasText: "Synthetic new category" });
  await expect(row).toBeVisible();
  await row.locator("[data-category-rules]").click();
  await page.locator("#policy-add-rule").click();
  await page
    .locator('[data-path$="/label"] textarea')
    .fill("Synthetic new instruction");
  await page.locator("#policy-done").click();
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

test("draft rules show conflicts while editing and in the table", async ({
  page,
}) => {
  await setup(page);
  await page.locator('[data-category-rules="bulky-items"]').click();
  await expect(page.locator("[data-conflicting-rule]")).toHaveCount(0);
  await page.locator("#policy-back").click();
  await page.locator('[data-category-rules="litter"]').click();
  await page.locator("#policy-add-rule").click();
  await page
    .locator('[data-path$="/label"] textarea')
    .fill("Ask the City to clean the street.");
  const conflicts = page.locator("#policy-rule-conflicts");
  /** @param {number} number */
  const ruleNumber = (number) => t("admin.policy.ruleNumberLabel", { number });
  await expect(conflicts).toContainText(ruleNumber(1));
  await expect(conflicts).toContainText(ruleNumber(2));
  await page.locator('[data-path$="/severityMin"] input').fill("5");
  await expect(conflicts).not.toContainText(ruleNumber(1));
  await expect(conflicts).toContainText(ruleNumber(2));
  await page.locator("#policy-done").click();
  await expect(
    page.locator("#policy-rules-table [data-rule-number]"),
  ).toHaveText(["1", "2", "3"]);
  await expect(page.locator("[data-conflicting-rule]")).toHaveCount(2);
  await expect(page.locator('[data-conflicting-rule="LITTER-2"]')).toHaveText(
    t("admin.policy.ruleConflictsWith", { rules: ruleNumber(3) }),
  );
});

test("copied live translations do not unlock the translation stage", async ({
  page,
}) => {
  await setup(page, true, false, true, false, false, true);
  await page.route("**/admin/v1/policy/draft", async (route) => {
    const live = initialPolicyDocument();
    const document = structuredClone(live);
    document.translations.es = { "category.litter.name": "Basura" };
    await route.fulfill({
      json: {
        draft: { revision: 2, document },
        live: { document: live, versionNumber: 11 },
        draftVersionNumber: 12,
        draftDiffersFromLive: true,
        activeVersion: live.baseVersion,
        active: { revision: 0, releaseId: null },
      },
    });
  });
  await page.locator('[data-policy-view="draft"]').click();
  const translations = page.locator('[data-policy-stage="translations"]');
  await expect(translations).toBeDisabled();
  await page.locator('[data-edit-category="litter"]').click();
  await page
    .locator('[data-path="categories/0/definition"] textarea')
    .fill("Synthetic changed definition");
  await expect(translations).toBeEnabled();
});

test("translations opens the map and lets supervisors review suggestions", async ({
  page,
}) => {
  await setup(page, true, true);
  /** @type {string[]} */
  const requestedSources = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/policy/translations"))
      requestedSources.push(...request.postDataJSON().texts);
  });
  await expect(page.locator("#policy-translations-map")).toHaveCount(0);
  await page.locator('[data-policy-stage="translations"]').click();
  await expect(page.locator("#policy-categories-table")).toHaveCount(0);
  const map = page.locator("#policy-translations-map");
  await expect(map).toBeVisible();
  await expect(map.locator("h3")).toHaveCount(1);
  await expect(map.locator("h3")).toContainText("Example source for review");
  const litterRule = initialPolicyDocument().rules.find(
    (rule) => rule.categoryId === "litter",
  );
  await expect(map.locator("h4")).toContainText(litterRule?.label ?? "");
  await expect(map.locator("tbody textarea")).toHaveCount(9);
  await expect(
    map.locator(`[data-translation="rule.${litterRule?.id}.label"]`),
  ).toHaveCount(1);
  expect(requestedSources).toEqual(Array(3).fill("Example source for review"));
  await expect(
    map.getByText("Updated action guidance for review"),
  ).toBeVisible();
  await expect(map.getByText("Bulky items", { exact: true })).toHaveCount(0);
  await expect(page.locator("textarea[data-suggestion]")).toHaveCount(3);
  await expect(
    page.locator('[data-translation="category.litter.name"][data-locale="es"]'),
  ).toHaveValue("Traducción revisada");
  const first = page.locator("textarea[data-suggestion]").first();
  await first.fill("Reviewed Filipino example");
  await page.locator("#policy-reload").click();
  const dialog = page.getByRole("dialog", { name: t("admin.policy.reload") });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: t("admin.policy.cancel") }).click();
  await expect(first).toHaveValue("Reviewed Filipino example");

  const saved = page.waitForRequest(
    (r) =>
      r.url().endsWith("/policy/draft") &&
      r.method() === "PUT" &&
      r.postDataJSON().document.translations.fil?.["category.litter.name"] ===
        "Reviewed Filipino example",
  );
  await page.locator("#policy-review-complete").click();
  const translations = (await saved).postDataJSON().document.translations;
  expect(translations.es["category.litter.name"]).toBe("Traducción revisada");
  expect(translations.vi["category.litter.name"]).toBe("Sample vi");
  expect(translations["zh-Hant"]["category.litter.name"]).toBe(
    "Sample zh-Hant",
  );
  for (const [field, source] of Object.entries(
    policyTexts(initialPolicyDocument()),
  )) {
    if (!source.trim()) continue;
    for (const locale of ["es", "fil", "vi", "zh-Hant"])
      expect(translations[locale][field]?.trim()).toBeTruthy();
  }
});

test("explains action types and sets the filing agency when an action changes", async ({
  page,
}) => {
  await setup(page);
  await page.locator('[data-category-rules="litter"]').click();
  const help = page.locator("#policy-action-type-help");
  await help.press("Enter");
  const dialog = page.getByRole("dialog", {
    name: t("admin.policy.actionTypeHelpTitle"),
  });
  for (const type of ["site", "phone", "ticket"])
    await expect(dialog).toContainText(
      t(`admin.policy.actionTypeHelp.${type}`),
    );
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(help).toBeFocused();

  await page.locator('[data-edit-rule="LITTER-1"]').click();
  await expect(
    page.getByText(t("admin.policy.severityRangeHelp")),
  ).toBeVisible();
  await expect(
    page.locator(
      '[data-path$="/agencyCode"], [data-path$="/order"], [data-path$="/overrides"]',
    ),
  ).toHaveCount(0);
  const saved = page.waitForRequest(
    (request) =>
      request.url().endsWith("/policy/draft") &&
      request.method() === "PUT" &&
      request.postDataJSON().document.rules[0].actionType === "ticket",
  );
  await page
    .locator('[data-path="rules/0/actionType"]')
    .getByRole("combobox")
    .click();
  await page
    .getByRole("option", { name: t("admin.policy.action.ticket"), exact: true })
    .click();
  expect((await saved).postDataJSON().document.rules[0]).toMatchObject({
    actionType: "ticket",
    agencyCode: "",
    order: 1,
  });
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
  await page
    .getByRole("button", {
      name: t("admin.policy.fieldInformation", {
        field: t("admin.policy.routingPreset"),
      }),
    })
    .click();
  await expect(
    page.getByText(t("admin.policy.help.routingPreset"), { exact: true }),
  ).toBeVisible();
  await page
    .locator("summary")
    .filter({ hasText: t("admin.policy.translations") })
    .click();
  const agencyTranslations = page.locator(
    '[data-translation-field="rule.LITTER-1.agency"]',
  );
  const spanish = agencyTranslations.locator('[data-locale="es"] textarea');
  await spanish.fill("Synthetic reviewed translation for the old agency");
  await expect(agencyTranslations.locator("legend")).toHaveText(
    rule?.agency ?? "",
  );
  const preset = page.locator("#policy-agency-preset");
  const replacementLabel = [replacement?.agency, replacement?.phone]
    .filter(Boolean)
    .join(" ");
  await preset.getByRole("combobox").click();
  const option = preset.getByRole("option", {
    name: replacementLabel,
    exact: true,
  });
  const presetValue = await option.getAttribute("value");
  await option.click();
  await expect(preset).toHaveJSProperty("value", presetValue);
  await expect(page.locator('[data-path$="/agency"] input')).toHaveValue(
    replacement?.agency ?? "",
  );
  await expect(agencyTranslations.locator("legend")).toHaveText(
    replacement?.agency ?? "",
  );
  await expect(spanish).toHaveValue("");

  const saved = page.waitForRequest(
    (r) => r.url().endsWith("/policy/draft") && r.method() === "PUT",
  );
  await page.locator("#policy-done").click();
  const { document: edited } =
    /** @type {{document: ReturnType<typeof initialPolicyDocument>}} */ (
      (await saved).postDataJSON()
    );
  expect(edited.rules.find((r) => r.id === "LITTER-1")?.agency).toBe(
    replacement?.agency,
  );
  expect(edited.rules.find((r) => r.id === "LITTER-1")?.phone).toBe(
    replacement?.phone,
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
  await page
    .getByRole("button", { name: t("admin.policy.releasesNav"), exact: true })
    .click();
  const entries = page.locator("#policy-release-history li");
  await expect(entries).toHaveCount(1);
  await page.locator("#policy-load-older-releases").click();
  await expect(entries).toHaveCount(2);
  await expect(entries.first()).toContainText(newer.reason);
  await expect(entries.last()).toContainText(older.reason);
  await expect(entries.last().locator("[data-inspect-release]")).toBeFocused();
  await expect(page.locator("#policy-load-older-releases")).toHaveCount(0);
});

test("keyboard publication and rollback update release history", async ({
  page,
}) => {
  await setup(page, true, false, true, true, false, true);
  await expect(
    page.getByRole("heading", { name: t("admin.policy.liveRubric") }),
  ).toBeVisible();
  await expect(page.locator("[data-edit-category]")).toHaveCount(0);
  await expect(page.locator("#policy-progress")).toHaveCount(0);
  const startDraft = page.getByRole("button", {
    name: t("admin.policy.startDraft"),
  });
  await expect(startDraft).toHaveCount(0);
  await page.locator('[data-policy-view="draft"]').click();
  await expect(startDraft).toBeFocused();
  await expect(page.locator("#policy-progress")).toHaveCount(0);
  await expect(page.locator("#policy-categories-table")).toHaveCount(0);
  await expect(page.locator("#policy-view-title")).toHaveCount(0);
  await startDraft.click();
  await expect(
    page.getByRole("heading", { name: t("admin.policy.sharedDraft") }),
  ).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: t("admin.policy.matchesLive") }),
  ).toBeVisible();
  await expect(page.getByText("v12 (draft)", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: t("admin.policy.liveNav"), exact: true }),
  ).toBeVisible();
  const stage = page.locator("#policy-progress [aria-current=step]");
  await expect(page.locator("#policy-progress li")).toHaveCount(4);
  await expect(stage).toHaveText(t("admin.policy.edit"));
  await expect(
    page.locator('[data-policy-stage="translations"]'),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: t("admin.policy.save"), exact: true }),
  ).toHaveCount(0);
  const makeEdits = page.getByRole("tab", {
    name: t("admin.policy.makeEdits"),
  });
  const compare = page.getByRole("tab", {
    name: t("admin.policy.compareLive"),
  });
  await expect(makeEdits).toHaveAttribute("aria-selected", "true");
  await makeEdits.press("ArrowRight");
  await expect(compare).toBeFocused();
  await expect(
    page.getByRole("tabpanel", { name: t("admin.policy.compareLive") }),
  ).toContainText(t("admin.policy.matchesLive"));
  await expect(page.locator("#policy-categories-table")).toHaveCount(0);
  await compare.press("Home");
  await expect(makeEdits).toBeFocused();
  await expect(page.locator("#policy-categories-table")).toBeVisible();
  await page.locator('[data-edit-category="litter"]').click();
  await page
    .locator('[data-path="categories/0/definition"] textarea')
    .fill("Synthetic revised recognition guidance.");
  const autosaved = page.waitForRequest(
    (r) => r.url().endsWith("/policy/draft") && r.method() === "PUT",
  );
  await autosaved;
  await expect(page.locator("#policy-save-state wa-spinner")).toBeVisible();
  await expect(page.locator("#policy-save-state")).not.toHaveAttribute("title");
  await expect(
    page.locator('#policy-save-state wa-icon[name="check"]'),
  ).toBeVisible();
  await expect(page.locator("#policy-save-state")).toHaveText(
    t("admin.policy.sharedChangesSaved"),
  );
  await expect(page.locator("#policy-save-state")).toHaveAttribute(
    "title",
    `${t("admin.policy.latestChangesSavedCloud")} · ${t("admin.policy.lastSavedBy", { user: "fixture-admin" })}`,
  );
  await expect(
    page.getByText(t("admin.policy.lastSavedBy", { user: "fixture-admin" }), {
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(
    page.getByText(t("admin.policy.moreOptions"), { exact: true }),
  ).toHaveCount(0);
  await expect(stage).toHaveText(t("admin.policy.edit"));
  await page.locator("#policy-done").click();
  await compare.click();
  await expect(
    page.getByRole("tabpanel", { name: t("admin.policy.compareLive") }),
  ).toContainText("Synthetic revised recognition guidance.");
  await page.locator('[data-policy-stage="translations"]').press("Enter");
  await expect(stage).toHaveText(t("admin.policy.checkTranslationsStep"));
  await expect(page.locator("#policy-categories-table")).toHaveCount(0);
  await page.locator("#policy-review-complete").click();
  await expect(stage).toHaveText(t("admin.policy.validate"));
  await expect(
    page.getByRole("heading", { name: t("admin.policy.valid") }),
  ).toBeFocused();
  await page.locator("#policy-get-ready").click();
  await expect(stage).toHaveText(t("admin.policy.publish"));
  await expect(
    page.getByText(t("admin.policy.publishToAppHelp")),
  ).toBeVisible();
  await expect(page.locator("#policy-release")).toBeDisabled();
  await page.locator("#policy-reason textarea").fill("Synthetic review");
  page.on("dialog", (dialog) => dialog.accept());
  const publish = page.locator("#policy-release");
  await publish.focus();
  await expect(publish).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: t("admin.policy.liveRubric") }),
  ).toBeVisible();
  await expect(
    page.locator("#policy-view-title + .policy-rubric-version"),
  ).toHaveText("v12");
  await page.locator('[data-policy-view="draft"]').click();
  await expect(page.getByText("v13 (draft)", { exact: true })).toBeVisible();
  await page.locator('[data-edit-category="litter"]').click();
  await page
    .locator('[data-path="categories/0/definition"] textarea')
    .fill("Synthetic pending draft after publication.");
  await page
    .getByRole("button", { name: t("admin.policy.liveNav"), exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: t("admin.policy.liveRubric") }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: t("admin.policy.releasesNav"), exact: true })
    .click();
  await expect(page.locator("#policy-release-history")).toContainText(
    t("admin.policy.activeStatus"),
  );
  await page.locator('[data-inspect-release=""]').click();
  await expect(page.locator("#policy-release-detail-title")).toContainText(
    "v11",
  );
  const rollback = page.locator("#policy-make-live");
  await rollback.focus();
  await expect(rollback).toBeFocused();
  await page.keyboard.press("Enter");
  const confirmation = page.getByRole("dialog");
  await expect(confirmation).toContainText("v11");
  await expect(confirmation).toContainText(
    t("admin.policy.restoreReleaseHelp"),
  );
  await expect(confirmation).toContainText(
    t("admin.policy.restoreReleaseDraftWarning"),
  );
  await confirmation
    .getByRole("button", { name: t("admin.policy.cancel"), exact: true })
    .click();
  await expect(confirmation).toBeHidden();
  await expect(rollback).toBeFocused();
  await rollback.click();
  await confirmation
    .getByRole("button", { name: t("admin.policy.makeVersionLive") })
    .click();
  await expect(page.locator("#policy-message")).toHaveText(
    t("admin.policy.rollbackComplete"),
  );
  await expect(page.locator("#policy-release-history")).toContainText(
    t("admin.policy.publishedStatus"),
  );
  await page
    .getByRole("button", {
      name: t("admin.policy.inspectNamedRelease", { version: "v12" }),
    })
    .click();
  await expect(page.locator("#policy-release-detail-title")).toHaveText("v12");
  await page
    .getByText(initialPolicyDocument().categories[0].name, { exact: true })
    .click();
  await expect(
    page.getByText("Synthetic revised recognition guidance.", { exact: true }),
  ).toBeVisible();
  const accessibility = await new AxeBuilder({ page })
    .include("policy-editor")
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(accessibility.violations).toEqual([]);
  await page.locator("#policy-make-live").click();
  await expect(confirmation).toContainText("v12");
  await confirmation
    .getByRole("button", { name: t("admin.policy.makeVersionLive") })
    .click();
  await expect(page.locator("#policy-release-history")).toContainText(
    t("admin.policy.activeStatus"),
  );
});

test.describe("Pacific scenario times", () => {
  test.use({ timezoneId: "America/Los_Angeles" });

  test("rejects a DST gap and requires a choice in a repeated hour", async ({
    page,
  }) => {
    await setup(page);
    await page.locator('[data-category-rules="litter"]').click();
    const time = page.locator("#scenario-time input");
    const preview = page.locator("#policy-preview");
    await time.fill("2026-03-08T02:30");
    await expect(page.locator("#scenario-time-options")).toContainText(
      t("admin.policy.scenarioTimeInvalid"),
    );
    await expect(preview).toBeDisabled();
    await time.fill("2026-11-01T01:30");
    await expect(preview).toBeDisabled();
    await page.locator("#scenario-occurrence").selectOption({
      label: t("admin.policy.scenarioTimeSecond"),
    });
    const request = page.waitForRequest((entry) =>
      entry.url().endsWith("/policy/preview"),
    );
    await preview.click();
    expect((await request).postDataJSON().scenario.reportedAt).toBe(
      "2026-11-01T09:30:00.000Z",
    );
  });
});

test("a validation issue opens its category for editing", async ({ page }) => {
  await setup(page);
  await page.route("**/policy/validate", async (route) => {
    await route.fulfill({
      json: {
        valid: false,
        issues: [
          { code: "required", path: "categories.litter.definition" },
          {
            code: "overlap",
            path: "rules.LITTER-1",
            ruleId: "LITTER-1",
            relatedRuleIds: ["LITTER-2"],
          },
        ],
        witnesses: {},
        coverage: [],
      },
    });
  });
  await page.locator('[data-edit-category="litter"]').click();
  await page
    .locator('[data-path="categories/0/definition"] textarea')
    .fill("Synthetic edit for validation");
  await page.locator('[data-policy-stage="translations"]').click();
  await page.locator("#policy-review-complete").click();
  await expect(page.locator("#policy-validation-title")).toHaveText(
    t("admin.policy.problems"),
  );
  await expect(page.locator("#policy-validation")).toContainText(
    t("admin.policy.issue.overlap", {
      first: t("admin.policy.ruleNumberLabel", { number: 1 }),
      second: t("admin.policy.ruleNumberLabel", { number: 2 }),
    }),
  );
  await page
    .locator('[data-issue-category="litter"][data-issue-rule=""]')
    .click();
  await expect(
    page.locator('#policy-progress [aria-current="step"]'),
  ).toHaveText(t("admin.policy.edit"));
  await expect(
    page.locator('[data-path="categories/0/definition"] textarea'),
  ).toBeVisible();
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

test("removing a rule requires confirmation", async ({ page }) => {
  await setup(page);
  await page.locator('[data-category-rules="litter"]').click();
  await page.locator('[data-edit-rule="LITTER-1"]').click();
  const remove = page.locator("#policy-remove-rule");
  const dialog = page.getByRole("dialog", {
    name: t("admin.policy.retireRule"),
  });
  await remove.click();
  const cancel = dialog.getByRole("button", { name: t("admin.policy.cancel") });
  await expect(cancel).toBeFocused();
  await cancel.click();
  await expect(remove).toBeFocused();
  await remove.click();
  await dialog
    .getByRole("button", { name: t("admin.policy.retireRule") })
    .click();
  await page.locator("#policy-done").click();
  await expect(page.locator('[data-edit-rule="LITTER-1"]')).toHaveCount(0);
  await expect(page.locator('[data-edit-rule="LITTER-2"]')).toBeVisible();
});

test("restore pauses autosave and deletion returns to the live rubric", async ({
  page,
}) => {
  await setup(page);
  const before = initialPolicyDocument().categories[0].name;
  await page.locator('[data-edit-category="litter"]').click();
  await page
    .locator('[data-path="categories/0/name"] input')
    .fill("Unsaved text to restore");
  await page.locator("#policy-reload").click();
  const restore = page.getByRole("dialog", { name: t("admin.policy.reload") });
  await expect(restore).toBeVisible();
  await restore
    .getByRole("button", { name: t("admin.policy.restoreDraft") })
    .click();
  await expect(page.locator("#policy-categories-table")).toContainText(before);
  await expect(page.locator("#policy-categories-table")).not.toContainText(
    "Unsaved text to restore",
  );

  await page.locator("#policy-delete-draft").click();
  const deletion = page.getByRole("dialog", {
    name: t("admin.policy.deleteDraft"),
  });
  await deletion
    .getByRole("button", { name: t("admin.policy.cancel") })
    .click();
  await expect(
    page.getByRole("heading", { name: t("admin.policy.sharedDraft") }),
  ).toBeVisible();
  await page.locator("#policy-delete-draft").click();
  await deletion
    .getByRole("button", { name: t("admin.policy.deleteDraft") })
    .click();
  await expect(
    page.getByRole("heading", { name: t("admin.policy.liveRubric") }),
  ).toBeVisible();
  const startDraft = page.getByRole("button", {
    name: t("admin.policy.startDraft"),
  });
  await expect(startDraft).toHaveCount(0);
  await page.locator('[data-policy-view="draft"]').click();
  await expect(startDraft).toBeVisible();
});

test("entering translations saves the latest edit after an in-flight autosave", async ({
  page,
}) => {
  await setup(page);
  const draft = "**/admin/v1/policy/draft";
  /** @type {{revision: number, document: ReturnType<typeof initialPolicyDocument>}[]} */
  const writes = [];
  let releaseFirst = () => {};
  const waitForRelease = new Promise((resolve) => {
    releaseFirst = () => resolve(undefined);
  });
  await page.route(draft, async (route) => {
    if (route.request().method() === "PUT") {
      const payload = route.request().postDataJSON();
      writes.push(payload);
      if (writes.length === 1) await waitForRelease;
    }
    await route.fallback();
  });
  await page.locator('[data-edit-category="litter"]').click();
  const definition = page.locator(
    '[data-path="categories/0/definition"] textarea',
  );
  const first = page.waitForRequest(
    (request) =>
      request.url().endsWith("/policy/draft") && request.method() === "PUT",
  );
  await definition.fill("First synthetic edit");
  await first;
  await definition.fill("Latest synthetic edit");
  await page.locator('[data-policy-stage="translations"]').click();
  releaseFirst();
  await expect(
    page.getByText(t("admin.policy.noTranslationChanges")),
  ).toBeVisible();
  await expect(page.locator("#policy-review-complete")).toHaveText(
    t("admin.policy.proceedToValidation"),
  );
  await expect(page.locator("#policy-translations-map")).toHaveCount(0);
  expect(
    writes.map(({ revision, document }) => [
      revision,
      document.categories[0].definition,
    ]),
  ).toEqual([
    [1, "First synthetic edit"],
    [2, "Latest synthetic edit"],
  ]);
});

test("autosave carries forward server-added aliases without restoring locally removed aliases", async ({
  page,
}) => {
  await setup(page);
  const draftRoute = "**/admin/v1/policy/draft";
  let releaseFirst = () => {};
  const firstResponse = new Promise((resolve) => {
    releaseFirst = () => resolve(undefined);
  });
  let saveCount = 0;
  await page.route(draftRoute, async (route) => {
    if (route.request().method() === "PUT" && ++saveCount === 1)
      await firstResponse;
    await route.fallback();
  });

  await page.locator('[data-edit-category="litter"]').click();
  const name = page.locator('[data-path="categories/0/name"] input');
  const aliases = page.locator('[data-path="categories/0/aliases"] textarea');
  const first = page.waitForRequest(
    (request) =>
      request.url().endsWith("/policy/draft") && request.method() === "PUT",
  );
  await name.fill("Street litter");
  await first;
  await name.fill("Street litter and debris");
  await aliases.fill("Loose waste");
  const second = page.waitForRequest(
    (request) =>
      request.url().endsWith("/policy/draft") && request.method() === "PUT",
  );
  releaseFirst();
  const payload = (await second).postDataJSON();
  expect(payload.document.categories[0]).toMatchObject({
    name: "Street litter and debris",
    aliases: ["Loose waste", "Litter"],
  });
  await expect(aliases).toHaveValue("Loose waste\nLitter\nStreet litter");
});
