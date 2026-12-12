import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

const {
  createManagerMembership,
  deactivateManagerMembership,
  listManagerMemberships,
  updateManagerMembership,
} = await import("./admin-manager-memberships.js");

beforeEach(() => {
  send.mockReset();
  vi.stubEnv("DYNAMO_TABLE", "gnp-test-app");
  vi.stubEnv("SETUP_CODE_VERIFIER_SECRET", "test-verifier-secret");
});

describe("Site Manager memberships", () => {
  it("lists only active memberships", async () => {
    send
      .mockResolvedValueOnce({
        Items: [
          { membershipId: "active-1", status: "active" },
          { membershipId: "inactive-1", status: "inactive" },
        ],
      })
      .mockResolvedValueOnce({
        Items: [
          { membershipId: "active-1", status: "active" },
          { membershipId: "active-1", status: "revoked" },
        ],
      });
    const response = await call(
      listManagerMemberships,
      event(undefined, { siteId: "site-1" }),
    );
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(String(response.body)).memberships).toEqual([
      {
        membershipId: "active-1",
        status: "active",
        activeBindingCount: 1,
      },
    ]);
    expect(send.mock.calls[0][0]).toBeInstanceOf(QueryCommand);
  });

  it("creates one single-Site Manager membership with a uniqueness marker", async () => {
    send
      .mockResolvedValueOnce({
        Item: {
          siteId: "site-1",
          status: "active",
          leadProgramId: "program-1",
        },
      })
      .mockResolvedValueOnce({
        Item: {
          userId: "user-1",
          status: "active",
          firstName: "Alex",
          lastName: "Rivera",
          email: "alex@example.org",
          siteAssignmentCount: 0,
        },
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    const response = await call(
      createManagerMembership,
      event(
        {
          name: "  Alex Rivera  ",
          email: " ALEX@example.org ",
          programId: "program-1",
          userId: "user-1",
        },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(201);
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetCommand);
    const transaction = send.mock.calls[3][0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems).toHaveLength(9);
    expect(
      transaction.input.TransactItems.some((/** @type {any} */ item) =>
        String(item.Put?.Item?.sk ?? "").startsWith("USER_SITE#"),
      ),
    ).toBe(true);
    const membership = transaction.input.TransactItems[4].Put.Item;
    expect(membership).toMatchObject({
      siteId: "site-1",
      name: "Alex Rivera",
      email: "alex@example.org",
      role: "manager",
      status: "active",
      generation: 1,
      programId: "program-1",
      userId: "user-1",
    });
    expect(transaction.input.TransactItems[5].Put.Item.sk).toMatch(
      /^MANAGER_EMAIL#[a-f0-9]{64}$/,
    );
    expect(transaction.input.TransactItems[6].Put.Item).toMatchObject({
      type: "managerMembershipDirectory",
      membershipId: membership.membershipId,
      siteId: "site-1",
      status: "active",
    });
    expect(transaction.input.TransactItems[7].Put.Item).toMatchObject({
      eventType: "manager_membership_created",
      actor: "admin-1",
    });
  });

  it("assigned manager creates one single-Site Manager membership with a uniqueness marker", async () => {
    send
      .mockResolvedValueOnce({
        Item: { userId: "cm", status: "active", cognitoSubject: "admin-1" },
      })
      .mockResolvedValueOnce({ Item: { status: "active" } });
    send
      .mockResolvedValueOnce({
        Item: {
          siteId: "site-1",
          status: "active",
          leadProgramId: "program-1",
        },
      })
      .mockResolvedValueOnce({
        Item: {
          userId: "user-1",
          status: "active",
          firstName: "Alex",
          lastName: "Rivera",
          email: "alex@example.org",
          siteAssignmentCount: 0,
        },
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    const response = await call(
      createManagerMembership,
      event(
        {
          name: "  Alex Rivera  ",
          email: " ALEX@example.org ",
          programId: "program-1",
          userId: "user-1",
        },
        { siteId: "site-1" },
        "compliance-manager",
      ),
    );
    expect(response.statusCode).toBe(201);
    expect(send.mock.calls[2][0]).toBeInstanceOf(GetCommand);
    const transaction = send.mock.calls[5][0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems).toHaveLength(9);
    expect(
      transaction.input.TransactItems.some((/** @type {any} */ item) =>
        String(item.Put?.Item?.sk ?? "").startsWith("USER_SITE#"),
      ),
    ).toBe(true);
    const membership = transaction.input.TransactItems[4].Put.Item;
    expect(membership).toMatchObject({
      siteId: "site-1",
      name: "Alex Rivera",
      email: "alex@example.org",
      role: "manager",
      status: "active",
      generation: 1,
      programId: "program-1",
      userId: "user-1",
    });
    expect(transaction.input.TransactItems[5].Put.Item.sk).toMatch(
      /^MANAGER_EMAIL#[a-f0-9]{64}$/,
    );
    expect(transaction.input.TransactItems[6].Put.Item).toMatchObject({
      type: "managerMembershipDirectory",
      membershipId: membership.membershipId,
      siteId: "site-1",
      status: "active",
    });
    expect(transaction.input.TransactItems[7].Put.Item).toMatchObject({
      eventType: "manager_membership_created",
      actor: "admin-1",
    });
  });

  it("adds another manager without replacing memberships or changing the primary contact", async () => {
    send
      .mockResolvedValueOnce({
        Item: {
          siteId: "site-1",
          status: "active",
          leadProgramId: "program-1",
          primaryContactUserId: "first",
        },
      })
      .mockResolvedValueOnce({
        Item: {
          status: "active",
          firstName: "Second",
          lastName: "Manager",
          email: "second@example.org",
          siteAssignmentCount: 0,
        },
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    const response = await call(
      createManagerMembership,
      event(
        {
          programId: "program-1",
          userId: "second",
          name: "Second Manager",
          email: "second@example.org",
        },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(201);
    const items = send.mock.calls[3][0].input.TransactItems;
    expect(JSON.stringify(items)).toContain("primaryContact");
    expect(JSON.stringify(items)).not.toContain("ASSIGNED_USER#first");
    expect(items.some((/** @type {any} */ item) => item.Delete)).toBe(false);
    expect(items[0].Put.Item.sk).toBe("ASSIGNED_USER#second");
  });

  it("removes one linked manager and only that manager's bindings, preserving primary contact", async () => {
    send
      .mockResolvedValueOnce({
        Item: {
          pk: "SITE#site-1",
          sk: "MANAGER_MEMBERSHIP#second",
          membershipId: "second",
          programId: "program-1",
          userId: "user-2",
          emailHash: "hash-2",
          status: "active",
        },
      })
      .mockResolvedValueOnce({
        Items: [
          {
            pk: "SITE#site-1",
            sk: "DEVICE_BINDING#one",
            bindingId: "one",
            membershipId: "first",
            accessLevel: "manager",
            status: "active",
          },
          {
            pk: "SITE#site-1",
            sk: "DEVICE_BINDING#two",
            bindingId: "two",
            membershipId: "second",
            accessLevel: "manager",
            status: "active",
          },
        ],
      })
      .mockResolvedValueOnce({
        Item: { status: "active", siteAssignmentCount: 2 },
      })
      .mockResolvedValueOnce({
        Item: { programId: "program-1", userId: "user-2" },
      })
      .mockResolvedValueOnce({});
    const response = await call(
      deactivateManagerMembership,
      event(undefined, { siteId: "site-1", membershipId: "second" }),
    );
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(String(response.body)).revokedBindingCount).toBe(1);
    const items = send.mock.calls[4][0].input.TransactItems;
    expect(items[0].Delete.Key.sk).toBe("ASSIGNED_USER#user-2");
    expect(items[1].Delete.Key.sk).toBe("USER_SITE#user-2#site-1");
    expect(items[2].Update.ExpressionAttributeValues[":next"]).toBe(1);
    expect(JSON.stringify(items)).not.toContain("DEVICE_BINDING#one");
    expect(JSON.stringify(items)).toContain("primaryContact");
  });

  it("rejects duplicate active email membership", async () => {
    const conflict = new Error("duplicate");
    conflict.name = "TransactionCanceledException";
    send
      .mockResolvedValueOnce({ Item: { siteId: "site-1", status: "active" } })
      .mockRejectedValueOnce(conflict);
    const response = await call(
      createManagerMembership,
      event(
        { name: "Alex Rivera", email: "alex@example.org" },
        { siteId: "site-1" },
      ),
    );
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "manager_membership_exists",
    });
  });

  it("updates manager contact details without revoking the membership", async () => {
    send
      .mockResolvedValueOnce({
        Item: {
          pk: "SITE#site-1",
          sk: "MANAGER_MEMBERSHIP#membership-1",
          membershipId: "membership-1",
          name: "Alex Rivera",
          email: "alex@example.org",
          emailHash:
            "fda0a603d14a78130eb49b6289a5f71dd651e5c41dc310e45d7febaab92ca9b1",
          status: "active",
        },
      })
      .mockResolvedValueOnce({});
    const response = await call(
      updateManagerMembership,
      event(
        { name: "Alexis Rivera", email: "alexis@example.org" },
        { siteId: "site-1", membershipId: "membership-1" },
      ),
    );
    expect(response.statusCode).toBe(200);
    const transaction = send.mock.calls[1][0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems).toHaveLength(7);
    expect(
      transaction.input.TransactItems[6].Update.ExpressionAttributeValues[
        ":contact"
      ],
    ).toMatchObject({ name: "Alexis Rivera", email: "alexis@example.org" });
    expect(
      transaction.input.TransactItems[0].Update.UpdateExpression,
    ).toContain("#name = :name");
    expect(transaction.input.TransactItems[1].Delete.Key).toEqual({
      pk: "SITE#site-1",
      sk: "MANAGER_EMAIL#fda0a603d14a78130eb49b6289a5f71dd651e5c41dc310e45d7febaab92ca9b1",
    });
    expect(transaction.input.TransactItems[5].Put.Item.eventType).toBe(
      "manager_membership_updated",
    );
  });

  it("lets managers edit a display name without transferring access", async () => {
    send
      .mockResolvedValueOnce({
        Item: { userId: "cm1", status: "active", cognitoSubject: "admin-1" },
      })
      .mockResolvedValueOnce({ Item: { status: "active" } });
    send
      .mockResolvedValueOnce({
        Item: {
          pk: "SITE#site-1",
          sk: "MANAGER_MEMBERSHIP#membership-1",
          membershipId: "membership-1",
          name: "Alex Rivera",
          email: "alex@example.org",
          emailHash:
            "8b1de59d49eacae6572a3e7eb8bea992e692d1f606e0a99288d196e1c011188c",
          status: "active",
        },
      })
      .mockResolvedValueOnce({});
    const response = await call(
      updateManagerMembership,
      event(
        { name: "Alexis Rivera", email: "alex@example.org" },
        { siteId: "site-1", membershipId: "membership-1" },
        "compliance-manager",
      ),
    );
    expect(response.statusCode).toBe(200);
    expect(send.mock.calls[3][0].input.TransactItems).toHaveLength(3);
  });

  it("does not let managers transfer a membership to another email", async () => {
    send
      .mockResolvedValueOnce({
        Item: { userId: "cm1", status: "active", cognitoSubject: "admin-1" },
      })
      .mockResolvedValueOnce({ Item: { status: "active" } });
    send.mockResolvedValueOnce({
      Item: {
        membershipId: "membership-1",
        name: "Alex Rivera",
        email: "alex@example.org",
        status: "active",
      },
    });
    const response = await call(
      updateManagerMembership,
      event(
        { name: "Alex Rivera", email: "other@example.org" },
        { siteId: "site-1", membershipId: "membership-1" },
        "compliance-manager",
      ),
    );
    expect(response.statusCode).toBe(403);
    expect(JSON.parse(String(response.body))).toEqual({
      error: "supervisor_required",
    });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("deactivates membership, advances its generation, and removes email uniqueness", async () => {
    send
      .mockResolvedValueOnce({
        Item: {
          pk: "SITE#site-1",
          sk: "MANAGER_MEMBERSHIP#membership-1",
          membershipId: "membership-1",
          emailHash: "email-hash",
          status: "active",
        },
      })
      .mockResolvedValueOnce({
        Items: [
          {
            pk: "SITE#site-1",
            sk: "DEVICE_BINDING#binding-1",
            bindingId: "binding-1",
            physicalDeviceId: "physical-1",
            siteId: "site-1",
            membershipId: "membership-1",
            accessLevel: "manager",
            status: "active",
            tokenGeneration: 3,
          },
        ],
      })
      .mockResolvedValueOnce({});
    const response = await call(
      deactivateManagerMembership,
      event(undefined, { siteId: "site-1", membershipId: "membership-1" }),
    );
    expect(response.statusCode).toBe(200);
    const transaction = send.mock.calls[2][0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems).toHaveLength(8);
    expect(
      transaction.input.TransactItems[0].Update.UpdateExpression,
    ).toContain("generation = generation + :one");
    expect(transaction.input.TransactItems[1].Delete.Key).toEqual({
      pk: "SITE#site-1",
      sk: "MANAGER_EMAIL#email-hash",
    });
    expect(transaction.input.TransactItems[2].Delete.Key).toEqual({
      pk: "MANAGER_EMAIL#email-hash",
      sk: "SITE#site-1#MEMBERSHIP#membership-1",
    });
    expect(transaction.input.TransactItems[3].Update.Key).toEqual({
      pk: "SITE#site-1",
      sk: "DEVICE_BINDING#binding-1",
    });
    expect(transaction.input.TransactItems[4].Update.Key).toEqual({
      pk: "SITE#site-1",
      sk: "DEVICE#binding-1",
    });
    expect(transaction.input.TransactItems[5].Update.Key).toEqual({
      pk: "PHYSICAL_DEVICE#physical-1",
      sk: "BINDING#binding-1",
    });
    expect(transaction.input.TransactItems[6].Put.Item.eventType).toBe(
      "manager_membership_deactivated",
    );
    expect(
      transaction.input.TransactItems[6].Put.Item.revokedBindingCount,
    ).toBe(1);
    expect(JSON.parse(String(response.body)).revokedBindingCount).toBe(1);
  });

  it("assigned manager deactivates membership, advances its generation, and removes email uniqueness", async () => {
    send
      .mockResolvedValueOnce({
        Item: { userId: "cm", status: "active", cognitoSubject: "admin-1" },
      })
      .mockResolvedValueOnce({ Item: { status: "active" } });
    send
      .mockResolvedValueOnce({
        Item: {
          pk: "SITE#site-1",
          sk: "MANAGER_MEMBERSHIP#membership-1",
          membershipId: "membership-1",
          emailHash: "email-hash",
          status: "active",
        },
      })
      .mockResolvedValueOnce({
        Items: [
          {
            pk: "SITE#site-1",
            sk: "DEVICE_BINDING#binding-1",
            bindingId: "binding-1",
            physicalDeviceId: "physical-1",
            siteId: "site-1",
            membershipId: "membership-1",
            accessLevel: "manager",
            status: "active",
            tokenGeneration: 3,
          },
        ],
      })
      .mockResolvedValueOnce({});
    const response = await call(
      deactivateManagerMembership,
      event(
        undefined,
        { siteId: "site-1", membershipId: "membership-1" },
        "compliance-manager",
      ),
    );
    expect(response.statusCode).toBe(200);
    const transaction = send.mock.calls[4][0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems).toHaveLength(8);
    expect(
      transaction.input.TransactItems[0].Update.UpdateExpression,
    ).toContain("generation = generation + :one");
    expect(transaction.input.TransactItems[1].Delete.Key).toEqual({
      pk: "SITE#site-1",
      sk: "MANAGER_EMAIL#email-hash",
    });
    expect(transaction.input.TransactItems[2].Delete.Key).toEqual({
      pk: "MANAGER_EMAIL#email-hash",
      sk: "SITE#site-1#MEMBERSHIP#membership-1",
    });
    expect(transaction.input.TransactItems[3].Update.Key).toEqual({
      pk: "SITE#site-1",
      sk: "DEVICE_BINDING#binding-1",
    });
    expect(transaction.input.TransactItems[4].Update.Key).toEqual({
      pk: "SITE#site-1",
      sk: "DEVICE#binding-1",
    });
    expect(transaction.input.TransactItems[5].Update.Key).toEqual({
      pk: "PHYSICAL_DEVICE#physical-1",
      sk: "BINDING#binding-1",
    });
    expect(transaction.input.TransactItems[6].Put.Item.eventType).toBe(
      "manager_membership_deactivated",
    );
    expect(
      transaction.input.TransactItems[6].Put.Item.revokedBindingCount,
    ).toBe(1);
    expect(JSON.parse(String(response.body)).revokedBindingCount).toBe(1);
  });
});

/**
 * @param {unknown} body
 * @param {Record<string, string>} pathParameters
 * @returns {Record<string, unknown>}
 */
function event(
  body = undefined,
  pathParameters = {},
  groups = "compliance-supervisor",
) {
  return {
    body: body === undefined ? undefined : JSON.stringify(body),
    pathParameters,
    requestContext: {
      authorizer: {
        jwt: {
          claims: {
            "cognito:groups": groups,
            sub: "admin-1",
            email: "manager@sfgov.org",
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

it("rejects ambiguous email-only membership removal before revoking access, including later pages", async () => {
  const cursor = { pk: "SITE#site-1", sk: "ASSIGNED_USER#u1" };
  send
    .mockResolvedValueOnce({
      Item: {
        membershipId: "m1",
        status: "active",
        email: "shared@example.org",
      },
    })
    .mockResolvedValueOnce({
      Items: [{ userId: "u1", email: "shared@example.org" }],
      LastEvaluatedKey: cursor,
    })
    .mockResolvedValueOnce({
      Items: [{ userId: "u2", email: "shared@example.org" }],
    });
  const response = await call(
    deactivateManagerMembership,
    event(undefined, { siteId: "site-1", membershipId: "m1" }),
  );
  expect(response.statusCode).toBe(409);
  expect(JSON.parse(String(response.body)).error).toBe(
    "ambiguous_manager_identity",
  );
  expect(send.mock.calls).toHaveLength(3);
  expect(send.mock.calls[2][0].input.ExclusiveStartKey).toEqual(cursor);
});

it("assigns a person directly without a program affiliation", async () => {
  send
    .mockResolvedValueOnce({
      Item: {
        pk: "PEOPLE",
        sk: "PERSON#p",
        personId: "p",
        status: "active",
        revision: "v1",
        sources: [],
        name: "Alex Rivera",
        firstName: "Alex",
        lastName: "Rivera",
        email: "alex@example.org",
      },
    })
    .mockResolvedValueOnce({
      Item: { siteId: "site-1", status: "active", leadProgramId: "unrelated" },
    })
    .mockResolvedValueOnce({});
  const response = await call(
    createManagerMembership,
    event({ personId: "p" }, { siteId: "site-1" }),
  );
  expect(response.statusCode).toBe(201);
  const tx = /** @type {TransactWriteCommand} */ (
    send.mock.calls.find(
      ([command]) => command instanceof TransactWriteCommand,
    )?.[0]
  );
  const membership = tx.input.TransactItems?.find((item) =>
    item.Put?.Item?.sk.startsWith("MANAGER_MEMBERSHIP#"),
  )?.Put?.Item;
  expect(membership?.personId).toBe("p");
  expect(membership).not.toHaveProperty("programId");
  expect(membership).not.toHaveProperty("userId");
  expect(
    tx.input.TransactItems?.some((item) => item.Put?.Item?.sk === "PERSON#p"),
  ).toBe(true);
});

it("replays an atomic create and assignment when the committed response is lost", async () => {
  /** @type {Map<string, Record<string, any>>} */
  const rows = new Map([
    ["SITE#site-1|#META", { siteId: "site-1", status: "active" }],
  ]);
  send.mockImplementation(async (command) => {
    if (command instanceof GetCommand) {
      const key = command.input.Key ?? {};
      return { Item: rows.get(`${key.pk}|${key.sk}`) };
    }
    if (command instanceof QueryCommand) {
      return { Items: [...rows.values()].filter((row) => row.pk === "PEOPLE") };
    }
    for (const { Put } of command.input.TransactItems) {
      if (Put) rows.set(`${Put.Item.pk}|${Put.Item.sk}`, Put.Item);
    }
    throw new Error("Synthetic lost response");
  });
  const payload = {
    requestId: "synthetic-retry-request",
    newPerson: {
      firstName: "Riley",
      lastName: "Test",
      email: "riley@example.test",
    },
  };
  /** @param {Record<string, any>} body */
  const save = (body) =>
    call(createManagerMembership, event(body, { siteId: "site-1" }));
  await expect(save(payload)).rejects.toThrow("Synthetic lost response");
  const replay = await save(payload);
  expect(replay.statusCode).toBe(200);
  const { person, membership } = JSON.parse(String(replay.body));
  expect(membership.personId).toBe(person.personId);
  expect(person.sources).toEqual([{ pk: membership.pk, sk: membership.sk }]);
  expect(
    (
      await save({
        ...payload,
        requestId: "another-synthetic-request",
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await save({
        ...payload,
        newPerson: { ...payload.newPerson, lastName: "Changed" },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    send.mock.calls.filter(
      ([command]) => command instanceof TransactWriteCommand,
    ),
  ).toHaveLength(1);
});

it("allows only one new profile when two Sites concurrently submit the same contact", async () => {
  /** @type {Map<string, Record<string, any>>} */
  const rows = new Map();
  send.mockImplementation(async (command) => {
    if (command instanceof GetCommand) {
      const key = command.input.Key ?? {};
      if (key.sk === "#META" && String(key.pk).startsWith("SITE#"))
        return { Item: { status: "active" } };
      return { Item: rows.get(`${key.pk}|${key.sk}`) };
    }
    if (command instanceof QueryCommand)
      return { Items: [...rows.values()].filter((row) => row.pk === "PEOPLE") };
    if (!(command instanceof TransactWriteCommand))
      throw new Error("Unexpected command");
    const puts = (command.input.TransactItems ?? []).flatMap(({ Put }) =>
      Put ? [Put] : [],
    );
    const guard = puts.find(({ Item }) =>
      Item?.pk.startsWith("PERSON_EMAIL_GUARD#"),
    );
    if (!guard?.Item) throw new Error("Missing email guard");
    expect(guard.ConditionExpression).toBe("attribute_not_exists(pk)");
    if (rows.has(`${guard.Item.pk}|${guard.Item.sk}`))
      throw Object.assign(new Error("Synthetic conditional conflict"), {
        name: "TransactionCanceledException",
      });
    for (const { Item } of puts)
      if (Item) rows.set(`${Item.pk}|${Item.sk}`, Item);
    return {};
  });
  const responses = await Promise.all(
    ["site-one", "site-two"].map((siteId) =>
      call(
        createManagerMembership,
        event(
          {
            requestId: `synthetic-request-${siteId}`,
            newPerson: {
              firstName: "Riley",
              lastName: "Test",
              email: "riley@example.test",
            },
          },
          { siteId },
        ),
      ),
    ),
  );
  expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([
    201, 409,
  ]);
  expect([...rows.values()].filter((row) => row.pk === "PEOPLE")).toHaveLength(
    1,
  );
});
