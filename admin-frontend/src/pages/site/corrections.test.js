import { test, expect } from "vitest";
import { blockers } from "./corrections.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
const state = {
  site: { siteId: "s1", name: "Example" },
  capabilities: {},
  assignedUsers: [],
  assignedComplianceManagers: [],
};
test("lists only the missing prerequisites and distinguishes an incomplete manager from an unassigned one", () => {
  const html = blockers({
    ...state,
    capabilities: { createEntities: true },
    assignedUsers: [
      { personId: "p1", firstName: "Example", email: "example@example.org" },
    ],
  });
  expect(html).toContain("fix=address");
  expect(html).toContain("fix=department");
  expect(html).toContain("/managers/p1?returnSite=s1&amp;fix=last");
  expect(html).not.toMatch(/fix=(name|manager|email|first)/);
});
test("read-only prerequisites identify who can help without offering edits", () => {
  const html = blockers(state);
  expect(html).toContain(t("admin.fix.supervisor"));
  expect(html).toContain(t("admin.fix.manager"));
  expect(html).not.toContain("href=");
});
