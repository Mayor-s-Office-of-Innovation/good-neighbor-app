import { beforeEach, it, expect, vi } from "vitest";
import {
  sendRequirementReminders,
  reminderMessage,
} from "./requirement-reminders.js";
const { send, mail } = vi.hoisted(() => ({ send: vi.fn(), mail: vi.fn() }));
vi.mock("../db.js", () => ({ ddb: { send } }));
vi.mock("../integrations/email-transport.js", () => ({ sendEmail: mail }));
const today = new Date("2026-12-17T16:00:00Z");
const site = {
  siteId: "s",
  name: "A & B",
  latestComplianceTermsVersionId: "v1",
};
const term = {
  pk: "SITE#s",
  sk: "COMPLIANCE_TERMS#2026-12-01#v1",
  termsVersionId: "v1",
  status: "active",
  requiredChecksPerDay: 3,
  effectiveStart: "2026-12-01",
  periodEnd: "2026-12-24",
  expiresOnExclusive: "2026-12-25",
};
beforeEach(() => {
  vi.stubEnv("DYNAMO_TABLE", "test");
  vi.stubEnv("ADMIN_APP_URL", "https://admin.example.org/");
  vi.stubEnv("SETUP_CODE_EMAIL_FROM", "sender@example.org");
  mail.mockReset().mockResolvedValue({ messageId: "receipt" });
  send.mockReset().mockResolvedValue({ Items: [] });
});
it("selects seven days before the inclusive last day at 8 Pacific in winter and summer", async () => {
  await sendRequirementReminders(new Date("2026-12-17T15:00:00Z"));
  await sendRequirementReminders(new Date("2026-06-17T16:00:00Z"));
  expect(send).not.toHaveBeenCalled();
  await sendRequirementReminders(today);
  await sendRequirementReminders(new Date("2026-06-17T15:00:00Z"));
  expect(
    send.mock.calls.map(([c]) => c.input.ExpressionAttributeValues[":date"]),
  ).toEqual(["2026-12-25#", "2026-06-25#"]);
});
it("checks assignments, account preferences and claims atomically before individual sends", async () => {
  const claimed = new Set();
  const assignments = ["a", "b", "off", "former"].map((id) => ({
    pk: term.pk,
    sk: "COMPLIANCE_MANAGER#" + id,
    managerId: id,
    email: id + "@example.org",
    status: id === "former" ? "inactive" : "active",
  }));
  send.mockImplementation(async ({ input }) => {
    if (input.IndexName) return { Items: [term] };
    if (input.KeyConditionExpression) return { Items: assignments };
    if (input.Key?.sk === "#META") return { Item: site };
    if (input.Key?.sk === term.sk) return { Item: term };
    if (input.Key?.sk.startsWith("MANAGER#")) {
      const userId = input.Key.sk.split("#")[1].split("@")[0];
      return {
        Item: { userId, cognitoSubject: "sub-" + userId, status: "active" },
      };
    }
    if (input.TransactItems) {
      const checks = input.TransactItems;
      const pref = checks[4].ConditionCheck;
      expect(pref.ConditionExpression).toContain("expiryReminders = :on");
      const claim = checks[5].Put;
      expect(claim.ConditionExpression).toBe("attribute_not_exists(pk)");
      if (
        pref.Key.pk === "ADMIN_NOTIFICATIONS#sub-off" ||
        claimed.has(claim.Item.sk)
      )
        throw Object.assign(new Error(), {
          name: "TransactionCanceledException",
          CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
        });
      claimed.add(claim.Item.sk);
    }
    return {};
  });
  await sendRequirementReminders(today);
  await sendRequirementReminders(today);
  expect(mail.mock.calls.map(([m]) => m.to)).toEqual([
    "a@example.org",
    "b@example.org",
  ]);
  expect(mail.mock.calls[0][0].text).toContain(
    "/sites/s?section=compliance&change=1",
  );
  expect(mail.mock.calls[0][0].html).toContain("A &amp; B");
  expect(claimed).toContain("REQUIREMENT_REMINDER#2026-12-24#a");
});
it.each([
  { status: "cancelled" },
  { termsVersionId: "old" },
  { periodEnd: "" },
  { endedAt: "2026-12-15" },
  { expiresOnExclusive: "2027-01-01" },
])("drops stale index entries %j", async (change) => {
  send
    .mockResolvedValueOnce({ Items: [term] })
    .mockResolvedValueOnce({ Item: site })
    .mockResolvedValueOnce({ Item: { ...term, ...change } });
  await sendRequirementReminders(today);
  expect(send).toHaveBeenCalledTimes(3);
  expect(mail).not.toHaveBeenCalled();
});
it("describes a scheduled return in place of an expiry", () => {
  const message = reminderMessage(
    site,
    {
      ...term,
      resume: { effectiveStart: "2026-12-25", requiredChecksPerDay: 2 },
    },
    {},
    "https://admin.example.org/",
  );
  expect(message.subject).toContain("changes in 7 days");
  expect(message.text).toContain(
    "On 2026-12-25, the requirement will automatically return to 2 checks per day",
  );
  expect(message.text).not.toContain("end automatically");
  expect(message.text).toContain("/notifications");
});

it("logs safe per-reminder diagnostics and continues after email and database failures", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const assignments = ["a", "b", "c"].map((managerId) => ({
    pk: term.pk,
    sk: "COMPLIANCE_MANAGER#" + managerId,
    managerId,
    email: managerId + "@example.org",
    status: "active",
  }));
  /** @param {string} userId */
  const manager = (userId) => ({ Item: { userId, status: "active" } });
  send
    .mockResolvedValueOnce({ Items: [term] })
    .mockResolvedValueOnce({ Item: site })
    .mockResolvedValueOnce({ Item: term })
    .mockResolvedValueOnce({ Items: assignments })
    .mockResolvedValueOnce(manager("a"))
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new Error("private cleanup failure"))
    .mockResolvedValueOnce(manager("b"))
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(
      Object.assign(new Error("private database details"), {
        name: "ThrottlingException",
        $metadata: { requestId: "request-1" },
      }),
    )
    .mockResolvedValueOnce(manager("c"))
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({});
  mail.mockRejectedValueOnce(
    Object.assign(new Error("Rejected a@example.org"), {
      code: "EENVELOPE",
      emailNotSubmitted: true,
    }),
  );
  try {
    await expect(sendRequirementReminders(today)).rejects.toThrow(
      "Requirement reminder processing failed",
    );
    expect(mail).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledTimes(3);
    expect(log.mock.calls[0][1]).toMatchObject({
      operation: "releaseClaim",
      managerId: "a",
    });
    expect(log.mock.calls[1][1]).toMatchObject({
      siteId: "s",
      termsVersionId: "v1",
      periodEnd: term.periodEnd,
      managerId: "a",
      operation: "sendEmail",
      error: { name: "Error", code: "EENVELOPE" },
    });
    expect(log.mock.calls[2][1]).toMatchObject({
      managerId: "b",
      operation: "recordDelivery",
      error: { name: "ThrottlingException", requestId: "request-1" },
    });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(
      /example\.org|private|A & B/,
    );
  } finally {
    log.mockRestore();
  }
});
