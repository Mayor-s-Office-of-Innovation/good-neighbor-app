import { test, expect, mockAdmin } from "./admin-mock.js";
import { fill } from "./providers-helpers.js";

/** @param {import("@playwright/test").Page} page */
const staffRows = (page) =>
  page.locator('[aria-labelledby="program-staff-title"]').getByRole("listitem");

test("?addStaff=1 opens the add-staff dialog and the new staff member appears", async ({
  page,
}) => {
  const api = await mockAdmin(page);
  await page.goto("/programs/p1?addStaff=1&tab=staff");
  const dialog = page.locator("#add-program-staff-dialog");
  await expect(dialog).toBeVisible();
  const form = page.locator("#program-staff-form");
  await fill(form, "staff-first-name", "Riley");
  await fill(form, "staff-last-name", "New");
  await fill(form, "staff-phone", "4155550103");
  await fill(form, "staff-email", "riley@example.org");
  await form.locator("button[type='submit']").click();
  await expect(dialog).not.toBeVisible();
  await expect(staffRows(page).filter({ hasText: "Riley New" })).toBeVisible();
  expect(api.calls("POST", /users$/)[0].body).toEqual({
    firstName: "Riley",
    lastName: "New",
    phone: "4155550103",
    phoneExtension: "",
    email: "riley@example.org",
    siteManager: false,
  });
});

test("a supervisor selects an existing profile when the email is already in use", async ({
  page,
}) => {
  const api = await mockAdmin(page);
  api.on("POST", /users$/, (request) =>
    request.body.personId
      ? { status: 201, json: { user: { personId: request.body.personId } } }
      : { status: 409, json: { error: "person_email_in_use" } },
  );
  api.on("GET", /^people$/, {
    json: {
      people: [
        {
          personId: "existing-person",
          firstName: "Riley",
          lastName: "Existing",
          email: "riley@example.test",
          status: "active",
        },
      ],
    },
  });
  await page.goto("/programs/p1?addStaff=1&tab=staff");
  const dialog = page.locator("#add-program-staff-dialog");
  const form = page.locator("#program-staff-form");
  await fill(form, "staff-first-name", "Riley");
  await fill(form, "staff-last-name", "Existing");
  await fill(form, "staff-phone", "4155550103");
  await fill(form, "staff-email", "riley@example.test");
  await form.locator("button[type='submit']").click();
  const picker = form.locator('[name="staff-existing-person"]');
  await expect(picker).toBeVisible();
  await fill(form, "staff-email", "different@example.test");
  await expect(picker).toBeHidden();
  await fill(form, "staff-email", "riley@example.test");
  await form.locator("button[type='submit']").click();
  await picker.click();
  await page.getByRole("option", { name: "Riley Existing" }).click();
  await form.locator("button[type='submit']").click();
  await expect(dialog).not.toBeVisible();
  expect(api.calls("POST", /users$/)[2].body).toEqual({
    personId: "existing-person",
  });
});
