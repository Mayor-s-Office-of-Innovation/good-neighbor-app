import { URLSearchParams } from "node:url";
import { createHash } from "node:crypto";
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { send, sendSiteInvitation, sendProviderInvitation } = vi.hoisted(() => ({
  send: vi.fn(),
  sendSiteInvitation: vi.fn(),
  sendProviderInvitation: vi.fn(),
}));
vi.mock("../db.js", () => ({ ddb: { send } }));
vi.mock("../integrations/email.js", async (original) => ({
  ...(await original()),
  sendManagerEnrollmentEmail: sendSiteInvitation,
  sendProviderManagerEnrollmentEmail: sendProviderInvitation,
  sendManagerSecurityNotification: vi.fn(),
}));
vi.mock("../domain/site-metadata.js", async (original) => ({
  ...(await original()),
  geocodeSiteAddress: vi.fn(async () => ({
    latitude: 37.77,
    longitude: -122.42,
    matchedAddress: "1 Test Street",
  })),
}));

const { handler } = await import("../lambda/api.js");
const roleId = "test-provisioning-role";
const email = "staff@example.test";

/** @type {Map<string, Record<string, any>>} */
const rows = new Map();
/** @param {Record<string, any>} row */
const key = (row) => JSON.stringify([row.pk, row.sk]);

beforeEach(() => {
  rows.clear();
  send.mockReset().mockImplementation(table);
  sendSiteInvitation
    .mockReset()
    .mockResolvedValue({ provider: "ses", messageId: "site-mail" });
  sendProviderInvitation
    .mockReset()
    .mockResolvedValue({ provider: "ses", messageId: "provider-mail" });
  vi.stubEnv("DYNAMO_TABLE", "provisioning-test");
  vi.stubEnv("PROVISIONING_ROLE_ID", roleId);
  vi.stubEnv("SHORT_CODE_ORIGIN_TOKEN", "synthetic-edge-test");
  vi.stubEnv("DEVICE_TOKEN_SECRET", "synthetic-provisioning-test-device-key");
  vi.stubEnv(
    "SETUP_CODE_VERIFIER_SECRET",
    "synthetic-provisioning-test-verifier",
  );
  vi.stubEnv("PROVIDER_APP_URL", "https://app.example.test/");
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Good Neighbor integration routes", () => {
  it("requires the dedicated IAM role and authenticated CloudFront origin", async () => {
    const routeKey = "GET /integrations/v1/providers";
    expect(
      (await request(routeKey, { userId: "another-role:session" })).status,
    ).toBe(403);
    expect((await request(routeKey, { origin: "wrong" })).status).toBe(403);
    expect((await request(routeKey, { userId: undefined })).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
    const admin = await request("POST /admin/v1/providers", {
      body: { name: "Forbidden Provider" },
    });
    expect(admin.status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });

  it("creates and looks up a Provider, Program, and Site with stable IDs", async () => {
    const providerRequest = {
      id: "test-create-provider-01",
      body: { name: "Sample Provider", externalReference: "provider-example" },
    };
    const [{ body: provider }, { body: replay }] = await Promise.all([
      request("POST /integrations/v1/providers", providerRequest),
      request("POST /integrations/v1/providers", providerRequest),
    ]);
    expect(provider).toMatchObject({
      status: "complete",
      providerId: expect.any(String),
    });
    expect(replay).toEqual(provider);
    const { providerId } = provider;
    const program = (
      await request("POST /integrations/v1/programs", {
        id: "test-create-program-01",
        body: { name: "Sample Program", providerId },
      })
    ).body;
    expect(program).toMatchObject({
      status: "complete",
      programId: expect.any(String),
      providerId,
    });
    const site = (
      await request("POST /integrations/v1/sites", {
        id: "test-create-site-0001",
        body: {
          name: "Sample Site",
          address: "1 Test Street",
          providerId,
          leadProgramId: program.programId,
        },
      })
    ).body;
    expect(site).toMatchObject({
      status: "complete",
      siteId: expect.any(String),
      providerId,
    });
    expect(
      (await request("GET /integrations/v1/providers")).body.items,
    ).toEqual([{ providerId, name: "Sample Provider", status: "active" }]);
    expect(
      (
        await request("GET /integrations/v1/programs", {
          query: { providerId },
        })
      ).body.items,
    ).toEqual([
      {
        providerId,
        programId: program.programId,
        name: "Sample Program",
        status: "active",
      },
    ]);
    expect(
      (
        await request("GET /integrations/v1/sites", {
          query: { leadProgramId: program.programId },
        })
      ).body.items,
    ).toEqual([
      {
        providerId,
        siteId: site.siteId,
        leadProgramId: program.programId,
        address: "1 Test Street",
        providerSiteId: `provider-site-${site.siteId}`,
        name: "Sample Site",
        status: "active",
      },
    ]);
    const changed = await request("POST /integrations/v1/providers", {
      ...providerRequest,
      body: { name: "Different Provider" },
    });
    expect(changed).toMatchObject({
      status: 409,
      body: { error: "idempotency_key_conflict" },
    });
    expect(
      (
        await request("GET /integrations/v1/operations/{operationId}", {
          params: { operationId: providerRequest.id },
        })
      ).body,
    ).toEqual(provider);
  });

  it("keeps operation IDs stable after the authorized role is replaced", async () => {
    const route = "POST /integrations/v1/providers";
    const input = {
      id: "test-role-rotation-key",
      body: { name: "Sample Provider", externalReference: "sample-ref" },
    };
    const created = await request(route, input);
    expect(created.status).toBe(200);
    vi.stubEnv("PROVISIONING_ROLE_ID", "replacement-role");
    expect((await request(route, input)).status).toBe(403);
    expect(
      await request(route, { ...input, userId: "replacement-role:session" }),
    ).toEqual(created);
    expect(
      await request("GET /integrations/v1/operations/{operationId}", {
        userId: "replacement-role:session",
        params: { operationId: input.id },
      }),
    ).toEqual(created);
    expect(
      await request(route, {
        ...input,
        id: "test-role-new-operation",
        userId: "replacement-role:session",
      }),
    ).toMatchObject({
      status: 409,
      body: { error: "provider_already_exists" },
    });
    expect(console.info).toHaveBeenCalledWith(
      expect.stringContaining('"marker":"ProvisioningWrite"'),
    );
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain(
      input.id,
    );
  });

  it.each(["cancel", "replace"])(
    "lets a supervisor %s a provisioned Site Manager grant",
    async (action) => {
      seedSite();
      const siteId = "site-1";
      const { body } = await request("POST /integrations/v1/site-managers", {
        id: "test-managed-site-grant",
        body: { siteId, firstName: "Sample", lastName: "Person", email },
      });
      const token = new URLSearchParams(
        new URL(sendSiteInvitation.mock.calls[0][0].enrollmentUrl).hash.slice(
          1,
        ),
      ).get("enrollment_token");
      const admin = {
        supervisor: true,
        params: { siteId, grantId: body.grantId },
      };
      const listed = await request(
        "GET /admin/v1/sites/{siteId}/grants",
        admin,
      );
      expect(listed.body.grants).toEqual([
        expect.objectContaining({
          grantId: body.grantId,
          membershipId: body.membershipId,
          status: "pending",
        }),
      ]);
      if (action === "cancel") {
        expect(
          (
            await request(
              "DELETE /admin/v1/sites/{siteId}/grants/{grantId}",
              admin,
            )
          ).status,
        ).toBe(200);
      } else {
        expect(
          (
            await request("POST /admin/v1/sites/{siteId}/manager-grants", {
              ...admin,
              body: { membershipId: body.membershipId },
            })
          ).status,
        ).toBe(201);
      }
      expect(
        (
          await request("POST /app/v1/enrollment/redeem", {
            body: { grantId: body.grantId, token },
          })
        ).status,
      ).toBe(401);
    },
  );

  it("accepts long slugs returned by organization creation", async () => {
    const { body: provider } = await request(
      "POST /integrations/v1/providers",
      {
        id: "test-long-provider-id",
        body: { name: "a".repeat(200) },
      },
    );
    const { body: site } = await request("POST /integrations/v1/sites", {
      id: "test-long-site-id-001",
      body: {
        name: "b".repeat(200),
        providerId: provider.providerId,
        address: "1 Test Street",
      },
    });
    expect(site.siteId).toHaveLength(401);
    const invite = await request(
      "POST /integrations/v1/site-team-invitations",
      {
        id: "test-long-site-invite",
        body: { siteId: site.siteId, email },
      },
    );
    expect(invite).toMatchObject({
      status: 200,
      body: { siteId: site.siteId, invitationStatus: "accepted" },
    });
  });

  it("can provision a Provider Manager after another manager changes that email", async () => {
    seedSite();
    const route = "POST /integrations/v1/provider-managers";
    const body = {
      providerId: "provider-1",
      firstName: "Sample",
      lastName: "Person",
      email,
      phone: "415-555-0100",
    };
    const initial = await request(route, {
      id: "test-first-provider-manager",
      body,
    });
    expect(initial.status).toBe(200);
    expect(
      send.mock.calls.some(
        ([command]) =>
          command instanceof GetCommand &&
          command.input.Key?.sk ===
            `PROVIDER_MANAGER#${initial.body.membershipId}` &&
          command.input.ConsistentRead === true,
      ),
    ).toBe(true);

    const conflicting = await request(route, {
      id: "test-duplicate-provider-manager",
      body,
    });
    expect(conflicting).toMatchObject({
      status: 409,
      body: { error: "provider_manager_email_already_assigned" },
    });
    const membership = rows.get(
      key({
        pk: "PROVIDER#provider-1",
        sk: `PROVIDER_MANAGER#${initial.body.membershipId}`,
      }),
    );
    if (!membership) throw new Error("Missing test membership");
    membership.email = "updated@example.test";
    const replacement = await request(route, {
      id: "test-next-provider-manager",
      body,
    });
    expect(replacement).toMatchObject({
      status: 200,
      body: { invitationStatus: "accepted" },
    });
    expect(replacement.body.membershipId).not.toBe(initial.body.membershipId);
  });

  it("keeps lookup cursors bound to their original scope and filters", async () => {
    seedSite();
    for (const [membershipId, address] of [
      ["first", "different@example.test"],
      ["second", email],
    ]) {
      const row = {
        pk: "SITE#site-1",
        sk: `MANAGER_MEMBERSHIP#${membershipId}`,
        membershipId,
        siteId: "site-1",
        email: address,
        status: "active",
        phone: "415-555-0101",
      };
      rows.set(key(row), row);
    }
    const route = "GET /integrations/v1/site-managers";
    const query = { siteId: "site-1", email, limit: "1" };
    const firstPage = (await request(route, { query })).body;
    expect(firstPage).toEqual({ items: [], nextCursor: expect.any(String) });
    const cursor = firstPage.nextCursor;
    expect(
      (await request(route, { query: { ...query, cursor } })).body,
    ).toEqual({
      items: [
        { membershipId: "second", siteId: "site-1", email, status: "active" },
      ],
    });
    expect(
      await request(route, {
        query: { ...query, email: "different@example.test", cursor },
      }),
    ).toMatchObject({ status: 400, body: { error: "invalid_cursor" } });
    expect(await request(route, { query: { email } })).toMatchObject({
      status: 400,
      body: { error: "scope_required" },
    });
  });

  it.each([
    ["site-team-invitations", "general", false],
    ["site-managers", "manager", true],
    ["provider-managers", "manager", true],
  ])(
    "issues and redeems one %s link under concurrent retries",
    async (resource, accessLevel, named) => {
      seedSite();
      const provider = resource === "provider-managers";
      const input = {
        id: "test-invitation-key-01",
        body: {
          ...(provider
            ? { providerId: "provider-1", phone: "415-555-0100" }
            : { siteId: "site-1" }),
          email,
          ...(named ? { firstName: "Sample", lastName: "Person" } : {}),
        },
      };
      const route = `POST /integrations/v1/${resource}`;
      await Promise.all([request(route, input), request(route, input)]);
      const { body } = await request(route, input);
      expect(body).toMatchObject({
        status: "complete",
        invitationStatus: "accepted",
        grantId: expect.any(String),
      });
      const mail = provider ? sendProviderInvitation : sendSiteInvitation;
      expect(mail).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          to: email,
          ...(provider ? { siteCount: 1 } : { team: !named }),
        }),
      );
      const link = new URL(mail.mock.calls[0][0].enrollmentUrl);
      const token =
        new URLSearchParams(link.hash.slice(1)).get("enrollment_token") ?? "";
      const grants = [...rows.values()].filter(
        (row) =>
          row.grantId === body.grantId &&
          row.tokenHash &&
          row.status === "pending",
      );
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatchObject({
        accessLevel,
        tokenHash: createHash("sha256").update(token).digest("hex"),
      });
      expect(JSON.stringify([...rows.values()])).not.toContain(token);
      expect(JSON.stringify(body)).not.toContain(email);
      if (named) {
        const query = {
          [provider ? "providerId" : "siteId"]: provider
            ? "provider-1"
            : "site-1",
          email: email.toUpperCase(),
        };
        const lookup = (
          await request(`GET /integrations/v1/${resource}`, { query })
        ).body;
        expect(lookup.items).toHaveLength(1);
        expect(lookup.items[0]).toEqual({
          membershipId: body.membershipId,
          name: "Sample Person",
          firstName: "Sample",
          lastName: "Person",
          email,
          status: "active",
          ...(provider ? { providerId: "provider-1" } : { siteId: "site-1" }),
        });
      } else {
        expect(
          [...rows.values()].some((row) => row.personId || row.membershipId),
        ).toBe(false);
      }
      const enrollment = await request("POST /app/v1/enrollment/redeem", {
        body: { grantId: body.grantId, token },
      });
      expect(enrollment.status).toBe(201);
      if (resource === "site-managers") {
        expect(
          rows.has(
            key({
              pk: "SITE#site-1",
              sk: `MANAGER_GRANT_CURRENT#${body.membershipId}`,
            }),
          ),
        ).toBe(false);
      }
      const binding = [...rows.values()].find((row) =>
        row.sk.startsWith("DEVICE_BINDING#"),
      );
      expect(binding).toMatchObject({ accessLevel, siteId: "site-1" });
      const repeated = await request("POST /app/v1/enrollment/redeem", {
        body: { grantId: body.grantId, token },
      });
      expect(repeated.status).toBe(409);
    },
  );

  it("retries a definite delivery failure with the same grant and link", async () => {
    seedSite();
    sendSiteInvitation.mockRejectedValueOnce(
      Object.assign(new Error("Synthetic test failure"), {
        emailNotSubmitted: true,
      }),
    );
    const route = "POST /integrations/v1/site-team-invitations";
    const input = {
      id: "test-delivery-retry-01",
      body: { siteId: "site-1", email },
    };
    const failed = await request(route, input);
    expect(failed).toMatchObject({
      status: 502,
      body: { invitationStatus: "delivery_failed" },
    });
    const accepted = await request(route, input);
    expect(accepted).toMatchObject({
      status: 200,
      body: { grantId: failed.body.grantId, invitationStatus: "accepted" },
    });
    expect(sendSiteInvitation.mock.calls[0][0].enrollmentUrl).toBe(
      sendSiteInvitation.mock.calls[1][0].enrollmentUrl,
    );
  });

  it("binds an interrupted Training invitation to the authorized attendee and saved target", async () => {
    seedSite();
    const sessionId = "1c252a9b-77ec-4d79-8450-d87be6468c85";
    const attendeeId = "a33407c5-a405-45cd-a607-f84de7ecfff6";
    const pk = `TRAINING#${sessionId}`;
    const meta = { pk, sk: "#META", id: sessionId, revision: 1 };
    const attendee = {
      pk,
      sk: `LIVE#ATTENDEE#${attendeeId}`,
      id: attendeeId,
      revision: 1,
      needsInvite: true,
      details: [{ role: "Team member", email }],
    };
    rows.set(key(meta), meta);
    rows.set(key(attendee), attendee);
    const route = "POST /admin/v1/training";
    const body = {
      action: "invite",
      sessionId,
      attendeeId,
      detailIndex: 0,
      targetId: "site-1",
    };

    expect((await request(route, { body })).status).toBe(403);
    expect(sendSiteInvitation).not.toHaveBeenCalled();
    sendSiteInvitation.mockRejectedValueOnce(
      Object.assign(new Error("Synthetic mail failure"), {
        emailNotSubmitted: true,
      }),
    );
    expect(await request(route, { body, supervisor: true })).toMatchObject({
      status: 502,
      body: { invitationStatus: "delivery_failed" },
    });
    expect(
      await request(route, {
        supervisor: true,
        body: { ...body, action: "inviteStatus" },
      }),
    ).toMatchObject({
      status: 502,
      body: { invitationStatus: "delivery_failed" },
    });
    expect(sendSiteInvitation).toHaveBeenCalledTimes(1);
    expect(
      await request(route, {
        supervisor: true,
        body: { ...body, targetId: "other-site" },
      }),
    ).toMatchObject({
      status: 200,
      body: { invitationStatus: "accepted" },
    });
    expect(sendSiteInvitation).toHaveBeenCalledTimes(2);
    const link = sendSiteInvitation.mock.calls[0][0].enrollmentUrl;
    expect(sendSiteInvitation.mock.calls[1][0].enrollmentUrl).toBe(link);
    const params = new URLSearchParams(new URL(link).hash.slice(1));
    const grantId = params.get("enrollment_grant");
    const token = params.get("enrollment_token");
    expect(
      (
        await request("POST /app/v1/enrollment/redeem", {
          body: { grantId, token },
        })
      ).status,
    ).toBe(201);
  });

  it.each([false, true])(
    "validates and repairs a Training provider phone before sending (legacy: %s)",
    async (legacy) => {
      seedSite();
      const sessionId = "1c252a9b-77ec-4d79-8450-d87be6468c85";
      const attendeeId = "a33407c5-a405-45cd-a607-f84de7ecfff6";
      const pk = `TRAINING#${sessionId}`;
      const meta = { pk, sk: "#META", id: sessionId, revision: 1 };
      const payload = {
        providerId: "provider-1",
        firstName: "Sample",
        lastName: "Person",
        email,
        phone: "",
      };
      const attendee = {
        pk,
        sk: `LIVE#ATTENDEE#${attendeeId}`,
        id: attendeeId,
        revision: 1,
        needsInvite: true,
        details: [{ ...payload, role: "Provider manager" }],
        ...(legacy
          ? {
              invitationStatus: "invalid_fields",
              invitation: {
                id: "legacy-training-invite",
                target: "provider-1",
                resource: "provider-managers",
                payload,
              },
            }
          : {}),
      };
      rows.set(key(meta), meta);
      rows.set(key(attendee), attendee);
      const route = "POST /admin/v1/training";
      const body = {
        action: "invite",
        sessionId,
        attendeeId,
        detailIndex: 0,
        targetId: "provider-1",
      };
      expect(await request(route, { supervisor: true, body })).toMatchObject({
        status: 400,
        body: { error: "training_invalid_details" },
      });
      expect(rows.get(key(attendee))).toEqual(attendee);
      expect(sendProviderInvitation).not.toHaveBeenCalled();

      expect(
        await request(route, {
          supervisor: true,
          body: { ...body, invitePhone: "+1 (415) 555-0100" },
        }),
      ).toMatchObject({
        status: 200,
        body: { invitationStatus: "accepted" },
      });
      expect(sendProviderInvitation).toHaveBeenCalledTimes(1);
    },
  );

  it("retries a concurrent check-in and atomically applies a linked manager contact correction", async () => {
    const affiliation = seedTrainingAffiliations();
    const sessionId = "1c252a9b-77ec-4d79-8450-d87be6468c85";
    const attendeeId = "a33407c5-a405-45cd-a607-f84de7ecfff6";
    const personId = "2c252a9b-77ec-4d79-8450-d87be6468c85";
    const pk = `TRAINING#${sessionId}`;
    const meta = {
      pk,
      sk: "#META",
      id: sessionId,
      revision: 1,
      status: "open",
      groupCount: 1,
      capacity: 3,
    };
    const person = {
      pk: "PEOPLE",
      sk: `PERSON#${personId}`,
      personId,
      status: "active",
      firstName: "Sample",
      lastName: "Before",
      email,
      phone: "",
      phoneExtension: "",
      revision: "person-revision",
      siteManager: true,
      sources: [],
    };
    rows.set(key(meta), meta);
    rows.set(key(person), person);
    let conflicted = false;
    send.mockImplementation((command) => {
      if (!conflicted && command instanceof TransactWriteCommand) {
        conflicted = true;
        rows.set(key(meta), { ...meta, revision: 2 });
        throw Object.assign(new Error("Synthetic competing desk"), {
          name: "TransactionCanceledException",
          CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
        });
      }
      return table(command);
    });
    const route = "POST /admin/v1/training";
    const body = {
      action: "checkIn",
      sessionId,
      attendeeId,
      personId,
      details: [
        {
          firstName: "Sample",
          lastName: "After",
          email,
          role: "Site manager",
          provider: "Example Provider",
          program: "Example Program",
          siteName: "Example Site",
          ...affiliation,
        },
      ],
    };
    const programKey = key({ pk: "PROGRAM#program-1", sk: "#META" });
    const program = rows.get(programKey);
    rows.set(programKey, { ...program, providerId: "different-provider" });
    expect(await request(route, { supervisor: true, body })).toMatchObject({
      status: 400,
      body: { error: "training_affiliations_invalid" },
    });
    if (!program) throw new Error("Missing test Program");
    rows.set(programKey, program);
    send.mockClear();
    const checkedIn = await request(route, { supervisor: true, body });
    expect(checkedIn).toMatchObject({
      status: 201,
      body: {
        attendee: {
          id: attendeeId,
          originals: [{ lastName: "Before" }],
          needsInvite: false,
        },
      },
    });
    expect(rows.get(key(meta))?.revision).toBe(3);
    expect(
      send.mock.calls.filter(
        ([command]) =>
          command instanceof QueryCommand &&
          command.input.ExpressionAttributeValues?.[":sk"] === "ROSTER#",
      ),
    ).toHaveLength(1);
    expect((await request(route, { supervisor: true, body })).status).toBe(200);
    expect(rows.get(key(meta))?.revision).toBe(3);

    expect(
      await request(route, {
        supervisor: true,
        body: { ...body, attendeeId: "9c252a9b-77ec-4d79-8450-d87be6468c85" },
      }),
    ).toMatchObject({
      status: 409,
      body: { error: "training_already_checked_in" },
    });

    const correction = {
      action: "correct",
      sessionId,
      attendeeId,
      personId,
      detailIndex: 0,
      personRevision: person.revision,
    };
    const attendeeKey = key({ pk, sk: `LIVE#ATTENDEE#${attendeeId}` });
    const attendee = rows.get(attendeeKey);
    if (!attendee) throw new Error("Missing checked-in attendee");
    rows.set(attendeeKey, {
      ...attendee,
      originals: [{ ...attendee.originals[0], siteId: "previous-site" }],
    });
    expect(
      (await request(route, { supervisor: true, body: correction })).status,
    ).toBe(404);
    expect(rows.get(key(person))).toEqual(person);
    expect(rows.get(attendeeKey)?.corrections).toBeUndefined();
    rows.set(attendeeKey, attendee);

    send.mockClear();
    expect(
      (await request(route, { supervisor: true, body: correction })).status,
    ).toBe(200);
    const transactions = send.mock.calls
      .map(([command]) => command)
      .filter((command) => command instanceof TransactWriteCommand);
    expect(transactions).toHaveLength(1);
    expect(rows.get(key(person))?.lastName).toBe("After");
    expect(rows.get(attendeeKey)?.corrections[0]).toMatchObject({
      personId,
      status: "saved",
    });
  });

  it("moves the original Site assignment and updates its contact in one Training transaction", async () => {
    seedSite();
    const sessionId = "1c252a9b-77ec-4d79-8450-d87be6468c85";
    const attendeeId = "a33407c5-a405-45cd-a607-f84de7ecfff6";
    const personId = "2c252a9b-77ec-4d79-8450-d87be6468c85";
    const pk = `TRAINING#${sessionId}`;
    const program = { pk: "PROGRAM#program-1", sk: "#META", status: "active" };
    const staff = {
      pk: program.pk,
      sk: "USER#sample",
      personId,
      status: "active",
      siteManager: true,
      siteAssignmentCount: 1,
      firstName: "Sample",
      lastName: "Before",
      email,
    };
    const assignment = {
      pk: "SITE#site-1",
      sk: "ASSIGNED_USER#sample",
      personId,
      userId: "sample",
      programId: "program-1",
      siteId: "site-1",
      status: "active",
    };
    const person = {
      pk: "PEOPLE",
      sk: `PERSON#${personId}`,
      personId,
      status: "active",
      firstName: "Sample",
      lastName: "Before",
      email,
      phone: "",
      phoneExtension: "",
      revision: "person-revision",
      siteManager: true,
      sources: [staff, assignment].map(({ pk, sk }) => ({ pk, sk })),
    };
    const original = {
      firstName: "Sample",
      lastName: "Before",
      email,
      phone: "",
      phoneExtension: "",
      role: "Site manager",
      siteId: "site-1",
    };
    const attendee = {
      pk,
      sk: `LIVE#ATTENDEE#${attendeeId}`,
      id: attendeeId,
      personId,
      revision: 1,
      originals: [original],
      details: [{ ...original, lastName: "After", siteId: "site-2" }],
    };
    for (const row of [
      { pk, sk: "#META", revision: 1 },
      {
        pk: "SITE#site-1",
        sk: "#META",
        leadProgramId: "program-1",
        status: "active",
      },
      {
        pk: "SITE#site-2",
        sk: "#META",
        leadProgramId: "program-1",
        status: "active",
      },
      program,
      staff,
      assignment,
      person,
      attendee,
    ])
      rows.set(key(row), row);
    const result = await request("POST /admin/v1/training", {
      supervisor: true,
      body: {
        action: "correct",
        sessionId,
        attendeeId,
        detailIndex: 0,
        personId,
        personRevision: person.revision,
      },
    });
    expect(result.status).toBe(200);
    const writes = send.mock.calls
      .map(([command]) => command)
      .filter((command) => command instanceof TransactWriteCommand);
    expect(writes).toHaveLength(1);
    const keys = (writes[0].input.TransactItems ?? []).map((item) => {
      const record =
        item.Put?.Item ??
        item.Update?.Key ??
        item.Delete?.Key ??
        item.ConditionCheck?.Key;
      if (!record) throw new Error("Missing transaction record key");
      return key(record);
    });
    expect(new Set(keys).size).toBe(keys.length);
    expect(rows.has(key(assignment))).toBe(false);
    const movedAssignment = { ...assignment, pk: "SITE#site-2" };
    expect(rows.get(key(movedAssignment))).toMatchObject({
      lastName: "After",
      siteId: "site-2",
    });
    expect(rows.get(key(staff))?.lastName).toBe("After");
    expect(rows.get(key(person))?.sources).toContainEqual({
      pk: movedAssignment.pk,
      sk: movedAssignment.sk,
    });
    expect(rows.get(key(attendee))?.corrections[0].status).toBe("saved");
  });

  it("adds only new Eventbrite identities to a session roster and requires their affiliations at check-in", async () => {
    const affiliation = seedTrainingAffiliations();
    const route = "POST /admin/v1/training";
    const sessionId = "1c252a9b-77ec-4d79-8450-d87be6468c85";
    const initial = {
      firstName: "Sample",
      lastName: "Roster",
      email: "roster@example.test",
      role: "Site manager",
    };
    const newcomer = {
      firstName: "Sample",
      lastName: "Eventbrite",
      email: "eventbrite@example.test",
    };
    const body = {
      id: sessionId,
      name: "Sample Training",
      date: "2026-12-10",
      groupCount: 1,
      capacity: 3,
      roster: [
        { id: "a33407c5-a405-45cd-a607-f84de7ecfff6", details: [initial] },
      ],
      eventbrite: [
        {
          firstName: " sample ",
          lastName: "ROSTER",
          email: "ROSTER@example.test",
        },
        {
          ...newcomer,
          siteName: "Unconfirmed Site",
          provider: "Unconfirmed Provider",
        },
        newcomer,
      ],
    };
    expect(
      (
        await request(route, {
          supervisor: true,
          body: { ...body, roster: [] },
        })
      ).status,
    ).toBe(400);
    expect((await request(route, { supervisor: true, body })).status).toBe(201);
    expect((await request(route, { supervisor: true, body })).status).toBe(200);
    expect(
      (
        await request(route, {
          supervisor: true,
          body: {
            action: "importEventbrite",
            sessionId,
            attendees: [newcomer],
          },
        })
      ).status,
    ).toBe(400);

    const result = await request("GET /admin/v1/training/{sessionId}", {
      supervisor: true,
      params: { sessionId },
      query: { roster: "1" },
    });
    expect(result.body.roster).toHaveLength(2);
    const added = result.body.roster.find(
      (/** @type {{eventbrite?: boolean}} */ person) => person.eventbrite,
    );
    expect(added.details).toEqual([newcomer]);

    const checkIn = { sessionId, action: "checkIn", attendeeId: added.id };
    expect(
      await request(route, {
        supervisor: true,
        body: {
          ...checkIn,
          details: [{ ...newcomer, role: "Site manager" }],
        },
      }),
    ).toMatchObject({
      status: 400,
      body: { error: "training_affiliations_invalid" },
    });
    expect(
      await request(route, {
        supervisor: true,
        body: {
          ...checkIn,
          details: [
            {
              ...newcomer,
              role: "Site manager",
              provider: "Example Provider",
              program: "Example Program",
              siteName: "Example Site",
              ...affiliation,
            },
          ],
        },
      }),
    ).toMatchObject({
      status: 201,
      body: { attendee: { id: added.id, needsInvite: true } },
    });
  });

  it.each([
    ["failed", "pending", false, true],
    ["accepted", "pending", false, false],
    ["accepted", "pending", true, true],
    ["accepted", "redeemed", true, false],
    ["in-app", "redeemed", true, false],
    ["accepted", "revoked", false, true],
  ])(
    "checks prior Site invite (%s, %s, expired: %s) before prompting a main-roster attendee",
    async (deliveryStatus, status, expired, needsInvite) => {
      const affiliation = seedTrainingAffiliations();
      const sessionId = "1c252a9b-77ec-4d79-8450-d87be6468c85";
      const attendeeId = "a33407c5-a405-45cd-a607-f84de7ecfff6";
      const details = {
        firstName: "Sample",
        lastName: "Roster",
        email,
        role: "Site manager",
        provider: "Example Provider",
        program: "Example Program",
        siteName: "Example Site",
      };
      const pk = `TRAINING#${sessionId}`;
      const expiresAt = expired
        ? "2000-01-01T00:00:00.000Z"
        : "2099-01-01T00:00:00.000Z";
      for (const row of [
        {
          pk,
          sk: "#META",
          id: sessionId,
          status: "open",
          groupCount: 1,
          capacity: 3,
          revision: 1,
        },
        {
          pk,
          sk: "ROSTER#0",
          people: [
            {
              id: attendeeId,
              details: [details, { ...details, siteName: "Another Site" }],
            },
          ],
        },
        {
          pk: "SITE_SEARCH#ACTIVE",
          sk: "site-1",
          siteId: "site-1",
          siteName: details.siteName,
          providerName: details.provider,
        },
        {
          pk: "SITE#site-1",
          sk:
            deliveryStatus === "in-app"
              ? "STAFF_GRANT#prior"
              : "MANAGER_GRANT#prior",
          issuedTo: email,
          accessLevel: "manager",
          deliveryStatus,
          status,
          expiresAt,
          tokenHash: "prior-token",
          grantId: "prior",
          membershipId: "existing",
          membershipGeneration: 1,
          siteCredentialGeneration: 2,
          redeemedBindingId:
            status === "redeemed" ? "prior-binding" : undefined,
        },
        {
          pk: "SITE#site-1",
          sk: "MANAGER_MEMBERSHIP#existing",
          membershipId: "existing",
          status: "active",
          generation: 1,
          email,
        },
        {
          pk: "ENROLLMENT_TOKEN#prior-token",
          sk: "#META",
          grantPk: "SITE#site-1",
          grantSk: "MANAGER_GRANT#prior",
        },
        ...(status === "pending"
          ? [
              {
                pk: "SITE#site-1",
                sk: "MANAGER_GRANT_CURRENT#existing",
                grantId: "prior",
                expiresAt,
              },
            ]
          : []),
        ...(status === "redeemed"
          ? [
              {
                pk: "SITE#site-1",
                sk: "DEVICE_BINDING#prior-binding",
                siteId: "site-1",
                siteCredentialGeneration: 2,
                physicalDeviceId: "prior-device",
                accessLevel: "manager",
                status: "active",
                membershipId: "existing",
                membershipGeneration: 1,
              },
              {
                pk: "PHYSICAL_DEVICE#prior-device",
                sk: "#META",
                status: "active",
              },
            ]
          : []),
      ])
        rows.set(key(row), row);
      const checkIn = { action: "checkIn", sessionId, attendeeId };
      for (const key of ["providerId", "programId", "siteId"]) {
        expect(
          await request("POST /admin/v1/training", {
            supervisor: true,
            body: {
              ...checkIn,
              details: [{ ...details, ...affiliation, [key]: "unknown" }],
            },
          }),
        ).toMatchObject({
          status: 400,
          body: { error: "training_affiliations_invalid" },
        });
      }
      const result = await request("POST /admin/v1/training", {
        supervisor: true,
        body: {
          action: "checkIn",
          sessionId,
          attendeeId,
          details: [{ ...details, ...affiliation }],
        },
      });
      expect(result).toMatchObject({
        status: 201,
        body: {
          attendee: {
            needsInvite,
            details: [expect.objectContaining(details)],
            originals: [details],
          },
        },
      });
      expect(sendSiteInvitation).not.toHaveBeenCalled();
      if (expired && status === "pending") {
        expect(
          await request("POST /admin/v1/training", {
            supervisor: true,
            body: {
              action: "invite",
              sessionId,
              attendeeId,
              detailIndex: 0,
              targetId: "site-1",
            },
          }),
        ).toMatchObject({
          status: 200,
          body: { invitationStatus: "accepted" },
        });
        expect(sendSiteInvitation).toHaveBeenCalledTimes(1);
      }
    },
  );

  it("adds a note despite an unrelated revision bump and a transaction conflict", async () => {
    const sessionId = "1c252a9b-77ec-4d79-8450-d87be6468c85";
    const noteId = "a33407c5-a405-45cd-a607-f84de7ecfff6";
    const pk = `TRAINING#${sessionId}`;
    const meta = {
      pk,
      sk: "#META",
      id: sessionId,
      revision: 1,
      status: "open",
    };
    rows.set(key(meta), meta);
    let conflicted = false;
    send.mockImplementation((command) => {
      if (!conflicted && command instanceof TransactWriteCommand) {
        conflicted = true;
        rows.set(key(meta), { ...meta, revision: 2 });
        throw Object.assign(new Error("Synthetic transaction conflict"), {
          name: "TransactionCanceledException",
          CancellationReasons: [
            { Code: "None" },
            { Code: "TransactionConflict" },
          ],
        });
      }
      return table(command);
    });
    expect(
      await request("POST /admin/v1/training", {
        supervisor: true,
        body: {
          action: "saveNote",
          sessionId,
          noteId,
          text: "Synthetic session note",
        },
      }),
    ).toMatchObject({
      status: 200,
      body: { note: { id: noteId, revision: 1 } },
    });
    expect(rows.get(key(meta))?.revision).toBe(3);
  });

  it.each(["queued", "failed", "issued"])(
    "handles an unexpired %s Site manager grant without sending a duplicate",
    async (deliveryStatus) => {
      seedSite();
      const sessionId = "1c252a9b-77ec-4d79-8450-d87be6468c85";
      const attendeeId = "a33407c5-a405-45cd-a607-f84de7ecfff6";
      const pk = `TRAINING#${sessionId}`;
      const site = "SITE#site-1";
      const expiresAt = "2099-01-01T00:00:00.000Z";
      const grant = {
        pk: site,
        sk: "MANAGER_GRANT#prior",
        grantId: "prior",
        tokenHash: "prior-token",
        membershipId: "existing",
        issuedTo: email,
        status: "pending",
        expiresAt,
        deliveryStatus,
        deliveryChannel: deliveryStatus === "issued" ? "screen" : "email",
      };
      for (const row of [
        { pk, sk: "#META", id: sessionId, revision: 1 },
        {
          pk,
          sk: `LIVE#ATTENDEE#${attendeeId}`,
          id: attendeeId,
          revision: 1,
          needsInvite: true,
          details: [
            {
              role: "Site manager",
              firstName: "Sample",
              lastName: "Attendee",
              email,
            },
          ],
        },
        {
          pk: site,
          sk: "MANAGER_MEMBERSHIP#existing",
          membershipId: "existing",
          status: "active",
          generation: 1,
          email,
        },
        {
          pk: site,
          sk: "MANAGER_GRANT_CURRENT#existing",
          grantId: grant.grantId,
          grantPk: site,
          grantSk: grant.sk,
          expiresAt,
        },
        {
          pk: "ENROLLMENT_TOKEN#prior-token",
          sk: "#META",
          grantPk: site,
          grantSk: grant.sk,
        },
        grant,
      ])
        rows.set(key(row), row);
      const body = {
        action: "invite",
        sessionId,
        attendeeId,
        detailIndex: 0,
        targetId: "site-1",
      };
      const sendInvite = (replaceScreenInvite = false) =>
        request("POST /admin/v1/training", {
          supervisor: true,
          body: { ...body, replaceScreenInvite },
        });
      if (deliveryStatus === "queued") {
        expect(await sendInvite()).toMatchObject({
          status: 409,
          body: { error: "training_invite_pending" },
        });
        expect(await sendInvite()).toMatchObject({
          status: 409,
          body: { error: "training_invite_pending" },
        });
        expect(rows.get(key(grant))?.status).toBe("pending");
        expect(sendSiteInvitation).not.toHaveBeenCalled();
        return;
      }
      if (deliveryStatus === "issued") {
        expect(await sendInvite()).toMatchObject({
          status: 409,
          body: { error: "training_invite_screen_pending" },
        });
        expect(sendSiteInvitation).not.toHaveBeenCalled();
      }
      expect(await sendInvite(deliveryStatus === "issued")).toMatchObject({
        status: 200,
        body: { invitationStatus: "accepted" },
      });
      expect(rows.get(key(grant))?.status).toBe("cancelled");
      expect(
        rows.has(key({ pk: "ENROLLMENT_TOKEN#prior-token", sk: "#META" })),
      ).toBe(false);
      expect(sendSiteInvitation).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["Site manager", "manager", ["site-1"]],
    ["Provider manager", "manager", ["site-1", "site-2"]],
    ["Team member", "general", ["site-1"]],
  ])(
    "sends and redeems a Training %s link at the intended scope",
    async (role, accessLevel, siteIds) => {
      seedSite();
      const sessionId = "1c252a9b-77ec-4d79-8450-d87be6468c85";
      const attendeeId = "a33407c5-a405-45cd-a607-f84de7ecfff6";
      const provider = role === "Provider manager";
      const pk = `TRAINING#${sessionId}`;
      const membership =
        role === "Team member"
          ? null
          : {
              pk: provider ? "PROVIDER#provider-1" : "SITE#site-1",
              sk: provider
                ? "PROVIDER_MANAGER#existing"
                : "MANAGER_MEMBERSHIP#existing",
              membershipId: "existing",
              email,
              name: "Sample Attendee",
              generation: 1,
              status: "active",
            };
      for (const row of [
        { pk, sk: "#META", id: sessionId, revision: 1 },
        {
          pk,
          sk: `LIVE#ATTENDEE#${attendeeId}`,
          id: attendeeId,
          revision: 1,
          needsInvite: true,
          details: [
            {
              role,
              firstName: "Sample",
              lastName: "Attendee",
              email,
              phone: "4155550100",
            },
          ],
        },
        {
          pk: "PROVIDER#provider-1",
          sk: "SITE#site-2",
          siteId: "site-2",
          status: "active",
        },
        {
          pk: "SITE#site-2",
          sk: "#META",
          siteId: "site-2",
          providerId: "provider-1",
          name: "Second Site",
          status: "active",
          siteCredentialGeneration: 1,
        },
        ...(membership ? [membership] : []),
      ])
        rows.set(key(row), row);
      const result = await request("POST /admin/v1/training", {
        supervisor: true,
        body: {
          sessionId,
          attendeeId,
          action: "invite",
          detailIndex: 0,
          targetId: provider ? "provider-1" : "site-1",
        },
      });
      expect(result).toMatchObject({
        status: 200,
        body: { invitationStatus: "accepted" },
      });
      const mail = provider ? sendProviderInvitation : sendSiteInvitation;
      expect(mail).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          to: email,
          ...(provider ? { siteCount: 2 } : { team: !membership }),
        }),
      );
      const params = new URLSearchParams(
        new URL(mail.mock.calls[0][0].enrollmentUrl).hash.slice(1),
      );
      const grantId = params.get("enrollment_grant");
      const token = params.get("enrollment_token");
      if (membership)
        expect(
          [...rows.values()].find(
            (row) => row.grantId === grantId && row.issuedTo,
          ),
        ).toMatchObject({
          membershipId: membership.membershipId,
        });
      const redeemed = await request("POST /app/v1/enrollment/redeem", {
        body: { grantId, token },
      });
      expect(redeemed.status).toBe(201);
      expect(redeemed.body.bindings).toEqual(
        siteIds.map((siteId) =>
          expect.objectContaining({ siteId, accessLevel }),
        ),
      );
    },
  );

  it("releases an unissued Training invitation and persists acceptance despite a concurrent check-in", async () => {
    seedSite();
    const sessionId = "1c252a9b-77ec-4d79-8450-d87be6468c85";
    const attendeeId = "a33407c5-a405-45cd-a607-f84de7ecfff6";
    const pk = `TRAINING#${sessionId}`;
    const meta = { pk, sk: "#META", id: sessionId, revision: 1 };
    const attendee = {
      pk,
      sk: `LIVE#ATTENDEE#${attendeeId}`,
      id: attendeeId,
      revision: 1,
      needsInvite: true,
      details: [
        {
          role: "Provider manager",
          firstName: "Sample",
          lastName: "Attendee",
          email,
          phone: "4155550100",
        },
      ],
    };
    const emptyProvider = {
      pk: "PROVIDER#empty-provider",
      sk: "#META",
      name: "Empty Provider",
      status: "active",
    };
    for (const row of [meta, attendee, emptyProvider]) rows.set(key(row), row);
    const route = "POST /admin/v1/training";
    const body = { sessionId, attendeeId, action: "invite", detailIndex: 0 };
    expect(
      await request(route, {
        supervisor: true,
        body: { ...body, targetId: "empty-provider" },
      }),
    ).toMatchObject({
      status: 409,
      body: { error: "provider_has_no_active_sites" },
    });
    expect(rows.get(key(attendee))?.invitation).toBeNull();
    expect(
      [...rows.values()].filter((row) => row.stage === "abandoned"),
    ).toHaveLength(1);
    expect(sendProviderInvitation).not.toHaveBeenCalled();
    let conflicted = false;
    send.mockImplementation((command) => {
      if (
        !conflicted &&
        command instanceof TransactWriteCommand &&
        command.input.TransactItems?.some(
          (item) =>
            item.Put?.Item?.pk === pk &&
            item.Put.Item.invitationStatus === "accepted",
        )
      ) {
        conflicted = true;
        const latest = rows.get(key(meta));
        if (latest)
          rows.set(key(meta), { ...latest, revision: latest.revision + 1 });
        throw Object.assign(new Error("Synthetic check-in conflict"), {
          name: "TransactionCanceledException",
          CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
        });
      }
      return table(command);
    });
    expect(
      await request(route, {
        supervisor: true,
        body: { ...body, targetId: "provider-1" },
      }),
    ).toMatchObject({
      status: 200,
      body: { invitationStatus: "accepted" },
    });
    expect(conflicted).toBe(true);
    expect(rows.get(key(attendee))).toMatchObject({
      invitationStatus: "accepted",
      invitation: { target: "provider-1" },
      invitedAt: expect.any(String),
    });
    expect(sendProviderInvitation).toHaveBeenCalledTimes(1);
  });

  it("does not resend an invitation with an unknown delivery outcome", async () => {
    seedSite();
    sendSiteInvitation.mockRejectedValueOnce(
      new Error("Synthetic mail timeout"),
    );
    const route = "POST /integrations/v1/site-team-invitations";
    const input = {
      id: "test-delivery-unknown",
      body: { siteId: "site-1", email },
    };
    expect(await request(route, input)).toMatchObject({
      status: 409,
      body: { invitationStatus: "delivery_unknown" },
    });
    expect(await request(route, input)).toMatchObject({
      status: 409,
      body: { invitationStatus: "delivery_unknown" },
    });
    expect(sendSiteInvitation).toHaveBeenCalledTimes(1);
  });

  it("does not retry a Provider Manager email after the Provider becomes inactive", async () => {
    seedSite();
    sendProviderInvitation.mockRejectedValueOnce(
      Object.assign(new Error("Synthetic test failure"), {
        emailNotSubmitted: true,
      }),
    );
    const route = "POST /integrations/v1/provider-managers";
    const input = {
      id: "test-provider-deactivation",
      body: {
        providerId: "provider-1",
        firstName: "Sample",
        lastName: "Person",
        email,
        phone: "415-555-0100",
      },
    };
    expect(await request(route, input)).toMatchObject({ status: 502 });
    const provider = rows.get(key({ pk: "PROVIDER#provider-1", sk: "#META" }));
    if (!provider) throw new Error("Missing test provider");
    provider.status = "inactive";
    expect(await request(route, input)).toMatchObject({
      status: 409,
      body: { error: "invitation_unavailable" },
    });
    expect(sendProviderInvitation).toHaveBeenCalledTimes(1);
  });

  it("reports a conflict when a Provider is deactivated during Program creation", async () => {
    seedSite();
    send.mockImplementation(async (command) => {
      if (command instanceof TransactWriteCommand) {
        const provider = rows.get(
          key({ pk: "PROVIDER#provider-1", sk: "#META" }),
        );
        if (!provider) throw new Error("Missing test provider");
        provider.status = "inactive";
      }
      return table(command);
    });
    const result = await request("POST /integrations/v1/programs", {
      id: "test-program-parent-race",
      body: { providerId: "provider-1", name: "Sample Program" },
    });
    expect(result).toMatchObject({
      status: 409,
      body: { error: "provisioning_conflict" },
    });
    expect([...rows.values()].some(({ type }) => type === "program")).toBe(
      false,
    );
  });

  it("rejects a Provider Manager request before writing if the Provider has no active Sites", async () => {
    seedSite();
    rows.delete(key({ pk: "PROVIDER#provider-1", sk: "SITE#site-1" }));
    const result = await request("POST /integrations/v1/provider-managers", {
      id: "test-provider-empty-01",
      body: {
        providerId: "provider-1",
        firstName: "Sample",
        lastName: "Person",
        email,
        phone: "415-555-0100",
      },
    });
    expect(result).toMatchObject({
      status: 409,
      body: { error: "provider_has_no_active_sites" },
    });
    expect(
      send.mock.calls.some(
        ([command]) => command instanceof TransactWriteCommand,
      ),
    ).toBe(false);
  });
});

/**
 * @param {string} routeKey
 * @param {{ id?: string, supervisor?: boolean, body?: object, origin?: string, userId?: string | undefined, params?: Record<string,string>, query?: Record<string,string> }} [options]
 */
async function request(routeKey, options = {}) {
  const event = /** @type {any} */ ({
    routeKey,
    headers: {
      "x-support-origin": options.origin ?? "synthetic-edge-test",
      "idempotency-key": options.id,
    },
    requestContext: {
      requestId: "test-request",
      http: { method: routeKey.split(" ")[0] },
      authorizer: options.supervisor
        ? {
            jwt: { claims: { "cognito:groups": "compliance-supervisor" } },
          }
        : {
            iam: {
              userId: Object.hasOwn(options, "userId")
                ? options.userId
                : `${roleId}:session`,
            },
          },
    },
    pathParameters: options.params,
    queryStringParameters: options.query,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const response =
    /** @type {import("aws-lambda").APIGatewayProxyStructuredResultV2} */ (
      await handler(event, /** @type {any} */ ({}), () => {})
    );
  return {
    status: response.statusCode,
    body: JSON.parse(String(response.body)),
  };
}

function seedTrainingAffiliations() {
  seedSite();
  const program = {
    pk: "PROGRAM#program-1",
    sk: "#META",
    status: "active",
    name: "Example Program",
    providerId: "provider-1",
  };
  rows.set(key(program), program);
  return { providerId: "provider-1", programId: "program-1", siteId: "site-1" };
}

function seedSite() {
  for (const row of [
    {
      pk: "PROVIDER#provider-1",
      sk: "#META",
      status: "active",
      name: "Example Provider",
    },
    {
      pk: "PROVIDER#provider-1",
      sk: "SITE#site-1",
      siteId: "site-1",
      status: "active",
    },
    {
      pk: "SITE#site-1",
      sk: "#META",
      siteId: "site-1",
      providerId: "provider-1",
      name: "Example Site",
      leadProgramId: "program-1",
      status: "active",
      siteCredentialGeneration: 2,
    },
  ])
    rows.set(key(row), row);
}

// In-memory state exercises the real handlers and mail/redemption paths. This
// models conditional operation claims and inserts; it does not emulate DynamoDB.
/** @param {any} command */
async function table(command) {
  const { input } = command;
  if (command instanceof GetCommand) return { Item: rows.get(key(input.Key)) };
  if (command instanceof QueryCommand) {
    const pk = Object.values(input.ExpressionAttributeValues ?? {})[0];
    const prefix =
      input.ExpressionAttributeValues?.[":prefix"] ??
      input.ExpressionAttributeValues?.[":sk"] ??
      "";
    const items = [...rows.values()].filter(
      (row) =>
        row.pk === pk &&
        row.sk.startsWith(prefix) &&
        (!input.ExpressionAttributeValues?.[":start"] ||
          (row.sk >= input.ExpressionAttributeValues[":start"] &&
            row.sk <= input.ExpressionAttributeValues[":end"])),
    );
    if (input.Limit) {
      const start = input.ExclusiveStartKey
        ? items.findIndex((row) => row.sk === input.ExclusiveStartKey.sk) + 1
        : 0;
      const end = start + input.Limit;
      return {
        Items: items.slice(start, end),
        ...(end < items.length
          ? { LastEvaluatedKey: { pk, sk: items[end - 1].sk } }
          : {}),
      };
    }
    return { Items: items };
  }
  if (command instanceof UpdateCommand) {
    const row = rows.get(key(input.Key));
    if (input.ExpressionAttributeValues[":previous"] !== row?.stage)
      throw Object.assign(new Error("Conditional write"), {
        name: "ConditionalCheckFailedException",
      });
    applyUpdate(input);
    return {};
  }
  if (command instanceof TransactWriteCommand) {
    /** @type {NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>} */
    const items = input.TransactItems ?? [];
    const reasons = items.map((item) => {
      if (
        item.Update?.ConditionExpression ===
        "#status = :pending AND deliveryStatus = :delivery"
      ) {
        const previous = rows.get(key(item.Update.Key ?? {}));
        if (
          previous?.status !==
            item.Update.ExpressionAttributeValues?.[":pending"] ||
          previous?.deliveryStatus !==
            item.Update.ExpressionAttributeValues?.[":delivery"]
        )
          return { Code: "ConditionalCheckFailed" };
      }
      if (
        item.ConditionCheck?.Key &&
        item.ConditionCheck.ExpressionAttributeValues?.[":inactive"]
      ) {
        const parent = rows.get(key(item.ConditionCheck.Key));
        if (!parent || parent.status === "inactive")
          return { Code: "ConditionalCheckFailed" };
      }
      if (item.Put?.Item) {
        const previous = rows.get(key(item.Put.Item));
        const values = item.Put.ExpressionAttributeValues;
        if (
          (item.Put.ConditionExpression?.startsWith("attribute_not_exists") &&
            previous &&
            !(
              item.Put.ConditionExpression.endsWith("OR expiresAt <= :now") &&
              previous.expiresAt <= values?.[":now"]
            ) &&
            (!values?.[":replacedGrantId"] ||
              previous.grantId !== values[":replacedGrantId"])) ||
          (values?.[":replacedGrantId"] &&
            previous?.grantId !== values[":replacedGrantId"]) ||
          (values?.[":previous"] && previous?.stage !== values[":previous"]) ||
          (values?.[":previousMembership"] &&
            previous?.membershipId !== values[":previousMembership"])
        )
          return { Code: "ConditionalCheckFailed" };
      }
      return { Code: "None" };
    });
    if (reasons.some(({ Code }) => Code !== "None"))
      throw Object.assign(new Error("Conditional transaction"), {
        name: "TransactionCanceledException",
        CancellationReasons: reasons,
      });
    for (const item of items) {
      if (item.Put?.Item) rows.set(key(item.Put.Item), item.Put.Item);
      if (item.Update) applyUpdate(item.Update);
      if (item.Delete?.Key) rows.delete(key(item.Delete.Key));
    }
    return {};
  }
  throw new Error(`Unexpected DynamoDB command ${command.constructor.name}`);
}

/** @param {any} update */
function applyUpdate(update) {
  const previous = rows.get(key(update.Key));
  const row = { ...previous, ...update.Key };
  if (update.UpdateExpression === "ADD revision :increment")
    row.revision += update.ExpressionAttributeValues[":increment"];
  for (const [, raw, value] of update.UpdateExpression.matchAll(
    /([#\w]+) = (:\w+)/g,
  )) {
    row[update.ExpressionAttributeNames?.[raw] ?? raw] =
      update.ExpressionAttributeValues[value];
  }
  rows.set(key(update.Key), row);
}
