import { it, expect, vi } from "vitest";
const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../db.js", () => ({ ddb: { send } }));
import { complianceLetterEmail } from "./compliance-letter-email.js";
it("snapshots the selected manager, sender, and active provider managers across pages without duplicates", async () => {
  vi.stubEnv("DYNAMO_TABLE", "test");
  send
    .mockResolvedValueOnce({
      Items: [
        { status: "active", email: "SENDER@example.org" },
        { status: "inactive", email: "inactive@example.org" },
      ],
      LastEvaluatedKey: { pk: "provider", sk: "last" },
    })
    .mockResolvedValueOnce({
      Items: [
        { status: "active", email: "provider@example.org" },
        { status: "active", email: "site@example.org" },
      ],
    });
  const email = await complianceLetterEmail(
    { providerId: "provider", name: "Main" },
    { email: "site@example.org", firstName: "Sam" },
    { email: "sender@example.org", firstName: "Pat", lastName: "Lee" },
    "DPH",
  );
  expect(email.to).toBe("site@example.org");
  expect(email.cc).toEqual(["sender@example.org", "provider@example.org"]);
  expect(email.text)
    .toBe(`The Department of Public Health has updated the perimeter check requirements for your site under the Good Neighbor Policy. The update was issued by Pat Lee at DPH.

Please review the attached letter. It explains why the requirements changed and what is expected of your site.

If you have questions, contact your program manager. Thank you for partnering with us to keep San Francisco's streets clean and safe for everyone.

- Good Neighbor app team

- For more on the Good Neighbor policy, please visit: https://www.sf.gov/citywide-good-neighbor-policy
- For Good Neighbor compliance support for your site, please contact your City program manager.
- If you don't already have access to the Good Neighbor app, contact your site manager.`);
  expect(send).toHaveBeenCalledTimes(2);
});

it("CCs other active site managers using current staff addresses and deduplicates all recipients", async () => {
  send.mockReset().mockResolvedValue({});
  send
    .mockResolvedValueOnce({
      Items: [{ status: "active", email: "provider@example.org" }],
    })
    .mockResolvedValueOnce({
      Items: [
        {
          sk: "MANAGER_MEMBERSHIP#one",
          status: "active",
          programId: "old-program",
          userId: "one",
          email: "stale@example.org",
        },
        {
          sk: "ASSIGNED_USER#one",
          status: "active",
          programId: "old-program",
          userId: "one",
        },
        {
          sk: "MANAGER_MEMBERSHIP#two",
          status: "active",
          email: "PROVIDER@example.org",
        },
        {
          sk: "MANAGER_MEMBERSHIP#three",
          status: "inactive",
          email: "inactive@example.org",
        },
        {
          sk: "MANAGER_MEMBERSHIP#four",
          status: "active",
          email: "other@example.org",
        },
      ],
    })
    .mockResolvedValueOnce({
      Item: { status: "active", email: "current@example.org" },
    })
    .mockResolvedValueOnce({
      Item: { status: "active", email: "current@example.org" },
    });
  const email = await complianceLetterEmail(
    { siteId: "site", providerId: "provider", name: "Main" },
    { email: "selected@example.org", firstName: "Sam" },
    { email: "sender@example.org", firstName: "Pat", lastName: "Lee" },
    "Department of Homelessness and Supportive Housing (HSH)",
  );
  expect(email.to).toBe("selected@example.org");
  expect(email.cc).toEqual([
    "sender@example.org",
    "provider@example.org",
    "current@example.org",
    "other@example.org",
  ]);
  expect(email.text).toMatch(
    /^The Department of Homelessness and Supportive Housing has updated .* Pat Lee at HSH\./,
  );
});
