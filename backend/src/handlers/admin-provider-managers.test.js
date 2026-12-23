vi.mock("./enrollment-codes.js", async (importOriginal) => ({
  ...(await importOriginal()),
  generateEnrollmentCode: vi.fn(async () => "0AB123"),
}));
import {
  BatchGetCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { send, sendProviderManagerEnrollmentEmail } = vi.hoisted(() => ({
  send: vi.fn(),
  sendProviderManagerEnrollmentEmail: vi.fn(),
}));
vi.mock("../db.js", () => ({ ddb: { send } }));
vi.mock("../integrations/email.js", () => ({
  sendProviderManagerEnrollmentEmail,
}));

const {
  createProviderManager,
  createProviderManagerGrant,
  listProviderManagers,
  revokeProviderManagerEnrollment,
} = await import("./admin-provider-managers.js");

beforeEach(() => {
  send.mockReset();
  sendProviderManagerEnrollmentEmail.mockReset().mockResolvedValue({
    provider: "ses",
    messageId: "message-1",
  });
  vi.stubEnv("SETUP_CODE_VERIFIER_SECRET", "test-setup-secret");
  vi.stubEnv("DYNAMO_TABLE", "gnp-test-app");
  vi.stubEnv("PROVIDER_APP_URL", "https://goodneighborsf.org/");
});

describe("Provider Manager administration", () => {
  it("allows compliance managers to create a provider manager without issuing a grant", async () => {
    const request = (extra = {}) =>
      event(
        {
          firstName: "Jordan",
          lastName: "Sample",
          email: "jordan@example.org",
          phone: "4155550199",
          ...extra,
        },
        { providerId: "provider-1" },
        "compliance-manager",
      );
    send
      .mockResolvedValueOnce({ Item: { providerId: "provider-1" } })
      .mockResolvedValue({});
    const result = await call(createProviderManager, request());
    expect(result.statusCode).toBe(201);
    expect(JSON.parse(String(result.body)).manager.email).toBe(
      "jordan@example.org",
    );
    expect(sendProviderManagerEnrollmentEmail).not.toHaveBeenCalled();
  });
  it("rejects non-admin callers before reading provider data", async () => {
    const response = await call(
      listProviderManagers,
      event(undefined, { providerId: "provider-1" }, "site-staff"),
    );

    expect(response.statusCode).toBe(403);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "forbidden",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("issues a grant across every page for more than 21 sites", async () => {
    send.mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        if (command.input.Key?.sk === "#META") {
          return { Item: { providerId: "provider-1", name: "Provider One" } };
        }
        return {};
      }
      if (command instanceof QueryCommand) {
        const prefix = command.input.ExpressionAttributeValues?.[":prefix"];
        if (prefix === "PROVIDER_MANAGER#") {
          return {
            Items: [
              {
                membershipId: "membership-1",
                status: "active",
                generation: 1,
                name: "Alex Rivera",
                email: "alex@example.org",
              },
            ],
          };
        }
        if (prefix === "SITE#" && !command.input.ExclusiveStartKey) {
          return {
            Items: Array.from({ length: 20 }, (_, index) => ({
              siteId: `site-${index + 1}`,
              status: "active",
            })),
            LastEvaluatedKey: {
              pk: "PROVIDER#provider-1",
              sk: "SITE#site-20",
            },
          };
        }
        if (prefix === "SITE#") {
          return {
            Items: [
              { siteId: "site-21", status: "active" },
              { siteId: "site-22", status: "active" },
            ],
          };
        }
      }
      if (
        command instanceof TransactWriteCommand ||
        command.constructor.name === "UpdateCommand"
      )
        return {};
      throw new Error(`Unexpected command ${command.constructor.name}`);
    });

    const response = await call(
      createProviderManagerGrant,
      event(
        { membershipId: "membership-1" },
        { providerId: "provider-1" },
        "compliance-supervisor",
      ),
    );

    expect(response.statusCode).toBe(201);
    expect(JSON.parse(String(response.body)).grant.siteCount).toBe(22);
    const siteQueries = send.mock.calls
      .map(([command]) => command)
      .filter(
        (command) =>
          command instanceof QueryCommand &&
          command.input.ExpressionAttributeValues?.[":prefix"] === "SITE#",
      );
    expect(siteQueries).toHaveLength(2);
    expect(siteQueries[1].input.ExclusiveStartKey).toBeTruthy();
  });

  it("does not replace an unexpired link while delivery may be in flight", async () => {
    send
      .mockResolvedValueOnce({
        Item: { providerId: "provider-1", name: "Provider One" },
      })
      .mockResolvedValueOnce({
        Items: [
          {
            membershipId: "membership-1",
            status: "active",
            generation: 1,
            name: "Alex Rivera",
            email: "alex@example.org",
          },
        ],
      })
      .mockResolvedValueOnce({
        Items: [{ siteId: "site-1", status: "active" }],
      })
      .mockResolvedValueOnce({
        Item: { grantId: "grant-current", expiresAt: "2099-01-01T00:00:00Z" },
      });

    const response = await call(
      createProviderManagerGrant,
      event(
        { membershipId: "membership-1" },
        { providerId: "provider-1" },
        "compliance-supervisor",
      ),
    );

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "provider_manager_grant_already_active",
    });
    expect(sendProviderManagerEnrollmentEmail).not.toHaveBeenCalled();
  });

  it.each(["link", "code", "screen"])(
    "records delivery evidence without requiring the grant to remain pending (%s)",
    async (deliveryMode) => {
      send
        .mockResolvedValueOnce({
          Item: { providerId: "provider-1", name: "Provider One" },
        })
        .mockResolvedValueOnce({
          Items: [
            {
              membershipId: "membership-1",
              status: "active",
              generation: 1,
              name: "Alex Rivera",
              email: "alex@example.org",
            },
          ],
        })
        .mockResolvedValueOnce({
          Items: [{ siteId: "site-1", status: "active" }],
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

      const response = await call(
        createProviderManagerGrant,
        event(
          {
            membershipId: "membership-1",
            deliveryMode: deliveryMode === "screen" ? "code" : deliveryMode,
            ...(deliveryMode === "screen" ? { deliveryChannel: "screen" } : {}),
          },
          { providerId: "provider-1" },
          deliveryMode === "screen"
            ? "compliance-supervisor"
            : "compliance-manager",
        ),
      );

      expect(response.statusCode).toBe(201);
      if (deliveryMode === "screen") {
        const body = JSON.parse(String(response.body));
        expect(body.enrollmentCode).toMatch(/^[A-Z0-9]{6}$/);
        expect(body.grant).toMatchObject({
          deliveryMode: "code",
          deliveryChannel: "screen",
          status: "pending",
          deliveryStatus: "issued",
        });
        expect(response.headers?.["cache-control"]).toBe("no-store");
        expect(sendProviderManagerEnrollmentEmail).not.toHaveBeenCalled();
        const writes = send.mock.calls.find(
          ([c]) => c instanceof TransactWriteCommand,
        )?.[0].input;
        expect(JSON.stringify(writes)).not.toContain(body.enrollmentCode);
        expect(
          Date.parse(body.grant.expiresAt) - Date.parse(body.grant.createdAt),
        ).toBe(24 * 60 * 60 * 1000);
        return;
      }
      const message = sendProviderManagerEnrollmentEmail.mock.calls[0][0];
      if (deliveryMode === "code") {
        expect(message.enrollmentCode).toMatch(/^[A-Z0-9]{6}$/);
        expect(new URL(message.enrollmentUrl).hash).toBe("#login=1");
        expect(JSON.stringify(response)).not.toContain(message.enrollmentCode);
        const writes = send.mock.calls.filter(
          ([c]) => c instanceof TransactWriteCommand,
        )[0][0].input.TransactItems;
        expect(JSON.stringify(writes)).not.toContain(
          message.enrollmentCode.replaceAll("-", ""),
        );
      } else {
        expect(message.enrollmentCode).toBeUndefined();
        expect(message.enrollmentUrl).toContain("enrollment_token=");
      }

      const grant = JSON.parse(String(response.body)).grant;
      expect(Date.parse(grant.expiresAt) - Date.parse(grant.createdAt)).toBe(
        24 * 60 * 60 * 1000,
      );
      const deliveryUpdate = send.mock.calls[5][0];
      expect(deliveryUpdate.constructor.name).toBe("UpdateCommand");
      expect(deliveryUpdate.input.ConditionExpression).toBe(
        "attribute_exists(pk)",
      );
    },
  );

  it("paginates managers and derives enrollment state from live rows", async () => {
    send.mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        return { Item: { providerId: "provider-1", name: "Provider One" } };
      }
      if (command instanceof QueryCommand) {
        const prefix = command.input.ExpressionAttributeValues?.[":prefix"];
        if (prefix === "PROVIDER_MANAGER#") {
          return command.input.ExclusiveStartKey
            ? {
                Items: [
                  {
                    membershipId: "membership-2",
                    status: "active",
                    name: "Manager Two",
                  },
                ],
              }
            : {
                Items: [
                  {
                    membershipId: "membership-1",
                    status: "active",
                    name: "Manager One",
                  },
                ],
                LastEvaluatedKey: {
                  pk: "PROVIDER#provider-1",
                  sk: "PROVIDER_MANAGER#membership-1",
                },
              };
        }
        if (prefix === "SITE#") return { Items: [] };
        if (prefix === "PROVIDER_MANAGER_ENROLLMENT#") {
          return {
            Items: [
              {
                enrollmentId: "enrollment-1",
                membershipId: "membership-1",
                physicalDeviceId: "physical-1",
                status: "active",
                siteCount: 1,
                siteBindings: [{ siteId: "site-1", bindingId: "binding-1" }],
              },
            ],
          };
        }
      }
      if (command instanceof BatchGetCommand) {
        return {
          Responses: {
            "gnp-test-app": [
              {
                pk: "PHYSICAL_DEVICE#physical-1",
                sk: "#META",
                status: "revoked",
              },
              {
                pk: "SITE#site-1",
                sk: "DEVICE_BINDING#binding-1",
                status: "active",
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected command ${command.constructor.name}`);
    });

    const response = await call(
      listProviderManagers,
      event(undefined, { providerId: "provider-1" }, "compliance-manager"),
    );
    const body = JSON.parse(String(response.body));
    expect(body.managers).toHaveLength(2);
    expect(body.managers[0].activeDeviceCount).toBe(0);
    expect(body.enrollments[0]).toMatchObject({
      enrollmentId: "enrollment-1",
      status: "revoked",
      activeSiteCount: 0,
    });
  });

  it.each([false, true])(
    "skips coverage for 100 stale enrollments (current enrollment present: %s)",
    async (includeCurrent) => {
      const managers = [
        { membershipId: "inactive", status: "inactive", generation: 1 },
        { membershipId: "renewed", status: "active", generation: 2 },
      ];
      const enrollments = Array.from({ length: 100 }, (_, i) => ({
        enrollmentId: "old-" + i,
        physicalDeviceId: "old-" + i,
        status: "active",
        membershipId: i % 2 ? "inactive" : "renewed",
        membershipGeneration: 1,
      }));
      if (includeCurrent)
        enrollments.push({
          enrollmentId: "new",
          physicalDeviceId: "new",
          status: "active",
          membershipId: "renewed",
          membershipGeneration: 2,
        });
      const sites = Array.from({ length: 105 }, (_, i) => ({
        pk: "SITE#" + i,
        sk: "#META",
        siteId: String(i),
        providerId: "provider-1",
        status: "active",
      }));
      let keyCount = 0;
      send.mockImplementation(async (command) => {
        if (command instanceof GetCommand)
          return { Item: { status: "active" } };
        if (command instanceof QueryCommand) {
          const prefix = command.input.ExpressionAttributeValues?.[":prefix"];
          if (prefix === "PROVIDER_MANAGER#") return { Items: managers };
          if (prefix === "PROVIDER_MANAGER_ENROLLMENT#")
            return { Items: enrollments };
          if (prefix === "SITE#") return { Items: sites };
        }
        if (command instanceof BatchGetCommand) {
          const batch = command.input.RequestItems?.["gnp-test-app"].Keys ?? [];
          keyCount += batch.length;
          return {
            Responses: {
              "gnp-test-app": sites.filter((site) =>
                batch.some((k) => k.pk === site.pk && k.sk === site.sk),
              ),
            },
          };
        }
        throw new Error("Unexpected command");
      });
      const response = await call(
        listProviderManagers,
        event(undefined, { providerId: "provider-1" }, "compliance-manager"),
      );
      const body = JSON.parse(String(response.body));
      expect(body.enrollments.slice(0, 100)).toEqual(
        enrollments.slice(0, 100).map((row) =>
          expect.objectContaining({
            enrollmentId: row.enrollmentId,
            status: "revoked",
            activeSiteCount: 0,
            cleanupPending: true,
          }),
        ),
      );
      expect(keyCount).toBe(includeCurrent ? 105 + 1 + 3 * 105 : 0);
      expect(
        body.managers.map((/** @type {any} */ m) => m.activeDeviceCount),
      ).toEqual([0, 0]);
    },
  );

  it("blocks access before waiting for the legacy selection backfill without reading any directory", async () => {
    const root = {
      pk: "PROVIDER#p",
      sk: "PROVIDER_MANAGER_ENROLLMENT#e",
      enrollmentId: "e",
      status: "active",
      physicalDeviceId: "phone",
      membershipId: "member",
    };
    send.mockResolvedValueOnce({ Item: root }).mockResolvedValueOnce({});
    const response = await call(
      revokeProviderManagerEnrollment,
      event(
        undefined,
        { providerId: "p", enrollmentId: "e" },
        "compliance-manager",
      ),
    );
    expect(response.statusCode).toBe(409);
    expect(send).toHaveBeenCalledTimes(2);
    const update = send.mock.calls[1][0].input.TransactItems[0].Update;
    expect(update.ExpressionAttributeValues).toMatchObject({
      ":revoked": "revoked",
      ":pending": true,
    });
  });

  it("reads only the device and enrollment partitions and batches just the selected Sites", async () => {
    const { enrollmentBindings, providerBindingId } = await import(
      "../lib/provider-enrollment.js"
    );
    send.mockImplementation(async (command) => {
      if (command instanceof QueryCommand) {
        const pk = command.input.ExpressionAttributeValues?.[":pk"];
        if (pk === "PHYSICAL_DEVICE#phone") return { Items: [] };
        if (pk === "PROVIDER_MANAGER_ENROLLMENT#e")
          return command.input.ExclusiveStartKey
            ? { Items: [{ siteId: "second" }] }
            : {
                Items: [{ siteId: "moved" }],
                LastEvaluatedKey: { pk, sk: "SITE#moved" },
              };
      }
      if (command instanceof BatchGetCommand)
        return { Responses: { "gnp-test-app": [] } };
      throw new Error("unexpected directory or table read");
    });
    await enrollmentBindings("p", {
      enrollmentId: "e",
      physicalDeviceId: "phone",
      selectionIndexVersion: 1,
      siteBindings: [{ siteId: "initial", bindingId: "original" }],
    });
    expect(send).toHaveBeenCalledTimes(4);
    expect(
      send.mock.calls[3][0].input.RequestItems["gnp-test-app"].Keys,
    ).toEqual([
      {
        pk: "SITE#moved",
        sk: "DEVICE_BINDING#" + providerBindingId("e", "moved"),
      },
      {
        pk: "SITE#second",
        sk: "DEVICE_BINDING#" + providerBindingId("e", "second"),
      },
      { pk: "SITE#initial", sk: "DEVICE_BINDING#original" },
    ]);
  });

  it("revokes later selections in bounded batches, excluding prior revocations and unrelated bindings", async () => {
    const enrollment = {
      pk: "PROVIDER#provider-1",
      sk: "PROVIDER_MANAGER_ENROLLMENT#enrollment-1",
      enrollmentId: "enrollment-1",
      membershipId: "membership-1",
      membershipGeneration: 1,
      physicalDeviceId: "physical-1",
      status: "active",
      selectionIndexVersion: 1,
      siteBindings: [{ siteId: "site-0", bindingId: "binding-0" }],
    };
    const rows = Array.from({ length: 36 }, (_, i) => ({
      siteId: "site-" + i,
      bindingId: "binding-" + i,
      authorityScope: "provider",
      providerId: "provider-1",
      providerMembershipId: "membership-1",
      providerMembershipGeneration: 1,
      physicalDeviceId: "physical-1",
      providerEnrollmentId: i === 35 ? "other" : "enrollment-1",
      status: i === 0 ? "revoked" : "active",
    }));
    send
      .mockResolvedValueOnce({ Item: enrollment })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Items: rows.slice(1, 21),
        LastEvaluatedKey: {
          pk: "PHYSICAL_DEVICE#physical-1",
          sk: "BINDING#binding-20",
        },
      })
      .mockResolvedValueOnce({ Items: [] }) // enrollment selection index
      .mockResolvedValueOnce({ Items: rows.slice(21) })
      .mockResolvedValueOnce({ Responses: { "gnp-test-app": rows } })
      .mockImplementation(async (command) =>
        command instanceof BatchGetCommand
          ? {
              Responses: {
                "gnp-test-app":
                  command.input.RequestItems?.["gnp-test-app"].Keys,
              },
            }
          : {},
      );
    const response = await call(
      revokeProviderManagerEnrollment,
      event(
        undefined,
        { providerId: "provider-1", enrollmentId: "enrollment-1" },
        "compliance-manager",
      ),
    );
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(String(response.body)).revokedBindingCount).toBe(34);
    const commands = send.mock.calls.map(([c]) => c);
    expect(commands[1].input.TransactItems[0].Update.Key.sk).toBe(
      enrollment.sk,
    );
    expect(commands[3].input.ExpressionAttributeValues[":pk"]).toBe(
      "PROVIDER_MANAGER_ENROLLMENT#enrollment-1",
    );
    expect(commands[5].input.RequestItems["gnp-test-app"].Keys).toHaveLength(
      36,
    );
    const batches = commands
      .slice(6)
      .filter((c) => c instanceof TransactWriteCommand)
      .map((c) => c.input.TransactItems ?? []);
    expect(batches.map((b) => b.length)).toEqual([100, 4]);
    expect(
      batches.map(
        (batch) => batch[0].Update?.ExpressionAttributeValues?.[":pending"],
      ),
    ).toEqual([true, false]);
    const keys = batches.flat().map((item) => item.Update?.Key?.sk);
    expect(keys).toContain("BINDING#binding-34");
    expect(keys).not.toContain("BINDING#binding-35");
    expect(keys).not.toContain("BINDING#binding-0");
  });
});

/**
 * @param {unknown} body
 * @param {Record<string, string>} pathParameters
 * @param {string} group
 */
function event(body, pathParameters, group) {
  return {
    body: body === undefined ? undefined : JSON.stringify(body),
    pathParameters,
    requestContext: {
      authorizer: {
        jwt: { claims: { "cognito:groups": group, sub: "admin-1" } },
      },
    },
  };
}

/** @param {Function} handler @param {any} request */
async function call(handler, request) {
  return /** @type {import("aws-lambda").APIGatewayProxyStructuredResultV2} */ (
    await handler(request, {}, () => {})
  );
}
