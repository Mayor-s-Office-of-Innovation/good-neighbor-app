import { test, expect, mockAdmin } from "./admin-mock.js";
import { t } from "../helpers/i18n.js";
import { providerData } from "./providers-helpers.js";

const grants = /^providers\/v1\/manager-grants$/;

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} mode
 */
const issueButton = (page, mode) =>
  page.locator(
    `[data-issue-provider-manager-grant='m1'][data-delivery-mode='${mode}']`,
  );

// app-provider-access.test.js checks the code and failed-delivery toasts.
test("emailing a link invitation reports delivery accepted", async ({
  page,
}) => {
  const data = providerData();
  const api = await mockAdmin(page, { data });
  api.on("POST", grants, () => {
    data.providerGrants.unshift({
      grantId: "g9",
      providerId: "v1",
      issuedTo: "alex@example.org",
      deliveryMode: "link",
      status: "pending",
      deliveryStatus: "accepted",
    });
    return {
      json: {
        grant: { grantId: "g9", deliveryStatus: "accepted" },
        enrollmentUrl: "https://example.org/enroll/g9",
      },
    };
  });
  await page.goto("/providers/v1?section=access");
  await issueButton(page, "link").click();
  await expect(page.getByText(t("admin.enrollment.emailed"))).toBeVisible();
  await expect(
    page.locator("[data-copy-enrollment-url='https://example.org/enroll/g9']"),
  ).toHaveCount(1);
  expect(api.calls("POST", grants)[0].body).toEqual({
    membershipId: "m1",
    deliveryMode: "link",
  });
});

test("a failed revocation can resume cleanup after reload", async ({
  page,
}) => {
  const data = providerData();
  const [done, pending] = data.providerEnrollments;
  done.status = "revoked";
  const api = await mockAdmin(page, { data });
  const revoke = /^providers\/v1\/manager-enrollments\/e2\/revoke$/;
  api.on("POST", revoke, () => {
    if (!pending.cleanupPending) {
      pending.status = "revoked";
      pending.cleanupPending = true;
      return { status: 500, json: { error: "revoke_failed" } };
    }
    pending.cleanupPending = false;
    return { json: { revoked: true } };
  });
  await page.goto("/providers/v1?section=access");
  const button = page.locator("[data-revoke-provider-enrollment='e2']");
  await button.click();
  await expect.poll(() => pending.cleanupPending).toBe(true);
  await page.reload();
  await expect(page.locator("[data-revoke-provider-enrollment]")).toHaveCount(
    1,
  );
  await expect(
    page.getByText(t("admin.providerManagers.cleanupPending")),
  ).toBeVisible();
  await expect(button).toHaveAccessibleName(
    t("admin.providerManagers.retryCleanup"),
  );
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByText(t("admin.providerManagers.noDevices")),
  ).toBeVisible();
  await expect(button).toHaveCount(0);
  expect(api.calls("POST", revoke)).toHaveLength(2);
});
