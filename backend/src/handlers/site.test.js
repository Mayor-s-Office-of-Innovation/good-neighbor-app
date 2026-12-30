import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { send, geocodeAddress, presignGet } = vi.hoisted(() => ({
  send: vi.fn(),
  geocodeAddress: vi.fn(),
  presignGet: vi.fn(),
}));
vi.mock("../db.js", () => ({ ddb: { send } }));
vi.mock("../s3.js", () => ({ presignGet }));
vi.mock("../integrations/census-geocoder.js", () => ({
  GeocodingError: class GeocodingError extends Error {
    /** @param {string} code */
    constructor(code) {
      super(code);
      this.code = code;
    }
  },
  geocodeAddress,
}));

const { getSite, getSiteAdmin, listProviderSites, updateSiteAdmin } =
  await import("./site.js");

beforeEach(() => {
  send.mockReset().mockResolvedValue({});
  geocodeAddress.mockReset();
  presignGet.mockReset();
  geocodeAddress.mockResolvedValue({
    latitude: 37.75,
    longitude: -122.42,
    matchedAddress: "2 NEW ST, SAN FRANCISCO, CA 94103",
  });
  vi.stubEnv("DYNAMO_TABLE", "gnp-test-app");
  vi.stubEnv("S3_UPLOAD_BUCKET", "test-bucket");
  vi.stubEnv("S3_COMPLIANCE_LETTER_BUCKET", "test-compliance-letters");
  vi.stubEnv("SQS_QUEUE_URL", "test-queue");
});

/**
 * @param {string} siteId
 * @returns {any}
 */
function event(siteId) {
  return /** @type {any} */ ({
    requestContext: {
      authorizer: { jwt: { claims: { "custom:siteId": siteId } } },
    },
  });
}

/**
 * @param {string} siteId
 * @param {"general"|"admin"} accessLevel
 * @returns {any}
 */
function accessEvent(siteId, accessLevel) {
  return /** @type {any} */ ({
    requestContext: {
      authorizer: {
        jwt: { claims: { "custom:siteId": siteId, accessLevel } },
      },
    },
  });
}

/**
 * @param {any} response
 * @returns {any}
 */
function body(response) {
  return JSON.parse(response.body);
}

describe("listProviderSites", () => {
  it("derives the provider from the authenticated site and excludes inactive memberships", async () => {
    send
      .mockResolvedValueOnce({
        Item: {
          siteId: "site-1",
          providerId: "provider-1",
          providerName: "Provider One",
        },
      })
      .mockResolvedValueOnce({
        Items: [
          { siteId: "site-2", siteName: "Second", status: "active" },
          { siteId: "site-1", siteName: "First", status: "active" },
          { siteId: "site-3", siteName: "Inactive", status: "inactive" },
        ],
      })
      .mockResolvedValueOnce({
        Item: { siteId: "site-2", providerId: "provider-1", name: "Second" },
      })
      .mockResolvedValueOnce({
        Item: { siteId: "site-1", providerId: "provider-1", name: "First" },
      });

    const response = await /** @type {any} */ (listProviderSites)(
      event("site-1"),
    );

    expect(response.statusCode).toBe(200);
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetCommand);
    expect(send.mock.calls[0][0].input.Key).toEqual({
      pk: "SITE#site-1",
      sk: "#META",
    });
    expect(send.mock.calls[1][0]).toBeInstanceOf(QueryCommand);
    expect(send.mock.calls[1][0].input.ExpressionAttributeValues).toEqual({
      ":pk": "PROVIDER#provider-1",
      ":prefix": "SITE#",
    });
    expect(send.mock.calls[1][0].input.Limit).toBe(25);
    expect(body(response)).toEqual({
      providerId: "provider-1",
      providerName: "Provider One",
      sites: [
        { siteId: "site-1", name: "First" },
        { siteId: "site-2", name: "Second" },
      ],
      nextCursor: null,
    });
  });

  it("excludes a site whose metadata is inactive despite an active membership", async () => {
    send
      .mockResolvedValueOnce({
        Item: { siteId: "site-1", providerId: "provider-1" },
      })
      .mockResolvedValueOnce({
        Items: [
          { siteId: "site-1", siteName: "First", status: "active" },
          { siteId: "site-2", siteName: "Closed", status: "active" },
        ],
      })
      .mockResolvedValueOnce({
        Item: { siteId: "site-1", providerId: "provider-1", name: "First" },
      })
      .mockResolvedValueOnce({
        Item: {
          siteId: "site-2",
          providerId: "provider-1",
          name: "Closed",
          status: "inactive",
        },
      });

    const response = await /** @type {any} */ (listProviderSites)(
      event("site-1"),
    );

    expect(body(response).sites).toEqual([{ siteId: "site-1", name: "First" }]);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("does not enumerate sites when the current site has no provider", async () => {
    send.mockResolvedValueOnce({ Item: { name: "Standalone" } });

    const response = await /** @type {any} */ (listProviderSites)(
      event("site-1"),
    );

    expect(body(response).sites).toEqual([
      { siteId: "site-1", name: "Standalone" },
    ]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("returns a cursor and reads only one bounded membership page", async () => {
    const lastKey = { pk: "PROVIDER#provider-1", sk: "SITE#site-25" };
    send
      .mockResolvedValueOnce({
        Item: { siteId: "site-1", providerId: "provider-1" },
      })
      .mockResolvedValueOnce({
        Items: [{ siteId: "site-1", status: "active" }],
        LastEvaluatedKey: lastKey,
      })
      .mockResolvedValueOnce({
        Item: { siteId: "site-1", providerId: "provider-1", name: "First" },
      });

    const first = await /** @type {any} */ (listProviderSites)(event("site-1"));
    const cursor = body(first).nextCursor;
    expect(cursor).toBe(Buffer.from("SITE#site-25").toString("base64url"));
    expect(send).toHaveBeenCalledTimes(3);

    send.mockReset().mockResolvedValue({});
    send
      .mockResolvedValueOnce({
        Item: { siteId: "site-1", providerId: "provider-1" },
      })
      .mockResolvedValueOnce({ Items: [] });
    const nextEvent = event("site-1");
    nextEvent.queryStringParameters = { cursor };
    const second = await /** @type {any} */ (listProviderSites)(nextEvent);
    expect(body(second).nextCursor).toBeNull();
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual(lastKey);
  });

  it("rejects a malformed cursor without querying memberships", async () => {
    send.mockResolvedValueOnce({
      Item: { siteId: "site-1", providerId: "provider-1" },
    });
    const request = event("site-1");
    request.queryStringParameters = { cursor: "invalid!" };

    const response = await /** @type {any} */ (listProviderSites)(request);
    expect(response.statusCode).toBe(400);
    expect(body(response)).toEqual({ error: "invalid_cursor" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("limits concurrent site metadata reads to five", async () => {
    let inFlight = 0;
    let peak = 0;
    let currentSiteRead = true;
    send.mockImplementation(async (command) => {
      if (currentSiteRead) {
        currentSiteRead = false;
        return { Item: { siteId: "site-1", providerId: "provider-1" } };
      }
      if (command instanceof QueryCommand) {
        return {
          Items: Array.from({ length: 12 }, (_, index) => ({
            siteId: `site-${index + 1}`,
            status: "active",
          })),
        };
      }
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return {
        Item: {
          siteId: command.input.Key.pk.replace("SITE#", ""),
          providerId: "provider-1",
          name: "Site",
        },
      };
    });

    const response = await /** @type {any} */ (listProviderSites)(
      event("site-1"),
    );
    expect(body(response).sites).toHaveLength(12);
    expect(peak).toBeLessThanOrEqual(5);
    expect(peak).toBeGreaterThan(1);
  });
});

describe("site admin", () => {
  it("keeps admin-only fields out of the general site response", async () => {
    send.mockResolvedValueOnce({
      Item: {
        siteId: "site-1",
        name: "Mission",
        contactPerson: { email: "private@example.org" },
        oversight: { managingCityDepartment: "DPH" },
        complianceLetters: { current: { url: "/letter.pdf" } },
      },
    });
    const response = await /** @type {any} */ (getSite)(event("site-1"));
    expect(body(response).site).toEqual({
      siteId: "site-1",
      name: "Mission",
      featureFlags: {
        autoProof: false,
        duplicateDetection: true,
        mediaCookies: false,
      },
    });
  });

  it("denies general-access devices without reading site data", async () => {
    const response = await /** @type {any} */ (getSiteAdmin)(
      accessEvent("site-1", "general"),
    );
    expect(response.statusCode).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });

  it("returns the admin information to an admin-access device", async () => {
    send.mockResolvedValueOnce({
      Item: {
        siteId: "site-1",
        name: "Mission",
        addressParts: { streetNumber: "1", streetAddress: "Main St" },
        contactPerson: { firstName: "Priya", lastName: "Anand" },
        perimeter: "The block",
      },
    });
    const response = await /** @type {any} */ (getSiteAdmin)(
      accessEvent("site-1", "admin"),
    );
    expect(response.statusCode).toBe(200);
    expect(body(response).site).toMatchObject({
      siteId: "site-1",
      name: "Mission",
      perimeter: "The block",
    });
  });

  it("shows the current directory name after a manager profile edit", async () => {
    send.mockResolvedValueOnce({
      Item: {
        siteId: "site-1",
        oversight: {
          cityProgramManagerId: "manager-1",
          cityProgramManager: "Old Name",
        },
      },
    });
    send.mockResolvedValueOnce({
      Items: [
        {
          userId: "manager-1",
          firstName: "New",
          lastName: "Name",
          email: "private@example.org",
        },
      ],
    });
    const response = await /** @type {any} */ (getSiteAdmin)(
      accessEvent("site-1", "admin"),
    );
    expect(body(response).site.oversight).toEqual({
      cityProgramManagerId: "manager-1",
      cityProgramManager: "New Name",
    });
    expect(String(response.body)).not.toContain("private@example.org");
  });

  it("does not expose an expired perimeter-check period as current", async () => {
    send.mockResolvedValueOnce({
      Item: {
        siteId: "site-1",
        name: "Mission",
        compliance: {
          perimeterChecksRequired: true,
          periodStart: "2000-01-01",
          periodEnd: "2000-01-31",
          requiredChecksPerDay: 3,
        },
      },
    });
    const response = await /** @type {any} */ (getSiteAdmin)(
      accessEvent("site-1", "admin"),
    );
    expect(body(response).site.compliance).toEqual({
      perimeterChecksRequired: false,
      underEnhancedMonitoring: false,
    });
  });

  it("returns a fresh download URL for an uploaded compliance letter", async () => {
    send.mockResolvedValueOnce({
      Item: {
        siteId: "site-1",
        name: "Mission",
        complianceLetters: {
          current: {
            s3Key: "compliance-letters/site-1/current.pdf",
            fileName: "current.pdf",
            termsVersionId: "canonical-current",
            effectiveStart: "2026-02-01",
          },
          past: [],
        },
      },
    });
    send.mockResolvedValueOnce({
      Items: [
        {
          termsVersionId: "canonical-current",
          effectiveStart: "2026-02-01",
          requiredChecksPerDay: 3,
          status: "active",
        },
      ],
    });
    presignGet.mockResolvedValueOnce("https://uploads.example/current");

    const response = await /** @type {any} */ (getSiteAdmin)(
      accessEvent("site-1", "admin"),
    );

    expect(body(response).site.complianceLetters.current.url).toBe(
      "https://uploads.example/current",
    );
    expect(presignGet).toHaveBeenCalledWith({
      bucket: "test-compliance-letters",
      key: "compliance-letters/site-1/current.pdf",
      expiresIn: 300,
    });
  });

  it("validates and updates canonical public contact fields", async () => {
    send.mockResolvedValueOnce({
      Item: { siteId: "site-1", name: "Mission", status: "active" },
    });
    send.mockResolvedValueOnce({});
    const request = accessEvent("site-1", "admin");
    request.body = JSON.stringify({
      section: "publicContact",
      values: {
        firstName: "Priya",
        lastName: "Anand",
        email: "priya@example.org",
        phone: "(415) 555-0148",
      },
    });
    const response = await /** @type {any} */ (updateSiteAdmin)(request);
    expect(response.statusCode).toBe(200);
    expect(send.mock.calls[1][0]).toBeInstanceOf(UpdateCommand);
    expect(
      send.mock.calls[1][0].input.ExpressionAttributeValues[":contact"],
    ).toEqual({
      email: "priya@example.org",
      phone: "415-555-0148",
      phoneExtension: "",
    });
  });

  it.each([
    ["is", "u1", { phone: "(415) 555-0148" }],
    ["is not", "u2", undefined],
  ])(
    "refreshes the Site's contact copy when the edited manager %s its contact",
    async (_name, primaryUserId, expected) => {
      const person = {
        personId: "p1",
        firstName: "Synthetic",
        lastName: "Manager",
        email: "manager@example.test",
        phone: "",
        status: "active",
        revision: "r1",
      };
      send.mockImplementation(async (/** @type {any} */ command) => {
        const { Key, ExpressionAttributeValues } = command.input;
        if (command instanceof GetCommand && Key.sk === "#META")
          return {
            Item: {
              siteId: "site-1",
              status: "active",
              primaryContactUserId: primaryUserId,
              primaryContact: { ...person, phone: "" },
            },
          };
        if (command instanceof GetCommand && Key.sk === "PERSON#p1")
          return { Item: person };
        if (
          command instanceof QueryCommand &&
          ExpressionAttributeValues[":prefix"] === "ASSIGNED_USER#"
        )
          return {
            Items: [
              {
                pk: "SITE#site-1",
                sk: "ASSIGNED_USER#prog-1#u1",
                programId: "prog-1",
                userId: "u1",
                personId: "p1",
                status: "active",
              },
            ],
          };
        return {};
      });
      const request = accessEvent("site-1", "admin");
      request.body = JSON.stringify({
        section: "siteManagerPhone",
        values: { personId: "p1", phone: "(415) 555-0148" },
      });
      const response = await /** @type {any} */ (updateSiteAdmin)(request);
      expect(response.statusCode).toBe(200);
      const tx = /** @type {any} */ (
        send.mock.calls
          .map(([command]) => command)
          .find((command) => command instanceof TransactWriteCommand)
      );
      const siteWrite = tx.input.TransactItems.find(
        (/** @type {any} */ item) =>
          (item.Update ?? item.ConditionCheck)?.Key?.sk === "#META",
      );
      expect(siteWrite.Update?.ExpressionAttributeValues?.[":phone"]).toBe(
        expected?.phone,
      );
    },
  );

  it("refreshes the contact copy when the manager's membership row has no userId", async () => {
    const person = {
      personId: "p1",
      firstName: "Synthetic",
      lastName: "Manager",
      email: "manager@example.test",
      phone: "",
      status: "active",
      revision: "r1",
    };
    send.mockImplementation(async (/** @type {any} */ command) => {
      const { Key, ExpressionAttributeValues } = command.input;
      if (command instanceof GetCommand && Key.sk === "#META")
        return {
          Item: {
            siteId: "site-1",
            status: "active",
            primaryContactUserId: "u1",
            primaryContact: { ...person, phone: "" },
          },
        };
      if (command instanceof GetCommand && Key.sk === "PERSON#p1")
        return { Item: person };
      const prefix = ExpressionAttributeValues?.[":prefix"];
      if (command instanceof QueryCommand && prefix === "MANAGER_MEMBERSHIP#")
        return {
          Items: [
            {
              pk: "SITE#site-1",
              sk: "MANAGER_MEMBERSHIP#m1",
              membershipId: "m1",
              personId: "p1",
              status: "active",
            },
          ],
        };
      if (command instanceof QueryCommand && prefix === "ASSIGNED_USER#")
        return {
          Items: [
            {
              pk: "SITE#site-1",
              sk: "ASSIGNED_USER#prog-1#u1",
              programId: "prog-1",
              userId: "u1",
              personId: "p1",
              status: "active",
            },
          ],
        };
      return {};
    });
    const request = accessEvent("site-1", "admin");
    request.body = JSON.stringify({
      section: "siteManagerPhone",
      values: { personId: "p1", phone: "(415) 555-0148" },
    });
    const response = await /** @type {any} */ (updateSiteAdmin)(request);
    expect(response.statusCode).toBe(200);
    const tx = /** @type {any} */ (
      send.mock.calls
        .map(([command]) => command)
        .find((command) => command instanceof TransactWriteCommand)
    );
    const siteWrite = tx.input.TransactItems.find(
      (/** @type {any} */ item) =>
        (item.Update ?? item.ConditionCheck)?.Key?.sk === "#META",
    );
    expect(siteWrite.Update?.ExpressionAttributeValues?.[":phone"]).toBe(
      "(415) 555-0148",
    );
  });

  it("atomically reindexes and geocodes edited site details", async () => {
    send
      .mockResolvedValueOnce({
        Item: {
          siteId: "site-1",
          name: "Old Name",
          address: "1 Old St, San Francisco, CA 94103",
          providerId: "provider-1",
          providerName: "Provider One",
          providerSiteId: "provider-site-1",
          status: "active",
        },
      })
      .mockResolvedValueOnce({});
    const request = accessEvent("site-1", "admin");
    request.body = JSON.stringify({
      section: "siteDetails",
      values: {
        name: "New Name",
        address: {
          streetNumber: "2",
          streetAddress: "New St",
          secondLine: "",
          city: "San Francisco",
          state: "CA",
          zip: "94103",
        },
      },
    });

    const response = await /** @type {any} */ (updateSiteAdmin)(request);

    expect(response.statusCode).toBe(200);
    expect(geocodeAddress).toHaveBeenCalledWith(
      "2 New St, San Francisco, CA 94103",
    );
    const tx = /** @type {TransactWriteCommand} */ (send.mock.calls[1][0]);
    expect(tx).toBeInstanceOf(TransactWriteCommand);
    expect(tx.input.TransactItems?.[0]?.Update).toMatchObject({
      Key: { pk: "SITE#site-1", sk: "#META" },
      ExpressionAttributeValues: {
        ":name": "New Name",
        ":location": { latitude: 37.75, longitude: -122.42 },
        ":geocodedAddress": "2 NEW ST, SAN FRANCISCO, CA 94103",
      },
    });
    expect(tx.input.TransactItems?.[1]?.Update?.Key).toEqual({
      pk: "PROVIDER#provider-1",
      sk: "SITE#site-1",
    });
    expect(tx.input.TransactItems?.[2]?.Delete?.Key).toEqual({
      pk: "SITE_SEARCH#ACTIVE",
      sk: "old name#site-1",
    });
    expect(tx.input.TransactItems?.[3]?.Put?.Item).toMatchObject({
      pk: "SITE_SEARCH#ACTIVE",
      sk: "new name#site-1",
      siteName: "New Name",
      searchText: "new name provider one",
    });
  });
});

it("exposes only the bound site's proof flag, independently of stored UI flags", async () => {
  vi.stubEnv("AUTO_PROOF_ENABLED", "false");
  vi.stubEnv("AUTO_PROOF_SITE_IDS", "pilot");
  try {
    send.mockResolvedValue({
      Item: { featureFlags: { autoProof: true, duplicateDetection: false } },
    });
    for (const id of ["pilot", "pilot-2"]) {
      const flags = body(await /** @type {any} */ (getSite)(event(id))).site
        .featureFlags;
      expect(flags).toMatchObject({
        autoProof: id === "pilot",
        duplicateDetection: false,
      });
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("duplicate UI display policy", () => {
  it("reads the site rollout flag independently of enabled backend matching", async () => {
    vi.stubEnv("DUPLICATE_DETECTION_ENABLED", "true");
    send.mockResolvedValue({
      Item: { siteId: "site-1", featureFlags: { duplicateDetection: true } },
    });
    expect(
      body(await /** @type {any} */ (getSite)(event("site-1"))).site
        .featureFlags.duplicateDetection,
    ).toBe(true);
  });
  it("defaults on while preserving an explicit false rollback", async () => {
    send
      .mockResolvedValueOnce({ Item: { siteId: "site-1" } })
      .mockResolvedValueOnce({
        Item: {
          siteId: "site-2",
          featureFlags: { duplicateDetection: false },
        },
      })
      .mockResolvedValueOnce({
        Item: {
          siteId: "site-3",
          featureFlags: { duplicateDetection: "true" },
        },
      });
    expect(
      body(await /** @type {any} */ (getSite)(event("site-1"))).site
        .featureFlags.duplicateDetection,
    ).toBe(true);
    expect(
      body(await /** @type {any} */ (getSite)(event("site-2"))).site
        .featureFlags.duplicateDetection,
    ).toBe(false);
    expect(
      body(await /** @type {any} */ (getSite)(event("site-3"))).site
        .featureFlags.duplicateDetection,
    ).toBe(true);
  });
});

it("enables exceptions everywhere unless the current site is excluded", async () => {
  vi.stubEnv("EXCEPTION_MODE", "active");
  try {
    send.mockResolvedValue({
      Item: { featureFlags: { issueExceptions: true } },
    });
    for (const ids of [undefined, "", "site-1,site-2"]) {
      vi.stubEnv("EXCEPTION_SITE_IDS", ids);
      for (const id of ["site-1", "site-2", "site-10"]) {
        const flags = body(await /** @type {any} */ (getSite)(event(id))).site
          .featureFlags;
        expect(flags.issueExceptions === true).toBe(!ids || id !== "site-10");
      }
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
