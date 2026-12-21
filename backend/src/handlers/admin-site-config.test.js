import { ownProfile } from "./admin-users.js";
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../db.js", () => ({ ddb: { send } }));
// Contact-selection behavior and concurrency guards are covered in site-primary-contact.test.js.
vi.mock("../lib/site-primary-contact.js", () => ({
  sitePrimaryContactChange: vi.fn(async (tableName, siteId, now, change) => ({
    Update: {
      TableName: tableName,
      Key: { pk: `SITE#${siteId}`, sk: "#META" },
      UpdateExpression: change.add
        ? "SET primaryContact = :contact"
        : "REMOVE primaryContactUserId, primaryContact",
      ExpressionAttributeValues: change.add ? { ":contact": change.add } : {},
    },
  })),
}));

vi.mock("./admin-users.js", () => ({
  ownProfile: vi.fn(async (event) => {
    const claims = event.requestContext.authorizer.jwt.claims;
    return {
      profile: {
        firstName: claims.given_name,
        lastName: claims.family_name,
        phone: claims.phone_number,
        email: claims.email,
      },
    };
  }),
}));

const {
  assignSiteUser,
  createSiteTerms,
  cancelPendingSiteChange,
  endSiteTerms,
  resendSiteLetter,
  getSitePerimeter,
  listSiteTerms,
  putSitePerimeter,
  replaceSiteComplianceManagers,
  unassignSiteUser,
} = await import("./admin-site-config.js");

beforeEach(() => {
  send.mockReset();
  send.mockResolvedValue({});
  vi.stubEnv("DYNAMO_TABLE", "gnp-test-app");
});

afterEach(() => vi.useRealTimers());

describe("effective-dated Site terms", () => {
  it.each([0, 9, 1.5])(
    "rejects cadence outside whole numbers 1–8 (%s)",
    async (requiredChecksPerDay) => {
      const response = await call(
        createSiteTerms,
        event(
          {
            reasons: ["2"],
            siteManagerUserId: "contact-1",
            requiredChecksPerDay,
          },
          { siteId: "site-1" },
        ),
      );
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(String(response.body)).error).toBe(
        "invalid_check_cadence",
      );
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("rejects the removed undocumented-conditions reason", async () => {
    const response = await call(
      createSiteTerms,
      event(
        {
          reasons: ["5"],
          siteManagerUserId: "contact-1",
          requiredChecksPerDay: 3,
        },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(400);
    if (typeof response.body !== "string") {
      throw new Error("Expected a JSON response body");
    }
    expect(JSON.parse(response.body).error).toBe("reasons_required");
  });
  it("lists terms newest first", async () => {
    send.mockResolvedValueOnce({ Items: [{ termsVersionId: "v1" }] });
    const response = await call(
      listSiteTerms,
      event(undefined, { siteId: "site-1" }),
    );
    expect(response.statusCode).toBe(200);
    const command = send.mock.calls[0][0];
    expect(command).toBeInstanceOf(QueryCommand);
    expect(command.input.ScanIndexForward).toBe(false);
  });

  it.each([false, true])(
    "creates terms from either manager representation with current contact details (%s)",
    async (membershipOnly) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-30T20:00:00.000Z"));
      vi.mocked(ownProfile, { partial: true }).mockResolvedValueOnce({
        profile: {
          firstName: "Fresh",
          lastName: "Contact",
          phone: "+14155550123",
          phoneExtension: "",
          email: "fresh@example.org",
          role: "compliance-supervisor",
          directoryUserId: "",
        },
      });
      send
        .mockResolvedValueOnce({
          Item: {
            siteId: "site-1",
            name: "Site One",
            address: "1 Main St, San Francisco, CA 94102",
            status: "active",
            leadProgramId: "program-1",
            latestComplianceTermsVersionId: "old",
            primaryContactUserId: "contact-1",
            primaryContact: { firstName: "Sam", lastName: "Lee" },
            oversight: {
              managingCityDepartment: "Department of Public Health",
              cityProgramManagerId: "manager-1",
            },
          },
        })
        .mockResolvedValueOnce({
          Items: [
            {
              pk: "SITE#site-1",
              sk: "COMPLIANCE_TERMS#2026-01-01#old",
              termsVersionId: "old",
              requiredChecksPerDay: 2,
              reasons: ["3"],
              effectiveStart: "2026-01-01",
            },
          ],
        })
        .mockResolvedValueOnce({
          ...(membershipOnly
            ? {}
            : { Item: { status: "active", programId: "program-1" } }),
        })
        .mockResolvedValueOnce({
          Item: {
            userId: "contact-1",
            firstName: "Sam",
            lastName: "Lee",
            email: "sam@example.org",
            status: "active",
          },
        });
      if (membershipOnly)
        send.mockResolvedValueOnce({
          Items: [
            { status: "active", userId: "contact-1", membershipId: "m1" },
          ],
        });
      send
        .mockResolvedValueOnce({
          Items: [
            {
              status: "active",
              firstName: "Provider",
              lastName: "Manager",
              email: "provider@example.org",
            },
          ],
        })
        .mockResolvedValueOnce({ Item: { name: "Lead Program" } });
      const response = await call(
        createSiteTerms,
        event(
          {
            reasons: ["2", "6"],
            siteManagerUserId: "contact-1",
            underEnhancedMonitoring: true,
            requiredChecksPerDay: 3,
            effectiveStart: "2026-12-01",
            replaceVersionId: "old",
            expectedLatestVersionId: "old",
            returnToPrevious: membershipOnly,
            periodEnd: "2026-12-01",
          },
          { siteId: "site-1" },
        ),
      );
      expect(response.statusCode).toBe(201);
      expect(send.mock.calls[0][0]).toBeInstanceOf(GetCommand);
      expect(send.mock.calls[0][0].input.ConsistentRead).toBe(true);
      expect(send.mock.calls[1][0]).toBeInstanceOf(QueryCommand);
      expect(send.mock.calls[1][0].input.ConsistentRead).toBe(true);
      const transaction = /** @type {any} */ (
        send.mock.calls
          .map(([c]) => c)
          .find((c) => c instanceof TransactWriteCommand)
      );
      expect(transaction).toBeInstanceOf(TransactWriteCommand);
      if (!transaction) throw new Error("Missing transaction");
      const writes = transaction.input.TransactItems;
      expect(writes).toHaveLength(membershipOnly ? 6 : 5);
      expect(writes[0].Put.Item.reviewRequired).toBe(true);
      expect(writes.at(-1).Update.ExpressionAttributeValues[":end"]).toBe(
        "2026-11-30",
      );
      if (membershipOnly)
        expect(writes[4].Put.Item).toMatchObject({
          effectiveStart: "2026-12-02",
          scheduleVersionId: writes[0].Put.Item.termsVersionId,
          requiredChecksPerDay: 2,
          reasons: ["3"],
        });
      // periodEnd 2026-12-01 → the version expires on 2026-12-02 and joins the
      // sparse GSI3 expiry partition; the superseded version leaves it.
      expect(transaction.input.TransactItems[0].Put.Item).toMatchObject({
        expiresOnExclusive: "2026-12-02",
        gsi3pk: "COMPLIANCE_TERMS#OPEN",
      });
      expect(transaction.input.TransactItems[0].Put.Item.gsi3sk).toMatch(
        /^2026-12-02#site-1#/,
      );
      expect(
        transaction.input.TransactItems.at(-1).Update.UpdateExpression,
      ).toContain("REMOVE gsi3pk, gsi3sk");
      expect(
        transaction.input.TransactItems[0].Put.Item.underEnhancedMonitoring,
      ).toBe(true);
      expect(
        transaction.input.TransactItems[0].Put.Item.letterInputs
          .leadProgramName,
      ).toBe("Lead Program");
      expect(
        transaction.input.TransactItems[0].Put.Item.letterInputs
          .providerManagerNames,
      ).toEqual(["Provider Manager"]);
      expect(
        transaction.input.TransactItems[1].Update.ExpressionAttributeValues[
          ":compliance"
        ].underEnhancedMonitoring,
      ).toBe(true);
      expect(transaction.input.TransactItems[0].Put.Item.effectiveStart).toBe(
        "2026-12-01",
      );
      expect(
        transaction.input.TransactItems[0].Put.Item.letterInputs,
      ).toMatchObject({
        siteManagerId: "contact-1",
        siteManagerName: "Sam Lee",
        generatedByRole: "compliance-supervisor",
        programManagerName: "Fresh Contact",
        programManagerPhone: "+14155550123",
        programManagerEmail: "fresh@example.org",
      });
      expect(transaction.input.TransactItems[1].Update).toMatchObject({
        ConditionExpression: expect.stringContaining(
          "latestComplianceTermsVersionId = :observedLatest",
        ),
        ExpressionAttributeValues: expect.objectContaining({
          ":observedLatest": "old",
        }),
      });
      expect(
        transaction.input.TransactItems.some(
          (/** @type {any} */ item) =>
            item.Put?.Item?.type === "complianceLetterGenerationJob",
        ),
      ).toBe(true);
      expect(
        transaction.input.TransactItems.some(
          (/** @type {any} */ item) =>
            item.Put?.Item?.type === "siteAuditEvent",
        ),
      ).toBe(true);
    },
  );

  it("rejects overlapping future terms", async () => {
    send
      .mockResolvedValueOnce({
        Item: {
          siteId: "site-1",
          name: "Site One",
          address: "1 Main St",
          status: "active",
          leadProgramId: "program-1",
          primaryContactUserId: "contact-1",
          primaryContact: { firstName: "Sam", lastName: "Lee" },
          oversight: {
            managingCityDepartment: "DPH",
            cityProgramManagerId: "manager-1",
          },
        },
      })
      .mockResolvedValueOnce({
        Items: [{ effectiveStart: "2027-01-01", status: "scheduled" }],
      })
      .mockResolvedValueOnce({
        Item: { status: "active", programId: "program-1" },
      })
      .mockResolvedValueOnce({
        Item: {
          userId: "contact-1",
          firstName: "Sam",
          lastName: "Lee",
          email: "sam@example.org",
          status: "active",
        },
      });
    const response = await call(
      createSiteTerms,
      event(
        {
          reasons: ["2"],
          siteManagerUserId: "contact-1",
          requiredChecksPerDay: 2,
          effectiveStart: "2026-11-01",
        },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "terms_overlap",
    });
  });

  it("returns a conflict when the Site's latest version is missing from the terms read", async () => {
    send
      .mockResolvedValueOnce({
        Item: {
          siteId: "site-1",
          name: "Site One",
          address: "1 Main St",
          status: "active",
          leadProgramId: "program-1",
          latestComplianceTermsVersionId: "just-created",
          primaryContactUserId: "contact-1",
          primaryContact: { firstName: "Sam", lastName: "Lee" },
          oversight: {
            managingCityDepartment: "DPH",
            cityProgramManagerId: "manager-1",
          },
        },
      })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({
        Item: { status: "active", programId: "program-1" },
      })
      .mockResolvedValueOnce({
        Item: {
          userId: "contact-1",
          firstName: "Sam",
          lastName: "Lee",
          email: "sam@example.org",
          status: "active",
        },
      });
    const response = await call(
      createSiteTerms,
      event(
        {
          reasons: ["2"],
          siteManagerUserId: "contact-1",
          requiredChecksPerDay: 2,
        },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "terms_write_conflict",
    });
    expect(
      send.mock.calls.some(([c]) => c instanceof TransactWriteCommand),
    ).toBe(false);
  });

  it("requires an expiry when any temporary reason is selected", async () => {
    const response = await call(
      createSiteTerms,
      event(
        {
          reasons: ["1", "2"],
          siteManagerUserId: "contact-1",
          requiredChecksPerDay: 3,
          effectiveStart: "2026-11-01",
        },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "expiry_required",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("allows a new period after an earlier period was closed the same day", async () => {
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Los_Angeles",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    send
      .mockResolvedValueOnce({
        Item: {
          siteId: "site-1",
          name: "Site One",
          address: "1 Main St",
          status: "active",
          leadProgramId: "program-1",
          primaryContactUserId: "contact-1",
          primaryContact: { firstName: "Sam", lastName: "Lee" },
          oversight: {
            managingCityDepartment: "DPH",
            cityProgramManagerId: "manager-1",
          },
        },
      })
      .mockResolvedValueOnce({
        Items: [
          {
            effectiveStart: today,
            expiresOnExclusive: today,
            status: "expired",
          },
        ],
      })
      .mockResolvedValueOnce({
        Item: { status: "active", programId: "program-1" },
      })
      .mockResolvedValueOnce({
        Item: {
          userId: "contact-1",
          firstName: "Sam",
          lastName: "Lee",
          email: "sam@example.org",
          status: "active",
        },
      })
      .mockResolvedValueOnce({});

    const response = await call(
      createSiteTerms,
      event(
        {
          reasons: ["2"],
          siteManagerUserId: "contact-1",
          requiredChecksPerDay: 3,
        },
        { siteId: "site-1" },
      ),
    );

    expect(response.statusCode).toBe(201);
    // Open-ended terms never expire on their own and stay out of GSI3.
    const transaction = /** @type {any} */ (
      send.mock.calls
        .map(([c]) => c)
        .find((c) => c instanceof TransactWriteCommand)
    );
    expect(
      transaction.input.TransactItems[0].Put.Item.expiresOnExclusive,
    ).toBeUndefined();
    expect(transaction.input.TransactItems[0].Put.Item.gsi3pk).toBeUndefined();
  });

  it.each(["", "2026-12-31"])(
    "cancels only the pending schedule and restores the original letter and expiry (%s)",
    async (limit) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-17T20:00:00Z"));
      const old = { termsVersionId: "old", s3Key: "old.pdf" };
      const site = {
        siteId: "site-1",
        status: "active",
        latestComplianceTermsVersionId: "next",
        complianceLetters: { current: { termsVersionId: "next" }, past: [old] },
      };
      const base = {
        siteId: "site-1",
        pk: "SITE#site-1",
        requiredChecksPerDay: 3,
      };
      const active = {
        ...base,
        termsVersionId: "old",
        sk: "old",
        effectiveStart: "2026-12-01",
        expiresOnExclusive: "2026-12-18",
        originalExpiryExclusive: limit,
        periodEnd: "2026-12-17",
      };
      const next = {
        ...base,
        termsVersionId: "next",
        sk: "next",
        effectiveStart: "2026-12-18",
        replaces: "old",
      };
      const child = {
        ...base,
        termsVersionId: "child",
        sk: "child",
        effectiveStart: "2026-12-21",
        scheduleVersionId: "next",
      };
      send
        .mockResolvedValueOnce({ Item: site })
        .mockResolvedValueOnce({ Items: [active, next, child] });
      const result = await call(
        cancelPendingSiteChange,
        event({ expectedLatestVersionId: "next" }, { siteId: "site-1" }),
      );
      expect(result.statusCode).toBe(200);
      const writes = send.mock.calls[2][0].input.TransactItems;
      expect(writes).toHaveLength(5);
      expect(
        writes.slice(0, 2).map((/** @type {any} */ w) => w.Update.Key.sk),
      ).toEqual(["next", "child"]);
      const restored = writes[2].Put.Item;
      expect(restored.termsVersionId).toBe("old");
      expect(restored.expiresOnExclusive).toBe(limit || undefined);
      expect(restored.periodEnd).toBe(limit ? "2026-12-30" : undefined);
      expect(restored.gsi3pk).toBe(limit ? "COMPLIANCE_TERMS#OPEN" : undefined);
      expect(writes[3].Update.ExpressionAttributeValues).toMatchObject({
        ":version": "old",
        ":letters": { current: old, past: [] },
        ":compliance": {
          perimeterChecksRequired: true,
          requiredChecksPerDay: 3,
        },
      });
      expect(writes[4].Put.Item.eventType).toBe("compliance_change_cancelled");

      // The original worker may have been superseded before it produced a PDF.
      send
        .mockResolvedValueOnce({
          Item: { ...site, complianceLetters: undefined },
        })
        .mockResolvedValueOnce({
          Items: [
            { ...active, letterInputs: { siteName: "Example Site" } },
            next,
            child,
          ],
        });
      const recovered = await call(
        cancelPendingSiteChange,
        event({ expectedLatestVersionId: "next" }, { siteId: "site-1" }),
      );
      expect(recovered.statusCode).toBe(200);
      const retry = send.mock.calls.at(-1)?.[0].input.TransactItems;
      const job = retry[2].Put.Item;
      expect(job).toMatchObject({
        type: "complianceLetterGenerationJob",
        termsVersionId: "old",
        termsSk: active.sk,
        status: "pending",
      });
      expect(retry[4].Update.ExpressionAttributeValues).toMatchObject({
        ":job": job.letterJobId,
        ":state": "draft_pending",
      });
      expect(JSON.parse(recovered.body ?? "{}")).toMatchObject({
        jobId: job.letterJobId,
        termsVersionId: "old",
      });
    },
  );
  it("cannot cancel a change after it starts, even if a return remains scheduled", async () => {
    send
      .mockResolvedValueOnce({
        Item: { siteId: "site-1", latestComplianceTermsVersionId: "current" },
      })
      .mockResolvedValueOnce({
        Items: [
          { termsVersionId: "current", effectiveStart: "2020-01-01" },
          {
            termsVersionId: "return",
            scheduleVersionId: "current",
            effectiveStart: "2099-01-01",
          },
        ],
      });
    const result = await call(
      cancelPendingSiteChange,
      event({ expectedLatestVersionId: "current" }, { siteId: "site-1" }),
    );
    expect(result.statusCode).toBe(409);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("ends the active period and clears the current compliance projection", async () => {
    send
      .mockResolvedValueOnce({
        Item: {
          siteId: "site-1",
          status: "active",
          complianceLetters: {
            current: { s3Key: "current.pdf" },
            past: [{ s3Key: "past.pdf" }],
          },
        },
      })
      .mockResolvedValueOnce({
        Items: [
          {
            pk: "SITE#site-1",
            sk: "COMPLIANCE_TERMS#2020-01-01#v1",
            termsVersionId: "v1",
            effectiveStart: "2020-01-01",
            status: "active",
          },
        ],
      })
      .mockResolvedValueOnce({});
    const response = await call(
      endSiteTerms,
      event(undefined, { siteId: "site-1" }),
    );
    expect(response.statusCode).toBe(200);
    const query = send.mock.calls[1][0];
    expect(query).toBeInstanceOf(QueryCommand);
    expect(query.input.ConsistentRead).toBe(true);
    const transaction = send.mock.calls[2][0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(
      transaction.input.TransactItems[1].Update.ExpressionAttributeValues[
        ":letters"
      ],
    ).toEqual({
      current: null,
      past: [{ s3Key: "current.pdf" }, { s3Key: "past.pdf" }],
    });
    expect(
      transaction.input.TransactItems[1].Update.UpdateExpression,
    ).toContain("REMOVE latestComplianceTermsVersionId");
    expect(
      transaction.input.TransactItems[1].Update.ExpressionAttributeValues[
        ":compliance"
      ],
    ).toEqual({
      perimeterChecksRequired: false,
      underEnhancedMonitoring: false,
    });
    expect(
      transaction.input.TransactItems[0].Update.UpdateExpression,
    ).toContain("endedOn = :endDay");
  });

  it("returns a conflict when the active period changes during close", async () => {
    const conflict = new Error("changed");
    conflict.name = "TransactionCanceledException";
    send
      .mockResolvedValueOnce({ Item: { siteId: "site-1", status: "active" } })
      .mockResolvedValueOnce({
        Items: [
          {
            pk: "SITE#site-1",
            sk: "COMPLIANCE_TERMS#2020-01-01#v1",
            termsVersionId: "v1",
            effectiveStart: "2020-01-01",
            status: "active",
          },
        ],
      })
      .mockRejectedValueOnce(conflict);

    const response = await call(
      endSiteTerms,
      event(undefined, { siteId: "site-1" }),
    );

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "terms_close_conflict",
    });
  });
});

describe("resend current letter", () => {
  it("queues the original email and attachment rather than caller-supplied recipients", async () => {
    const letter = {
      s3Key: "saved.pdf",
      effectiveStart: "2026-10-16",
      termsVersionId: "v1",
    };
    const email = {
      to: "site@example.org",
      cc: ["original@example.org"],
      text: "Original text",
    };
    send
      .mockResolvedValueOnce({
        Item: { status: "active", complianceLetters: { current: letter } },
      })
      .mockResolvedValueOnce({
        Item: { email, effectiveStart: "2026-10-16", status: "active" },
      })
      .mockResolvedValueOnce({});
    const response = await call(
      resendSiteLetter,
      event(
        {
          requestId: "00000000-0000-0000-0000-000000000001",
          to: "other@example.org",
        },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(202);
    expect(send.mock.calls[2][0].input.TransactItems[1].Put.Item).toMatchObject(
      { resend: true, letter, email },
    );
  });
  it.each([
    ["next", 202],
    ["old", 409],
    ["", 409],
  ])(
    "requires the reviewed scheduled letter version (%s)",
    async (version, status) => {
      const letter = {
        s3Key: "next.pdf",
        termsVersionId: "next",
        effectiveStart: "2099-01-01",
      };
      send
        .mockResolvedValueOnce({
          Item: {
            status: "active",
            latestComplianceTermsVersionId: "next",
            complianceLetters: { current: letter },
          },
        })
        .mockResolvedValueOnce({
          Item: {
            ...letter,
            status: "scheduled",
            reviewRequired: true,
            email: { to: "site@example.org" },
          },
        })
        .mockResolvedValueOnce({});
      const response = await call(
        resendSiteLetter,
        event(
          {
            termsVersionId: version,
            requestId: "00000000-0000-0000-0000-000000000001",
          },
          { siteId: "site-1" },
        ),
      );
      expect(response.statusCode).toBe(status);
      expect(send).toHaveBeenCalledTimes(status === 202 ? 3 : 2);
    },
  );
  it("rejects resend when the current letter has been cleared", async () => {
    send.mockResolvedValueOnce({
      Item: { status: "active", complianceLetters: { current: null } },
    });
    const response = await call(
      resendSiteLetter,
      event(
        { requestId: "00000000-0000-0000-0000-000000000001" },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("Site Compliance manager assignments", () => {
  it("replaces assignments transactionally", async () => {
    send
      .mockResolvedValueOnce({ Item: { siteId: "site-1", status: "active" } })
      .mockResolvedValueOnce({
        Items: [
          { userId: "manager-1", email: "one@sfgov.org", status: "active" },
          { userId: "manager-2", email: "two@sfgov.org", status: "active" },
        ],
      })
      .mockResolvedValueOnce({
        Items: [
          {
            pk: "SITE#site-1",
            sk: "COMPLIANCE_MANAGER#manager-1",
            managerId: "manager-1",
            status: "active",
          },
        ],
      })
      .mockResolvedValueOnce({});

    const response = await call(
      replaceSiteComplianceManagers,
      event({ managerIds: ["manager-2"] }, { siteId: "site-1" }),
    );
    expect(response.statusCode).toBe(200);
    const transaction = send.mock.calls[3][0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ Put: expect.any(Object) }),
        expect.objectContaining({ Delete: expect.any(Object) }),
      ]),
    );
  });

  it("reactivates a requested inactive assignment", async () => {
    send
      .mockResolvedValueOnce({ Item: { siteId: "site-1", status: "active" } })
      .mockResolvedValueOnce({
        Items: [
          { userId: "manager-1", email: "one@sfgov.org", status: "active" },
        ],
      })
      .mockResolvedValueOnce({
        Items: [
          {
            pk: "SITE#site-1",
            sk: "COMPLIANCE_MANAGER#manager-1",
            managerId: "manager-1",
            status: "inactive",
          },
        ],
      })
      .mockResolvedValueOnce({});

    const response = await call(
      replaceSiteComplianceManagers,
      event({ managerIds: ["manager-1"] }, { siteId: "site-1" }),
    );
    expect(response.statusCode).toBe(200);
    const transaction = send.mock.calls[3][0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          Update: expect.objectContaining({
            Key: {
              pk: "SITE#site-1",
              sk: "COMPLIANCE_MANAGER#manager-1",
            },
            ExpressionAttributeValues: expect.objectContaining({
              ":active": "active",
              ":inactive": "inactive",
            }),
          }),
        }),
      ]),
    );
  });

  it("limits a Site to two Program managers", async () => {
    const response = await call(
      replaceSiteComplianceManagers,
      event(
        { managerIds: ["manager-1", "manager-2", "manager-3"] },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "too_many_compliance_managers",
    });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("Site Program-contact assignments", () => {
  it("assigns a contact and designates the primary contact atomically", async () => {
    send
      .mockResolvedValueOnce({
        Item: {
          siteId: "site-1",
          leadProgramId: "program-1",
          status: "active",
        },
      })
      .mockResolvedValueOnce({
        Item: {
          userId: "user-1",
          firstName: "Sam",
          lastName: "Lee",
          phone: "415-555-0100",
          email: "sam@example.org",
          status: "active",
        },
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    const response = await call(
      assignSiteUser,
      event({ userId: "user-1", primary: true }, { siteId: "site-1" }),
    );
    expect(response.statusCode).toBe(201);
    const transaction = send.mock.calls[3][0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems).toHaveLength(4);
    expect(transaction.input.TransactItems[0].Put.Item).toMatchObject({
      pk: "SITE#site-1",
      sk: "ASSIGNED_USER#user-1",
      programId: "program-1",
    });
    // The reverse pointer that lets person edits find every assigned Site.
    expect(transaction.input.TransactItems[1].Put.Item).toMatchObject({
      pk: "PROGRAM#program-1",
      sk: "USER_SITE#user-1#site-1",
    });
  });

  it("unassigns the last manager and clears the primary contact atomically", async () => {
    send
      .mockResolvedValueOnce({ Item: { primaryContactUserId: "user-1" } })
      .mockResolvedValueOnce({
        Item: { userId: "user-1", programId: "program-1" },
      })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({});
    const response = await call(
      unassignSiteUser,
      event(undefined, { siteId: "site-1", userId: "user-1" }),
    );
    expect(response.statusCode).toBe(200);
    const items = send.mock.calls[3][0].input.TransactItems;
    expect(
      items.some((/** @type {any} */ item) =>
        item.Update?.UpdateExpression.includes(
          "REMOVE primaryContactUserId, primaryContact",
        ),
      ),
    ).toBe(true);
    // The assignment's reverse pointer goes with it.
    expect(
      items.some((/** @type {any} */ item) =>
        String(item.Delete?.Key?.sk ?? "").startsWith("USER_SITE#"),
      ),
    ).toBe(true);
  });
});

describe("Site perimeter text", () => {
  it("returns the Site perimeter and its edit metadata", async () => {
    send.mockResolvedValueOnce({
      Item: {
        perimeter: "Along Mission Street",
        updatedAt: "2026-10-03T12:00:00.000Z",
        perimeterUpdatedAt: "2026-10-03T12:00:00.000Z",
        perimeterUpdatedBy: "admin-1",
      },
    });
    const response = await call(
      getSitePerimeter,
      event(undefined, { siteId: "site-1" }),
    );
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(String(response.body))).toMatchObject({
      perimeter: "Along Mission Street",
      perimeterUpdatedBy: "admin-1",
    });
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetCommand);
  });

  it("updates trimmed text and appends an audit event atomically", async () => {
    send.mockResolvedValueOnce({});
    const response = await call(
      putSitePerimeter,
      event(
        {
          perimeter: "  Both sides of Mission Street.  ",
          expectedUpdatedAt: "2026-10-03T12:00:00.000Z",
        },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(String(response.body)).perimeter).toBe(
      "Both sides of Mission Street.",
    );
    const transaction = send.mock.calls[0][0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems).toHaveLength(2);
    expect(transaction.input.TransactItems[0].Update).toMatchObject({
      ConditionExpression:
        "attribute_exists(pk) AND updatedAt = :expectedUpdatedAt",
    });
    expect(transaction.input.TransactItems[1].Put.Item).toMatchObject({
      type: "siteAuditEvent",
      eventType: "perimeter_text_updated",
      actor: "admin-1",
    });
  });

  it("reports an optimistic-concurrency conflict", async () => {
    const error = new Error("changed");
    error.name = "TransactionCanceledException";
    send.mockRejectedValueOnce(error);
    const response = await call(
      putSitePerimeter,
      event(
        {
          perimeter: "Updated boundary",
          expectedUpdatedAt: "2026-10-03T12:00:00.000Z",
        },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "perimeter_update_conflict",
    });
  });

  it("rejects perimeter text over the field limit", async () => {
    const response = await call(
      putSitePerimeter,
      event(
        {
          perimeter: "x".repeat(4001),
          expectedUpdatedAt: "2026-10-03T12:00:00.000Z",
        },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects blank perimeter text without overwriting the stored value", async () => {
    const response = await call(
      putSitePerimeter,
      event(
        {
          perimeter: "   ",
          expectedUpdatedAt: "2026-10-03T12:00:00.000Z",
        },
        { siteId: "site-1" },
      ),
    );

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "perimeter_required",
    });
    expect(send).not.toHaveBeenCalled();
  });
});

/**
 * @param {unknown} body
 * @param {Record<string, string>} pathParameters
 * @returns {Record<string, unknown>}
 */
function event(body = undefined, pathParameters = {}) {
  return {
    body: body === undefined ? undefined : JSON.stringify(body),
    pathParameters,
    requestContext: {
      authorizer: {
        jwt: {
          claims: {
            "cognito:groups": "compliance-supervisor",
            sub: "admin-1",
            email: "supervisor@sfgov.org",
            given_name: "Robin",
            family_name: "Supervisor",
            phone_number: "415-555-0199",
            "custom:department": "Department of Public Health (DPH)",
          },
        },
      },
    },
  };
}

/**
 * @param {Function} handler
 * @param {any} request
 * @returns {Promise<import("aws-lambda").APIGatewayProxyStructuredResultV2>}
 */
async function call(handler, request) {
  return /** @type {import("aws-lambda").APIGatewayProxyStructuredResultV2} */ (
    await handler(request, {}, () => {})
  );
}

it("rejects ambiguous legacy unassignment before deactivating any membership", async () => {
  send
    .mockResolvedValueOnce({ Item: { siteId: "site-1" } })
    .mockResolvedValueOnce({
      Item: { userId: "u1", email: "shared@example.org", programId: "p1" },
    })
    .mockResolvedValueOnce({
      Items: [
        { membershipId: "explicit", status: "active", userId: "u1" },
        {
          membershipId: "legacy",
          status: "active",
          email: "shared@example.org",
        },
      ],
    })
    .mockResolvedValueOnce({
      Items: [
        { userId: "u1", email: "shared@example.org" },
        { userId: "u2", email: "shared@example.org" },
      ],
    });
  const response = await call(
    unassignSiteUser,
    event(undefined, { siteId: "site-1", userId: "u1" }),
  );
  expect(response.statusCode).toBe(409);
  expect(JSON.parse(String(response.body)).error).toBe(
    "ambiguous_manager_identity",
  );
  expect(send.mock.calls).toHaveLength(4);
});

describe("supervisor deliberate 311 setting", () => {
  it.each([undefined, "false", 0, null])(
    "rejects a non-Boolean setting (%s)",
    async (value) => {
      const { putSiteDeliberate311 } = await import("./admin-site-config.js");
      const response = await call(
        putSiteDeliberate311,
        event({ deliberate311ProductionEnabled: value }, { siteId: "site-1" }),
      );
      expect(response.statusCode).toBe(400);
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("denies Managers before accessing the Site", async () => {
    const { putSiteDeliberate311 } = await import("./admin-site-config.js");
    const request = event(
      { deliberate311ProductionEnabled: false },
      { siteId: "site-1" },
    );
    /** @type {any} */ (request).requestContext.authorizer.jwt.claims[
      "cognito:groups"
    ] = "compliance-manager";
    expect((await call(putSiteDeliberate311, request)).statusCode).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });
  it("atomically audits disablement and checks the loaded Site version", async () => {
    const { putSiteDeliberate311 } = await import("./admin-site-config.js");
    send.mockResolvedValueOnce({
      Item: { siteId: "site-1", updatedAt: "version", status: "active" },
    });
    const response = await call(
      putSiteDeliberate311,
      event(
        { deliberate311ProductionEnabled: false, expectedUpdatedAt: "version" },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(200);
    expect(
      JSON.parse(String(response.body)).site.deliberate311ProductionEnabled,
    ).toBe(false);
    const items = send.mock.calls[1][0].input.TransactItems;
    expect(items[0].Update).toMatchObject({
      ConditionExpression: "attribute_exists(pk) AND updatedAt = :expected",
      ExpressionAttributeValues: { ":expected": "version", ":enabled": false },
    });
    expect(items[1].Put.Item).toMatchObject({
      eventType: "site_deliberate_311_delivery_changed",
      previousEnabled: true,
      enabled: false,
      actor: "admin-1",
    });
  });
  it("rejects stale settings without an audit write", async () => {
    const { putSiteDeliberate311 } = await import("./admin-site-config.js");
    send.mockResolvedValueOnce({
      Item: { siteId: "site-1", updatedAt: "new-version" },
    });
    expect(
      (
        await call(
          putSiteDeliberate311,
          event(
            {
              deliberate311ProductionEnabled: false,
              expectedUpdatedAt: "old-version",
            },
            { siteId: "site-1" },
          ),
        )
      ).statusCode,
    ).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
