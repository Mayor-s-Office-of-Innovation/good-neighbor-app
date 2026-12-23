import { checkCodeAttemptLimit } from "./code-attempt-limit.js";
vi.mock("./code-attempt-limit.js", () => ({
  checkCodeAttemptLimit: vi.fn(async () => null),
}));
import { enrollmentCodeVerifier } from "./enrollment-codes.js";
import { mintAccessToken, mintRefreshToken } from "../lib/device-token.js";
import {
  BatchGetCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  send,
  sendManagerSecurityNotification,
  sendProviderManagerSecurityNotification,
} = vi.hoisted(() => ({
  send: vi.fn(),
  sendManagerSecurityNotification: vi.fn(),
  sendProviderManagerSecurityNotification: vi.fn(),
}));
vi.mock("../db.js", () => ({ ddb: { send } }));
vi.mock("../integrations/email.js", () => ({
  sendManagerSecurityNotification,
  sendProviderManagerSecurityNotification,
}));

const { redeemEnrollmentGrant } = await import("./enrollment.js");

beforeEach(() => {
  send.mockReset();
  sendManagerSecurityNotification.mockReset().mockResolvedValue({
    provider: "ses",
    messageId: "security-message-1",
  });
  sendProviderManagerSecurityNotification.mockReset().mockResolvedValue({
    provider: "ses",
    messageId: "provider-security-message-1",
  });
  vi.stubEnv("DYNAMO_TABLE", "gnp-test-app");
  vi.stubEnv("DEVICE_TOKEN_SECRET", "test-device-secret-at-least-32-bytes");
  vi.stubEnv("SETUP_CODE_EMAIL_REPLY_TO", "support@example.org");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Manager enrollment redemption", () => {
  it.each(["link", "code"])(
    "enrolls a Provider Manager with one persisted session and all site choices (%s)",
    async (deliveryMode) => {
      const activeSites = Array.from({ length: 105 }, (_, i) => ({
        pk: "SITE#site-" + String(i + 1).padStart(3, "0"),
        sk: "#META",
        providerId: "provider-1",
        siteId: "site-" + String(i + 1).padStart(3, "0"),
        name: "Site " + (i + 1),
        status: "active",
        siteCredentialGeneration: 2,
      }));
      const token =
        deliveryMode === "code" ? "A1B2C3" : "provider-wide-secret-token";
      const tokenHash = /^[A-Z0-9]{6}$/.test(token)
        ? await enrollmentCodeVerifier(token)
        : await sha256(token);
      send
        .mockResolvedValueOnce({
          Item: {
            pk: `ENROLLMENT_TOKEN#${tokenHash}`,
            sk: "#META",
            grantId: "provider-grant-1",
            grantPk: "PROVIDER#provider-1",
            grantSk: "PROVIDER_MANAGER_GRANT#time#provider-grant-1",
          },
        })
        .mockResolvedValueOnce({
          Item: {
            pk: "PROVIDER#provider-1",
            sk: "PROVIDER_MANAGER_GRANT#time#provider-grant-1",
            scope: "provider",
            grantId: "provider-grant-1",
            providerId: "provider-1",
            membershipId: "membership-1",
            membershipGeneration: 3,
            accessLevel: "manager",
            status: "pending",
            tokenHash,
            deliveryMode,
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
        })
        .mockResolvedValueOnce({
          Item: {
            pk: "PROVIDER#provider-1",
            sk: "#META",
            providerId: "provider-1",
            name: "Provider One",
            status: "active",
          },
        })
        .mockResolvedValueOnce({
          Items: [
            {
              pk: "PROVIDER#provider-1",
              sk: "PROVIDER_MANAGER#manager-1",
              membershipId: "membership-1",
              status: "active",
              generation: 3,
              name: "Alex Rivera",
              email: "alex@example.org",
            },
          ],
        })
        .mockResolvedValueOnce({
          Items: activeSites.slice(0, 50),
          LastEvaluatedKey: { pk: "PROVIDER#provider-1", sk: "SITE#site-050" },
        })
        .mockResolvedValueOnce({
          Items: [
            ...activeSites.slice(50),
            { siteId: "site-old", status: "inactive" },
          ],
        })
        .mockResolvedValueOnce({
          Responses: { "gnp-test-app": activeSites.slice(0, 100) },
        })
        .mockResolvedValueOnce({
          Responses: { "gnp-test-app": activeSites.slice(100) },
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

      const response = await call(
        event(
          deliveryMode === "code"
            ? { code: "a1b-2c3", label: "Alex's tablet" }
            : { grantId: "provider-grant-1", token, label: "Alex's tablet" },
        ),
      );

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(String(response.body));
      expect(body).toMatchObject({
        siteCount: 105,
        provider: { providerId: "provider-1", name: "Provider One" },
      });
      expect(
        body.bindings.map((/** @type {any} */ binding) => binding.siteId),
      ).toEqual(activeSites.map((s) => s.siteId));
      expect(body.bindings[104].bindingId).toMatch(/^pm-/);
      expect(send.mock.calls[3][0]).toBeInstanceOf(QueryCommand);
      expect(send.mock.calls[4][0]).toBeInstanceOf(QueryCommand);
      const transaction = send.mock.calls[8][0];
      expect(transaction).toBeInstanceOf(TransactWriteCommand);
      expect(transaction.input.TransactItems).toHaveLength(12);
      expect(transaction.input.TransactItems).toContainEqual(
        expect.objectContaining({
          Put: expect.objectContaining({
            Item: expect.objectContaining({
              type: "providerManagerEnrollment",
              selectionIndexVersion: 1,
            }),
          }),
        }),
      );
      const siteConditions = transaction.input.TransactItems.filter(
        (/** @type {any} */ item) =>
          item.ConditionCheck?.Key?.pk?.startsWith("SITE#"),
      );
      expect(siteConditions).toHaveLength(1);
      expect(siteConditions[0].ConditionCheck.ConditionExpression).toContain(
        "siteCredentialGeneration = :siteGeneration",
      );
      expect(
        siteConditions.map(
          (/** @type {any} */ item) =>
            item.ConditionCheck.ExpressionAttributeValues[":siteGeneration"],
        ),
      ).toEqual([2]);
      expect(
        transaction.input.TransactItems.filter(
          (/** @type {any} */ item) =>
            item.Put?.Item?.authorityScope === "provider",
        ),
      ).toHaveLength(2);
      expect(sendProviderManagerSecurityNotification).toHaveBeenCalledWith({
        to: "alex@example.org",
        managerName: "Alex Rivera",
        providerName: "Provider One",
        siteCount: 105,
        deviceLabel: "Alex's tablet",
        clientDescription: "unknown browser on unknown device",
        enrolledAt: expect.any(String),
        revocationContact: "support@example.org",
      });
    },
  );

  it.each(["link", "code"])(
    "atomically consumes one grant and creates a fresh binding on an existing physical identity (%s)",
    async (deliveryMode) => {
      const token =
        deliveryMode === "code" ? "A1B2C3" : "one-time-secret-token";
      const tokenHash = /^[A-Z0-9]{6}$/.test(token)
        ? await enrollmentCodeVerifier(token)
        : await sha256(token);
      send
        .mockResolvedValueOnce({
          Item: {
            pk: `ENROLLMENT_TOKEN#${tokenHash}`,
            sk: "#META",
            grantId: "grant-1",
            grantPk: "SITE#site-1",
            grantSk: "MANAGER_GRANT#time#grant-1",
          },
        })
        .mockResolvedValueOnce({
          Item: {
            pk: "SITE#site-1",
            sk: "MANAGER_GRANT#time#grant-1",
            grantId: "grant-1",
            siteId: "site-1",
            membershipId: "membership-1",
            accessLevel: "manager",
            status: "pending",
            tokenHash,
            deliveryMode,
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
        })
        .mockResolvedValueOnce({
          Item: {
            siteId: "site-1",
            name: "Site One",
            status: "active",
            siteCredentialGeneration: 4,
          },
        })
        .mockResolvedValueOnce({
          Item: {
            pk: "SITE#site-1",
            sk: "MANAGER_MEMBERSHIP#membership-1",
            status: "active",
            generation: 2,
            name: "Alex Rivera",
            email: "alex@example.org",
          },
        })
        .mockResolvedValueOnce({
          Item: {
            pk: "PHYSICAL_DEVICE#physical_device_1",
            sk: "#META",
            physicalDeviceId: "physical_device_1",
            status: "active",
            label: "Previously suspended tablet",
            lastSuspendedBindingId: "suspended-binding-1",
          },
        })
        // Proof of possession reads the live DEVICE# row and its Site.
        .mockResolvedValueOnce({
          Item: {
            pk: "SITE#site-0",
            sk: "DEVICE#existing-binding-1",
            physicalDeviceId: "physical_device_1",
            status: "active",
            tokenGeneration: 1,
          },
        })
        .mockResolvedValueOnce({
          Item: { pk: "SITE#site-0", sk: "#META", status: "active" },
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

      const proof = await mintAccessToken({
        siteId: "site-0",
        deviceId: "existing-binding-1",
        tokenGeneration: 1,
        accessLevel: "manager",
      });
      const infoLog = vi.spyOn(console, "info").mockImplementation(() => {});
      const response = await call(
        event(
          {
            grantId: "grant-1",
            ...(deliveryMode === "code" ? { code: "a1b-2c3" } : { token }),
            physicalDeviceId: "physical_device_1",
            label: "Alex's tablet",
          },
          {
            authorization: `Bearer ${proof.token}`,
            "user-agent":
              "Mozilla/5.0 (iPhone) Version/18.0 Mobile Safari/604.1",
          },
        ),
      );
      expect(response.statusCode).toBe(201);
      expect(
        JSON.stringify(
          infoLog.mock.calls.filter(([line]) =>
            String(line).includes("EnrollmentRedeemed"),
          ),
        ),
      ).not.toContain("physical_device_1");
      const body = JSON.parse(String(response.body));
      expect(body).toMatchObject({
        physicalDeviceId: "physical_device_1",
        accessLevel: "manager",
        expiresIn: 15 * 60,
        refreshExpiresIn: 30 * 24 * 60 * 60,
      });
      expect(body.token).toBeTruthy();
      expect(body.refreshToken).toBeTruthy();
      expect(new Date(body.absoluteExpiresAt).getTime()).toBeGreaterThan(
        Date.now() + 364 * 24 * 60 * 60 * 1000,
      );
      expect(send.mock.calls[0][0]).toBeInstanceOf(GetCommand);
      expect(send.mock.calls[5][0].input.Key).toEqual({
        pk: "SITE#site-0",
        sk: "DEVICE#existing-binding-1",
      });
      const transaction = send.mock.calls[7][0];
      expect(transaction).toBeInstanceOf(TransactWriteCommand);
      expect(transaction.input.TransactItems).toHaveLength(9);
      expect(transaction.input.TransactItems[2].Delete.Key).toEqual({
        pk: "SITE#site-1",
        sk: "MANAGER_GRANT_CURRENT#membership-1",
      });
      expect(transaction.input.TransactItems[4].Update.Key).toEqual({
        pk: "PHYSICAL_DEVICE#physical_device_1",
        sk: "#META",
      });
      const binding = transaction.input.TransactItems[5].Put.Item;
      expect(binding).toMatchObject({
        type: "deviceBinding",
        physicalDeviceId: "physical_device_1",
        siteId: "site-1",
        accessLevel: "manager",
        membershipGeneration: 2,
        siteCredentialGeneration: 4,
        inactivityLimitDays: 60,
      });
      expect(binding.bindingId).not.toBe("suspended-binding-1");
      const compatibility = transaction.input.TransactItems[6].Put.Item;
      expect(compatibility).toMatchObject({
        type: "device",
        accessLevel: "manager",
      });
      expect(transaction.input.TransactItems[7].Put.Item).toMatchObject({
        type: "physicalDeviceBindingPointer",
        physicalDeviceId: "physical_device_1",
        bindingId: binding.bindingId,
        siteId: "site-1",
        status: "active",
      });
      expect(JSON.stringify(transaction.input)).not.toContain(token);
      expect(sendManagerSecurityNotification).toHaveBeenCalledWith({
        to: "alex@example.org",
        managerName: "Alex Rivera",
        siteName: "Site One",
        deviceLabel: "Alex's tablet",
        clientDescription: "Safari on iOS/iPadOS",
        enrolledAt: expect.any(String),
        revocationContact: "support@example.org",
      });
      expect(send.mock.calls[8][0]).toBeInstanceOf(UpdateCommand);
      expect(
        send.mock.calls[8][0].input.ExpressionAttributeValues,
      ).toMatchObject({
        ":status": "accepted",
        ":provider": "ses",
        ":messageId": "security-message-1",
        ":redeemed": "redeemed",
      });
    },
  );

  it.each([
    ["redeemed", "2099-01-01T00:00:00.000Z", 409, "enrollment_already_used"],
    ["pending", "2000-01-01T00:00:00.000Z", 410, "enrollment_expired"],
    ["cancelled", "2099-01-01T00:00:00.000Z", 410, "enrollment_cancelled"],
  ])(
    "explains a verified %s invitation without writing",
    async (status, expiresAt, expectedStatus, error) => {
      const token = "private-token";
      send
        .mockResolvedValueOnce({
          Item: { grantId: "grant-1", grantPk: "SITE#s", grantSk: "GRANT#g" },
        })
        .mockResolvedValueOnce({
          Item: {
            grantId: "grant-1",
            tokenHash: await sha256(token),
            accessLevel: "manager",
            status,
            expiresAt,
          },
        });
      const response = await call(event({ grantId: "grant-1", token }));
      expect(response.statusCode).toBe(expectedStatus);
      expect(JSON.parse(String(response.body)).error).toBe(error);
      expect(send).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain(
        token,
      );
    },
  );

  it("does not allow a manual code to be embedded as a clickable token", async () => {
    const token = "A1B2C3";
    send
      .mockResolvedValueOnce({
        Item: { grantId: "grant-1", grantPk: "SITE#s", grantSk: "GRANT#g" },
      })
      .mockResolvedValueOnce({
        Item: {
          grantId: "grant-1",
          tokenHash: await sha256(token),
          accessLevel: "manager",
          deliveryMode: "code",
          status: "pending",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      });
    const response = await call(event({ grantId: "grant-1", token }));
    expect(response.statusCode).toBe(401);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("rejects malformed manual codes without a database lookup", async () => {
    const response = await call(event({ code: "12345" }));
    expect(response.statusCode).toBe(401);
    expect(send).not.toHaveBeenCalled();
  });
  it("returns the same public failure for an unknown token", async () => {
    send.mockResolvedValueOnce({});
    const response = await call(
      event({ grantId: "unknown", token: "unknown-token" }),
    );
    expect(response.statusCode).toBe(401);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "invalid_enrollment_grant",
    });
  });

  it("keeps a successful Manager enrollment valid when notification delivery fails", async () => {
    const token = "notification-failure-token";
    const tokenHash = /^[A-Z0-9]{6}$/.test(token)
      ? await enrollmentCodeVerifier(token)
      : await sha256(token);
    sendManagerSecurityNotification.mockRejectedValueOnce(
      new Error("SES unavailable"),
    );
    send
      .mockResolvedValueOnce({
        Item: {
          pk: `ENROLLMENT_TOKEN#${tokenHash}`,
          sk: "#META",
          grantId: "grant-2",
          grantPk: "SITE#site-1",
          grantSk: "MANAGER_GRANT#time#grant-2",
        },
      })
      .mockResolvedValueOnce({
        Item: {
          pk: "SITE#site-1",
          sk: "MANAGER_GRANT#time#grant-2",
          grantId: "grant-2",
          siteId: "site-1",
          membershipId: "membership-1",
          accessLevel: "manager",
          status: "pending",
          tokenHash,
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      })
      .mockResolvedValueOnce({
        Item: { siteId: "site-1", name: "Site One", status: "active" },
      })
      .mockResolvedValueOnce({
        Item: {
          pk: "SITE#site-1",
          sk: "MANAGER_MEMBERSHIP#membership-1",
          status: "active",
          generation: 1,
          name: "Alex Rivera",
          email: "alex@example.org",
        },
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    const response = await call(event({ grantId: "grant-2", token }));

    expect(response.statusCode).toBe(201);
    expect(JSON.parse(String(response.body))).toMatchObject({
      accessLevel: "manager",
      site: { siteId: "site-1" },
    });
    expect(send.mock.calls[6][0].input.ExpressionAttributeValues).toMatchObject(
      {
        ":status": "failed",
        ":redeemed": "redeemed",
      },
    );
    expect(console.error).toHaveBeenCalledWith(
      JSON.stringify({
        marker: "ManagerSecurityNotification",
        status: "failed",
        provider: "ses",
        siteId: "site-1",
      }),
    );
  });

  it("fails closed when a concurrent redemption wins", async () => {
    const token = "one-time-secret-token";
    const tokenHash = /^[A-Z0-9]{6}$/.test(token)
      ? await enrollmentCodeVerifier(token)
      : await sha256(token);
    const conflict = new Error("already redeemed");
    conflict.name = "TransactionCanceledException";
    send
      .mockResolvedValueOnce({
        Item: {
          pk: `ENROLLMENT_TOKEN#${tokenHash}`,
          sk: "#META",
          grantId: "grant-1",
          grantPk: "SITE#site-1",
          grantSk: "MANAGER_GRANT#time#grant-1",
        },
      })
      .mockResolvedValueOnce({
        Item: {
          pk: "SITE#site-1",
          sk: "MANAGER_GRANT#time#grant-1",
          grantId: "grant-1",
          siteId: "site-1",
          membershipId: "membership-1",
          accessLevel: "manager",
          status: "pending",
          tokenHash,
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      })
      .mockResolvedValueOnce({ Item: { siteId: "site-1", name: "Site One" } })
      .mockResolvedValueOnce({
        Item: {
          pk: "SITE#site-1",
          sk: "MANAGER_MEMBERSHIP#membership-1",
          status: "active",
          generation: 1,
        },
      })
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(conflict);
    const response = await call(event({ grantId: "grant-1", token }));
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "enrollment_conflict",
    });
  });

  it.each(["link", "code"])(
    "redeems a staff grant with either credential (%s)",
    async (method) => {
      const token = "staff-one-time-secret";
      const tokenHash = /^[A-Z0-9]{6}$/.test(token)
        ? await enrollmentCodeVerifier(token)
        : await sha256(token);
      const codeHash = await enrollmentCodeVerifier("ABC234");
      const lookupHash = method === "code" ? codeHash : tokenHash;
      send
        .mockResolvedValueOnce({
          Item: {
            pk: `ENROLLMENT_TOKEN#${lookupHash}`,
            sk: "#META",
            grantId: "staff-grant-1",
            grantPk: "SITE#site-1",
            grantSk: "STAFF_GRANT#time#staff-grant-1",
          },
        })
        .mockResolvedValueOnce({
          Item: {
            pk: "SITE#site-1",
            sk: "STAFF_GRANT#time#staff-grant-1",
            grantId: "staff-grant-1",
            siteId: "site-1",
            accessLevel: "general",
            label: "Night team tablet",
            issuedByBindingId: "manager-1",
            issuerMembershipId: "membership-1",
            issuerMembershipGeneration: 2,
            status: "pending",
            tokenHash,
            codeHash,
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
        })
        .mockResolvedValueOnce({
          Item: {
            siteId: "site-1",
            name: "Site One",
            status: "active",
            siteCredentialGeneration: 4,
          },
        })
        .mockResolvedValueOnce({
          Item: {
            pk: "SITE#site-1",
            sk: "DEVICE_BINDING#manager-1",
            status: "active",
            accessLevel: "manager",
            siteCredentialGeneration: 4,
          },
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({
          Item: {
            pk: "SITE#site-1",
            sk: "MANAGER_MEMBERSHIP#membership-1",
            status: "active",
            generation: 2,
          },
        })
        .mockResolvedValueOnce({});

      const response = await call(
        event({
          grantId: "staff-grant-1",
          ...(method === "code" ? { code: "ABC234" } : { token }),
          physicalDeviceId: "physical_device_2",
        }),
      );
      expect(response.statusCode).toBe(201);
      expect(JSON.parse(String(response.body))).toMatchObject({
        physicalDeviceId: "physical_device_2",
        accessLevel: "general",
      });
      const transaction = send.mock.calls[6][0];
      expect(transaction.input.TransactItems).toHaveLength(10);
      expect(
        transaction.input.TransactItems[0].Update.ExpressionAttributeValues[
          ":tokenHash"
        ],
      ).toBe(tokenHash);
      const retired = transaction.input.TransactItems.at(-1).Update;
      expect(retired.Key.pk).toBe(
        `ENROLLMENT_TOKEN#${method === "code" ? tokenHash : codeHash}`,
      );
      expect(retired.ExpressionAttributeValues[":status"]).toBe("redeemed");
      expect(
        retired.ExpressionAttributeValues[":retention"] -
          Math.floor(
            Date.parse(retired.ExpressionAttributeValues[":at"]) / 1000,
          ),
      ).toBe(30 * 86400);
      expect(transaction.input.TransactItems[5].Put.Item).toMatchObject({
        accessLevel: "general",
        label: "Night team tablet",
      });
      // Redemption no longer requires a singleton marker, so other pending
      // grants from this issuer cannot block this enrollment.
      expect(JSON.stringify(transaction.input)).not.toContain(
        "ACTIVE_STAFF_GRANT",
      );
    },
  );
});

/**
 * @param {Record<string, unknown>} body
 * @param {Record<string, string>} [headers]
 * @returns {Record<string, unknown>}
 */
function event(body, headers = {}) {
  return { body: JSON.stringify(body), requestContext: {}, headers };
}

/**
 * @param {any} request
 * @returns {Promise<import("aws-lambda").APIGatewayProxyStructuredResultV2>}
 */
async function call(request) {
  return /** @type {import("aws-lambda").APIGatewayProxyStructuredResultV2} */ (
    await redeemEnrollmentGrant(request, /** @type {any} */ ({}), () => {})
  );
}

/**
 * @param {string} value
 * @returns {Promise<string>}
 */
async function sha256(value) {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(value).digest("hex");
}

it("stops throttled code guesses before any lookup", async () => {
  const limited = {
    statusCode: 429,
    body: JSON.stringify({ error: "code_attempts_limited" }),
  };
  vi.mocked(checkCodeAttemptLimit).mockResolvedValueOnce(limited);
  expect(await call(event({ code: "a1b-2c3" }))).toEqual(limited);
  expect(send).not.toHaveBeenCalled();
});
it("does not look up codes when the rate-limit store fails", async () => {
  const error = new Error("rate store unavailable");
  vi.mocked(checkCodeAttemptLimit).mockRejectedValueOnce(error);
  await expect(call(event({ code: "a1b-2c3" }))).rejects.toBe(error);
  expect(send).not.toHaveBeenCalled();
});

it("rejects a pre-revocation grant after siteCredentialGeneration advances", async () => {
  const token = "stale-site-gen-token";
  const tokenHash = await sha256(token);
  send
    .mockResolvedValueOnce({
      Item: {
        grantId: "mgr-grant-stale",
        grantPk: "SITE#site-1",
        grantSk: "MANAGER_GRANT#2026-01-01#mgr-grant-stale",
      },
    })
    .mockResolvedValueOnce({
      Item: {
        pk: "SITE#site-1",
        sk: "MANAGER_GRANT#2026-01-01#mgr-grant-stale",
        grantId: "mgr-grant-stale",
        siteId: "site-1",
        accessLevel: "manager",
        membershipId: "membership-1",
        membershipGeneration: 1,
        siteCredentialGeneration: 2,
        status: "pending",
        tokenHash,
        deliveryMode: "link",
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    })
    .mockResolvedValueOnce({
      Item: {
        siteId: "site-1",
        name: "Site One",
        status: "active",
        siteCredentialGeneration: 3,
      },
    })
    .mockResolvedValueOnce({
      Item: {
        pk: "SITE#site-1",
        sk: "MANAGER_MEMBERSHIP#membership-1",
        status: "active",
        generation: 1,
      },
    })
    .mockResolvedValueOnce({});

  const response = await call(event({ grantId: "mgr-grant-stale", token }));
  expect(response.statusCode).toBe(403);
  expect(JSON.parse(String(response.body))).toEqual({
    error: "enrollment_access_unavailable",
  });
});

/**
 * Mock the reads for a manager grant that names an existing physical device.
 * @param {string} token
 * @param {Array<Record<string, any>>} [proofReads] extra reads the proof makes
 */
async function existingDeviceGrant(token, proofReads = []) {
  const tokenHash = await sha256(token);
  send.mockResolvedValue({});
  send
    .mockResolvedValueOnce({
      Item: {
        grantId: "mgr-grant-hijack",
        grantPk: "SITE#site-1",
        grantSk: "MANAGER_GRANT#2026-01-01#mgr-grant-hijack",
      },
    })
    .mockResolvedValueOnce({
      Item: {
        pk: "SITE#site-1",
        sk: "MANAGER_GRANT#2026-01-01#mgr-grant-hijack",
        grantId: "mgr-grant-hijack",
        siteId: "site-1",
        accessLevel: "manager",
        membershipId: "membership-1",
        status: "pending",
        tokenHash,
        deliveryMode: "link",
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    })
    .mockResolvedValueOnce({
      Item: { siteId: "site-1", name: "Site One", status: "active" },
    })
    .mockResolvedValueOnce({
      Item: {
        pk: "SITE#site-1",
        sk: "MANAGER_MEMBERSHIP#membership-1",
        status: "active",
        generation: 1,
      },
    })
    .mockResolvedValueOnce({
      Item: {
        pk: "PHYSICAL_DEVICE#victim_device_1",
        sk: "#META",
        physicalDeviceId: "victim_device_1",
        status: "active",
      },
    });
  for (const read of proofReads) send.mockResolvedValueOnce(read);
}

/** The physical devices the enrollment transaction wrote to. */
function physicalWrites() {
  const transaction = send.mock.calls
    .map(([command]) => command)
    .find((command) => command instanceof TransactWriteCommand);
  if (!transaction) throw new Error("expected an enrollment transaction");
  const items = transaction.input.TransactItems ?? [];
  const keyOf = (/** @type {any} */ item) =>
    item.Put?.Item?.pk ?? item.Update?.Key?.pk ?? "";
  // The identity row and the binding pointer: which devices were written to.
  return [
    ...new Set(
      items.map(keyOf).filter((pk) => pk.startsWith("PHYSICAL_DEVICE#")),
    ),
  ];
}

it("enrolls a new device when an existing physicalDeviceId comes without proof", async () => {
  await existingDeviceGrant("hijack-attempt-token");
  const infoLog = vi.spyOn(console, "info").mockImplementation(() => {});
  const response = await call(
    event({
      grantId: "mgr-grant-hijack",
      token: "hijack-attempt-token",
      physicalDeviceId: "victim_device_1",
    }),
  );
  expect(response.statusCode).toBe(201);
  const body = JSON.parse(String(response.body));
  // A fresh identity, so the caller can't list or select the victim's bindings.
  expect(body.physicalDeviceId).toMatch(/^[0-9a-f-]{36}$/);
  expect(body.physicalDeviceId).not.toBe("victim_device_1");
  expect(physicalWrites()).toEqual([
    `PHYSICAL_DEVICE#${body.physicalDeviceId}`,
  ]);
  const logged = JSON.stringify(infoLog.mock.calls);
  expect(logged).toContain("EnrollmentPhysicalDeviceReplaced");
  expect(logged).not.toContain("victim_device_1");
});

it("enrolls a provider manager on a new device when an existing id comes without proof", async () => {
  const token = "provider-hijack-token";
  const tokenHash = await sha256(token);
  send.mockImplementation(async (/** @type {any} */ command) => {
    const { Key, ExpressionAttributeValues: values } = command.input ?? {};
    if (command instanceof TransactWriteCommand) return {};
    if (Key?.pk === `ENROLLMENT_TOKEN#${tokenHash}`)
      return {
        Item: {
          ...Key,
          grantId: "provider-grant-9",
          grantPk: "PROVIDER#provider-1",
          grantSk: "PROVIDER_MANAGER_GRANT#time#provider-grant-9",
        },
      };
    if (Key?.sk === "PROVIDER_MANAGER_GRANT#time#provider-grant-9")
      return {
        Item: {
          ...Key,
          scope: "provider",
          grantId: "provider-grant-9",
          providerId: "provider-1",
          membershipId: "membership-1",
          membershipGeneration: 3,
          accessLevel: "manager",
          status: "pending",
          tokenHash,
          deliveryMode: "link",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      };
    if (Key?.pk === "PROVIDER#provider-1" && Key.sk === "#META")
      return { Item: { ...Key, name: "Provider One", status: "active" } };
    if (Key?.pk === "PHYSICAL_DEVICE#victim_device_1")
      return {
        Item: { ...Key, physicalDeviceId: "victim_device_1", status: "active" },
      };
    if (values?.[":prefix"] === "PROVIDER_MANAGER#")
      return {
        Items: [
          {
            pk: "PROVIDER#provider-1",
            sk: "PROVIDER_MANAGER#manager-1",
            membershipId: "membership-1",
            status: "active",
            generation: 3,
            email: "alex@example.org",
          },
        ],
      };
    if (command instanceof BatchGetCommand)
      return {
        Responses: {
          "gnp-test-app": [
            {
              siteId: "site-1",
              name: "Site One",
              status: "active",
              providerId: "provider-1",
            },
          ],
        },
      };
    if (values?.[":prefix"] === "SITE#")
      return {
        Items: [{ siteId: "site-1", siteName: "Site One", status: "active" }],
      };
    return {};
  });
  vi.spyOn(console, "info").mockImplementation(() => {});
  const response = await call(
    event({
      grantId: "provider-grant-9",
      token,
      physicalDeviceId: "victim_device_1",
    }),
  );
  expect(response.statusCode).toBe(201);
  const body = JSON.parse(String(response.body));
  expect(body.physicalDeviceId).not.toBe("victim_device_1");
  expect(physicalWrites()).toEqual([
    `PHYSICAL_DEVICE#${body.physicalDeviceId}`,
  ]);
});

it("treats a refresh token that was rotated away as no proof", async () => {
  const stale = await mintRefreshToken({
    siteId: "site-0",
    deviceId: "victim-binding-1",
    tokenGeneration: 3,
    accessLevel: "manager",
  });
  // The live row moved on: same generation, but a newer refresh-token id.
  await existingDeviceGrant("rotated-refresh-token", [
    {
      Item: {
        pk: "SITE#site-0",
        sk: "DEVICE#victim-binding-1",
        physicalDeviceId: "victim_device_1",
        status: "active",
        tokenGeneration: 3,
        refreshJti: "a-newer-jti",
      },
    },
    { Item: { pk: "SITE#site-0", sk: "#META", status: "active" } },
  ]);
  vi.spyOn(console, "info").mockImplementation(() => {});
  const response = await call(
    event({
      grantId: "mgr-grant-hijack",
      token: "rotated-refresh-token",
      physicalDeviceId: "victim_device_1",
      proofRefreshToken: stale.token,
    }),
  );
  expect(response.statusCode).toBe(201);
  const body = JSON.parse(String(response.body));
  expect(body.physicalDeviceId).not.toBe("victim_device_1");
  expect(physicalWrites()).toEqual([
    `PHYSICAL_DEVICE#${body.physicalDeviceId}`,
  ]);
});

it.each([
  ["a deactivated provider manager", "inactive", 3, false],
  ["a provider manager whose membership moved on", "active", 4, false],
  ["an active provider manager", "active", 3, true],
])(
  "checks the binding lifecycle for %s's proof token",
  async (_, membershipStatus, membershipGeneration, keepsIdentity) => {
    const proof = await mintAccessToken({
      siteId: "site-0",
      deviceId: "pm-binding",
      tokenGeneration: 2,
      accessLevel: "manager",
    });
    await existingDeviceGrant("lifecycle-token", [
      // Proof reads: the live DEVICE# row and its Site.
      {
        Item: {
          pk: "SITE#site-0",
          sk: "DEVICE#pm-binding",
          siteId: "site-0",
          physicalDeviceId: "victim_device_1",
          status: "active",
          tokenGeneration: 2,
          accessLevel: "manager",
          authorityScope: "provider",
          providerId: "provider-1",
          providerMembershipId: "pm-1",
          providerMembershipGeneration: 3,
        },
      },
      {
        Item: {
          pk: "SITE#site-0",
          sk: "#META",
          status: "active",
          providerId: "provider-1",
        },
      },
      // bindingLifecycleValid: the provider, then its manager memberships.
      { Item: { pk: "PROVIDER#provider-1", sk: "#META", status: "active" } },
      {
        Items: [
          {
            pk: "PROVIDER#provider-1",
            sk: "PROVIDER_MANAGER#m",
            membershipId: "pm-1",
            status: membershipStatus,
            generation: membershipGeneration,
          },
        ],
      },
    ]);
    vi.spyOn(console, "info").mockImplementation(() => {});
    const response = await call(
      event(
        {
          grantId: "mgr-grant-hijack",
          token: "lifecycle-token",
          physicalDeviceId: "victim_device_1",
        },
        { authorization: `Bearer ${proof.token}` },
      ),
    );
    expect(response.statusCode).toBe(201);
    const { physicalDeviceId } = JSON.parse(String(response.body));
    // A removed manager's token proves nothing: the device gets a fresh id.
    expect(physicalDeviceId === "victim_device_1").toBe(keepsIdentity);
  },
);

it("accepts the current refresh token as proof and keeps the device identity", async () => {
  const current = await mintRefreshToken({
    siteId: "site-0",
    deviceId: "victim-binding-1",
    tokenGeneration: 3,
    accessLevel: "manager",
  });
  await existingDeviceGrant("current-refresh-token", [
    {
      Item: {
        pk: "SITE#site-0",
        sk: "DEVICE#victim-binding-1",
        physicalDeviceId: "victim_device_1",
        status: "active",
        tokenGeneration: 3,
        refreshJti: current.jti,
      },
    },
    { Item: { pk: "SITE#site-0", sk: "#META", status: "active" } },
  ]);
  vi.spyOn(console, "info").mockImplementation(() => {});
  const response = await call(
    event({
      grantId: "mgr-grant-hijack",
      token: "current-refresh-token",
      physicalDeviceId: "victim_device_1",
      proofRefreshToken: current.token,
    }),
  );
  expect(response.statusCode).toBe(201);
  expect(JSON.parse(String(response.body)).physicalDeviceId).toBe(
    "victim_device_1",
  );
  expect(physicalWrites()).toEqual(["PHYSICAL_DEVICE#victim_device_1"]);
});
