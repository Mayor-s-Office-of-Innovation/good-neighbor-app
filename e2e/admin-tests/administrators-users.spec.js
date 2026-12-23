import AxeBuilder from "@axe-core/playwright";
import { test, expect, gate, mockAdmin, settle } from "./admin-mock.js";
import { setControl } from "./directory-helpers.js";
import { t } from "../helpers/i18n.js";

/** @param {import("@playwright/test").Page} page */
async function fillInvite(page) {
  const form = page.locator("#admin-user-form");
  await form.locator('wa-input[name="firstName"] input').fill("Ivy");
  await form.locator('wa-input[name="lastName"] input').fill("Invitee");
  await form.locator('wa-input[name="email"] input').fill("ivy@example.org");
  await form.locator('wa-input[name="phone"] input').fill("4155550120");
  await setControl(form.locator('wa-select[name="departmentId"]'), "d1");
  return form;
}

test("inviting a user returns to the list with the new account", async ({
  page,
}) => {
  const api = await mockAdmin(page);
  api.on("POST", /^admin-users$/, (request) => ({
    json: {
      user: {
        username: "ivy",
        name: "Ivy Invitee",
        email: request.body.email,
        role: request.body.role,
        lifecycleStatus: "invited",
      },
      invitationStatus: "invited",
    },
  }));
  await page.goto("/administrators");
  await page.locator('[data-navigate="/administrators/new"]').click();
  await expect(page.locator("#new-admin-user-title")).toBeVisible();
  const form = await fillInvite(page);
  await form.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/administrators$/);
  await expect(page.locator("table")).toContainText("ivy@example.org");
  await expect(page.locator("app-toasts")).toContainText(
    t("admin.toast.invitationSent"),
  );
  expect(api.calls("POST", /^admin-users$/)[0].body).toMatchObject({
    firstName: "Ivy",
    departmentId: "d1",
    role: "compliance-manager",
  });
  // The list redraws from the invite reply, not a second read.
  await settle(page);
  expect(api.calls("GET", /^admin-users$/)).toHaveLength(1);
});

test("the profile saves changed names and shows the result", async ({
  page,
}) => {
  const api = await mockAdmin(page);
  // The server tidies the name, so the form must redraw from its reply.
  api.on("PUT", /^profile$/, (request) => {
    const reply = api.reply(request);
    reply.json.profile.firstName = "Casey-Jo";
    return reply;
  });
  await page.goto("/profile");
  const form = page.locator("#my-profile-form");
  const save = form.locator("[data-save-button]");
  await expect(save).toBeDisabled();
  await form.locator('wa-input[name="firstName"] input').fill("Casey Jo");
  await expect(save).toBeEnabled();
  await save.click();
  // Profile saves are quiet: success shows as a redrawn, clean form, not a toast.
  await expect(form.locator('wa-input[name="firstName"] input')).toHaveValue(
    "Casey-Jo",
  );
  await expect(page.locator("#profile-title")).toBeFocused();
  // An unchanged empty phone is not sent.
  expect(api.calls("PUT", /^profile$/)[0].body).toEqual({
    firstName: "Casey Jo",
    lastName: "Manager",
    phoneExtension: "",
  });
});

test("user directory controls retain keyboard focus and have accessible labels", async ({
  page,
}) => {
  await mockAdmin(page);
  await page.goto("/administrators");
  const search = page.getByRole("searchbox", { name: t("admin.users.search") });
  await search.focus();
  await page.keyboard.type("DANA");
  await expect(search).toBeFocused();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await page.keyboard.press("Tab");
  await page
    .getByRole("button", { name: t("admin.users.clear"), exact: true })
    .press("Enter");
  await expect(search).toBeFocused();
  await expect(page.locator("tbody tr")).toHaveCount(2);
  const audit = await new AxeBuilder({ page })
    .include(".admin-user-filter")
    .analyze();
  expect(
    audit.violations.flatMap((v) => v.nodes.map((node) => [v.id, node.html])),
  ).toEqual([]);
});

test("search keeps a pending re-invitation disabled and survives the refresh", async ({
  page,
}) => {
  const api = await mockAdmin(page);
  const held = gate();
  api.on("POST", /reinvite$/, async () => {
    await held.promise;
    return { json: {} };
  });
  await page.goto("/administrators");
  const button = page.locator('[data-admin-user-action="reinvite"]');
  await button.click();
  const search = page.getByRole("searchbox", { name: t("admin.users.search") });
  await search.fill("el");
  await expect(button).toBeDisabled();
  await expect(button).toHaveAttribute("aria-busy", "true");
  const refresh = gate();
  api.on("GET", /^admin-users$/, async () => {
    await refresh.promise;
    return undefined;
  });
  held.release();
  await expect.poll(() => api.calls("GET", /^admin-users$/).length).toBe(2);
  await page.keyboard.type("i");
  await search.press("ArrowLeft");
  refresh.release();
  await expect(button).toBeEnabled();
  await expect(search).toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(search).toHaveValue("ei");
  await page.keyboard.type("l");
  await expect(search).toHaveValue("eli");
  await expect(page.locator("tbody tr")).toHaveCount(1);
  expect(api.calls("POST", /reinvite$/)).toHaveLength(1);
});
