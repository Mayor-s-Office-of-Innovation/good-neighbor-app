import AxeBuilder from "@axe-core/playwright";
import { t } from "../helpers/i18n.js";
import { test, expect } from "./admin-mock.js";
import { mockManagers } from "./site-access-helpers.js";

/** @param {import("@playwright/test").Page} page @param {string} name */
const field = (page, name) =>
  page.locator(`#site-manager-record-form wa-input[name="${name}"] input`);
/** @param {import("@playwright/test").Page} page */
const saveButton = (page) =>
  page.locator("#site-manager-record-form [data-save-button]");
/** @param {import("@playwright/test").Page} page @param {string} siteId */
const siteBox = (page, siteId) =>
  page.locator(`wa-checkbox[name="manager-site-id"][value="${siteId}"]`);

test("adding a manager creates the person and opens the new record", async ({
  page,
}) => {
  const api = await mockManagers(page);
  await page.goto("/managers/new");
  await field(page, "manager-first-name").fill("Riley");
  await field(page, "manager-last-name").fill("New");
  await field(page, "manager-phone").fill("4155550109");
  await field(page, "manager-email").fill("riley@example.org");
  await siteBox(page, "s3").click();
  await saveButton(page).click();
  await expect(page).toHaveURL(/\/managers\/person-4$/);
  await expect(page.locator("#manager-record-title")).toHaveText("Riley New");
  expect(api.calls("POST", /^people$/)).toHaveLength(0);
  expect(
    api.calls("POST", /^sites\/s3\/manager-memberships$/)[0].body,
  ).toMatchObject({
    newPerson: { firstName: "Riley" },
  });
});

// app-site-managers.test.js covers an uncertain earlier write and a membership already gone.
test("saving a person manager updates the record and its Site assignments", async ({
  page,
}) => {
  const api = await mockManagers(page);
  await page.goto("/managers/u3");
  await field(page, "manager-first-name").fill("Morgana");
  await siteBox(page, "s3").click();
  await siteBox(page, "s1").click();
  await saveButton(page).click();
  await expect(page.locator("#manager-record-title")).toHaveText(
    "Morgana Person",
  );
  expect(api.calls("POST", /^sites\/s3\/manager-memberships$/)).toHaveLength(1);
  expect(
    api.calls("DELETE", /^sites\/s1\/manager-memberships\/m3$/),
  ).toHaveLength(1);
});

test("archives from the person profile with keyboard confirmation", async ({
  page,
}) => {
  const api = await mockManagers(page);
  api.on("POST", /^people\/u3\/archive$/, () => {
    api.data.people = api.data.people.filter(
      (person) => person.personId !== "u3",
    );
    return { json: { archived: true } };
  });
  await page.goto("/managers/u3");
  const archive = page.locator("[data-archive-person]");
  await archive.focus();
  await page.keyboard.press("Enter");
  const dialog = page.locator("#archive-person-dialog");
  await expect(dialog).toHaveAccessibleName(t("admin.managers.archivePerson"));
  await expect(dialog).toHaveAccessibleDescription(
    t("admin.managers.archiveHelp"),
  );
  await expect(dialog.locator("form")).toHaveCSS("padding", "24px");
  await expect(dialog.locator(".places-modal__actions")).toHaveCSS(
    "flex-direction",
    "column",
  );
  await expect(dialog.locator('button[value="cancel"]')).toBeFocused();
  const audit = await new AxeBuilder({ page })
    .include("#archive-person-dialog")
    .analyze();
  expect(audit.violations).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(archive).toBeFocused();
  expect(api.calls("POST", /\/archive$/)).toHaveLength(0);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(dialog.locator('button[value="confirm"]')).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/managers$/);
  expect(
    api.calls("POST", /^people\/u3\/archive$/).map((request) => request.body),
  ).toEqual([{ expectedRevision: "profile-revision" }]);
});
