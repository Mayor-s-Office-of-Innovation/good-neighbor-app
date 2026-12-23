import { URLSearchParams } from "node:url";
import { createHash } from "node:crypto";
import {
  BatchGetCommand,
  GetCommand,
  PutCommand,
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
const { trainingProvisioning } = await import("./provisioning.js");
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

describe("Good Neighbor invitations", () => {
  it.each(["cancel", "replace"])(
    "lets a supervisor %s a provisioned Site Manager grant",
    async (action) => {
      seedSite();
      const siteId = "site-1";
      const { body } = await invite("site-managers", {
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
      await Promise.all([invite(resource, input), invite(resource, input)]);
      const { body } = await invite(resource, input);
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
      if (!named) {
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
    const route = "site-team-invitations";
    const input = {
      id: "test-delivery-retry-01",
      body: { siteId: "site-1", email },
    };
    const failed = await invite(route, input);
    expect(failed).toMatchObject({
      status: 502,
      body: { invitationStatus: "delivery_failed" },
    });
    const accepted = await invite(route, input);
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

  it("checks in a Provider manager with only the active Provider", async () => {
    seedTrainingAffiliations();
    const sessionId = "1c252a9b-77ec-4d79-8450-d87be6468c85";
    const attendeeId = "a33407c5-a405-45cd-a607-f84de7ecfff6";
    const meta = {
      pk: `TRAINING#${sessionId}`,
      sk: "#META",
      id: sessionId,
      status: "open",
      revision: 1,
      groupCount: 1,
      capacity: 5,
    };
    rows.set(key(meta), meta);
    const details = {
      firstName: "Sample",
      lastName: "Provider Manager",
      email,
      role: "Provider manager",
      provider: "Example Provider",
      providerId: "provider-1",
    };
    const body = {
      action: "checkIn",
      sessionId,
      attendeeId,
      details: [details],
    };
    expect(
      await request("POST /admin/v1/training", {
        supervisor: true,
        body: { ...body, details: [{ ...details, providerId: "missing" }] },
      }),
    ).toMatchObject({
      status: 400,
      body: { error: "training_affiliations_invalid" },
    });
    expect(
      await request("POST /admin/v1/training", {
        supervisor: true,
        body,
      }),
    ).toMatchObject({
      status: 201,
      body: { attendee: { id: attendeeId, details: [details] } },
    });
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

  it.each([true, false])(
    "moves a linked person's original Site and contact in one transaction (original has Site ID: %s)",
    async (hasSiteId) => {
      seedSite();
      const sessionId = "1c252a9b-77ec-4d79-8450-d87be6468c85";
      const attendeeId = "a33407c5-a405-45cd-a607-f84de7ecfff6";
      const personId = "2c252a9b-77ec-4d79-8450-d87be6468c85";
      const pk = `TRAINING#${sessionId}`;
      const program = {
        pk: "PROGRAM#program-1",
        sk: "#META",
        status: "active",
      };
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
        ...(hasSiteId
          ? { siteId: "site-1" }
          : { siteName: "Imported original site" }),
      };
      const attendee = {
        pk,
        sk: `LIVE#ATTENDEE#${attendeeId}`,
        id: attendeeId,
        personId,
        revision: 1,
        originals: [original],
        details: [
          {
            ...original,
            lastName: "After",
            siteId: "site-2",
            siteName: "Different site",
          },
        ],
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
          ...(hasSiteId ? {} : { originalSiteId: "site-1" }),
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
    },
  );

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
    const route = "site-team-invitations";
    const input = {
      id: "test-delivery-unknown",
      body: { siteId: "site-1", email },
    };
    expect(await invite(route, input)).toMatchObject({
      status: 409,
      body: { invitationStatus: "delivery_unknown" },
    });
    expect(await invite(route, input)).toMatchObject({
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
    const route = "provider-managers";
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
    expect(await invite(route, input)).toMatchObject({ status: 502 });
    const provider = rows.get(key({ pk: "PROVIDER#provider-1", sk: "#META" }));
    if (!provider) throw new Error("Missing test provider");
    provider.status = "inactive";
    expect(await invite(route, input)).toMatchObject({
      status: 409,
      body: { error: "invitation_unavailable" },
    });
    expect(sendProviderInvitation).toHaveBeenCalledTimes(1);
  });

  it("rejects a Provider Manager request before writing if the Provider has no active Sites", async () => {
    seedSite();
    rows.delete(key({ pk: "PROVIDER#provider-1", sk: "SITE#site-1" }));
    const result = await invite("provider-managers", {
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
 * @param {{ supervisor?: boolean, body?: object, params?: Record<string,string>, query?: Record<string,string> }} [options]
 */
async function request(routeKey, options = {}) {
  const event = /** @type {any} */ ({
    routeKey,
    headers: {},
    requestContext: {
      requestId: "test-request",
      http: { method: routeKey.split(" ")[0] },
      authorizer: options.supervisor
        ? {
            jwt: { claims: { "cognito:groups": "compliance-supervisor" } },
          }
        : undefined,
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

/**
 * Issue an invitation through the path Training uses, without a session.
 * @param {string} resource
 * @param {{ id: string, body: Record<string, string> }} input
 */
async function invite(resource, { id, body }) {
  const response = await trainingProvisioning(
    /** @type {any} */ ({
      headers: {},
      requestContext: { requestId: "test-request", http: { method: "POST" } },
    }),
    /** @type {any} */ (resource),
    "training:test-session",
    id,
    body,
    false,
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
  if (command instanceof BatchGetCommand) {
    const keys = input.RequestItems["provisioning-test"].Keys;
    return {
      Responses: {
        "provisioning-test": keys
          .map((/** @type {Record<string, string>} */ k) => rows.get(key(k)))
          .filter(Boolean),
      },
    };
  }
  if (command instanceof GetCommand) return { Item: rows.get(key(input.Key)) };
  if (command instanceof PutCommand) {
    rows.set(key(input.Item), input.Item);
    return {};
  }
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

describe("training attendance and invitation reporting", () => {
  const ids = [
    "10000000-0000-4000-8000-000000000001",
    "10000000-0000-4000-8000-000000000002",
  ];
  const personId = "10000000-0000-4000-8000-000000000003";

  it("counts linked check-ins once under the current provider and shows session history", async () => {
    /** @param {Record<string, any>} row */
    const seed = (row) => rows.set(key(row), row);
    for (const [index, id] of ids.entries()) {
      const date = `2026-11-0${index + 1}`;
      seed({
        pk: "TRAINING_SESSIONS",
        sk: id,
        id,
        name: `Workshop ${index}`,
        date,
      });
      seed({
        pk: `TRAINING#${id}`,
        sk: "LIVE#ATTENDEE#one",
        checkedInAt: `${date}T20:00:00.000Z`,
        ...(index
          ? { corrections: { 0: { personId, status: "saved" } } }
          : { personId }),
        details: [
          { role: "Site team member", providerId: "former", siteId: "site-a" },
        ],
      });
      seed({
        pk: `TRAINING#${id}`,
        sk: "LIVE#ATTENDEE#unlinked",
        checkedInAt: `${date}T20:00:00.000Z`,
      });
    }
    seed({
      pk: "PEOPLE",
      sk: `PERSON#${personId}`,
      personId,
      name: "Sample Person",
      primaryProviderId: "current",
    });
    seed({
      pk: "PROVIDER_SEARCH#ACTIVE",
      sk: "former",
      providerId: "former",
      name: "Former",
    });
    seed({
      pk: "PROVIDER_SEARCH#ACTIVE",
      sk: "current",
      providerId: "current",
      name: "Current",
    });
    seed({
      pk: "SITE_SEARCH#ACTIVE",
      sk: "site-a",
      siteId: "site-a",
      siteName: "Sample Site",
      providerId: "former",
      providerName: "Former",
    });
    seed({
      pk: "SITE_SEARCH#ACTIVE",
      sk: "site-b",
      siteId: "site-b",
      siteName: "Second Site",
      providerId: "current",
      providerName: "Current",
    });
    const route = "GET /admin/v1/training";
    const summary = await request(route, {
      supervisor: true,
      query: { progress: "1" },
    });
    expect(summary.body.providers).toMatchObject([
      {
        providerId: "current",
        count: 1,
        latest: "2026-11-02T20:00:00.000Z",
        people: [],
      },
      { providerId: "former", count: 0 },
    ]);
    expect(summary.body.sites).toMatchObject([
      { siteId: "site-a", count: 1, latest: "2026-11-02T20:00:00.000Z" },
      { siteId: "site-b", count: 0 },
    ]);
    const detail = await request(route, {
      supervisor: true,
      query: { progress: "1", provider: "current" },
    });
    expect(detail.body.providers[0].people).toMatchObject([
      { personId, latest: "2026-11-02T20:00:00.000Z" },
    ]);
    const history = await request(route, {
      supervisor: true,
      query: { attendance: personId },
    });
    expect(
      history.body.attendance.map(
        (/** @type {{sessionId:string}} */ entry) => entry.sessionId,
      ),
    ).toEqual([...ids].reverse());
    send.mockClear();
    const reread = await request(route, {
      supervisor: true,
      query: { attendance: personId },
    });
    expect(reread.body).toEqual(history.body);
    expect(
      send.mock.calls
        .filter(([command]) => command instanceof QueryCommand)
        .map(([command]) => command.input.ExpressionAttributeValues?.[":pk"]),
    ).toEqual([`TRAINING_ATTENDANCE#${personId}`]);
  });

  it("links an older walk-in to a verified directory match without updating the person", async () => {
    const [id] = ids;
    const pk = `TRAINING#${id}`;
    const meta = { pk, sk: "#META", id, name: "Sample workshop", revision: 1 };
    rows.set(key(meta), meta);
    const person = {
      pk: "PEOPLE",
      sk: `PERSON#${personId}`,
      personId,
      status: "active",
      revision: 2,
      email,
    };
    rows.set(key(person), person);
    const attendee = {
      pk,
      sk: "LIVE#ATTENDEE#one",
      id: "one",
      revision: 1,
      details: [{ email }],
      originals: [],
      checkedInAt: "2026-11-01T20:00:00.000Z",
    };
    rows.set(key(attendee), attendee);
    const route = "GET /admin/v1/training";
    expect(
      (
        await request(route, {
          supervisor: true,
          query: { attendance: personId },
        })
      ).body.attendance,
    ).toEqual([]);
    const result = await request("POST /admin/v1/training", {
      supervisor: true,
      body: {
        sessionId: id,
        action: "linkAttendance",
        attendeeId: attendee.id,
        attendeeRevision: 1,
        personId,
        personRevision: 2,
        detailIndex: 0,
      },
    });
    expect(result.status).toBe(200);
    expect(rows.get(key(attendee))?.corrections).toEqual({
      0: { personId, status: "linked" },
    });
    expect(rows.get(key(person))).toEqual(person);
    expect(
      (
        await request(route, {
          supervisor: true,
          query: { attendance: personId },
        })
      ).body.attendance,
    ).toEqual([
      { sessionId: id, name: meta.name, checkedInAt: attendee.checkedInAt },
    ]);
  });

  it("reads the mail checkpoint when the attendee outcome is stale without resending", async () => {
    const [id] = ids;
    const pk = `TRAINING#${id}`;
    const meta = { pk, sk: "#META", id, revision: 5 };
    rows.set(key(meta), meta);
    const invitationId = "10000000-0000-4000-8000-000000000004";
    const attendeeId = "10000000-0000-4000-8000-000000000011";
    const attendee = {
      pk,
      sk: `LIVE#ATTENDEE#${attendeeId}`,
      id: attendeeId,
      invitationStatus: "pending",
      invitation: { id: invitationId, payload: { email } },
    };
    rows.set(key(attendee), attendee);
    const hash = createHash("sha256")
      .update(JSON.stringify([`training:${id}`, invitationId]))
      .digest("hex");
    const checkpoint = {
      pk: `PROVISIONING#${hash}`,
      sk: "#META",
      stage: "sending",
      deliveryStartedAt: Date.now(),
      updatedAt: "2026-11-03T20:00:00.000Z",
    };
    rows.set(key(checkpoint), checkpoint);
    const route = "GET /admin/v1/training/{sessionId}";
    const options = { supervisor: true, params: { sessionId: id } };
    const result = await request(route, options);
    expect(result.body.attendees).toMatchObject([
      { invitationStatus: "sending" },
    ]);
    rows.set(key(checkpoint), { ...checkpoint, stage: "complete" });
    send.mockClear();
    const poll = await request(route, {
      ...options,
      query: { revision: String(meta.revision), watchInvitations: attendeeId },
    });
    expect(poll.body).toEqual({
      unchanged: true,
      deliveryUpdates: [
        {
          id: attendeeId,
          invitationStatus: "accepted",
          invitedAt: checkpoint.updatedAt,
        },
      ],
    });
    expect(
      send.mock.calls.some(([command]) => command instanceof QueryCommand),
    ).toBe(false);
    expect(sendSiteInvitation).not.toHaveBeenCalled();
  });
});

it.each([0, 1, 2])(
  "handles a roster check-in with %i matching directory people",
  async (count) => {
    const affiliation = seedTrainingAffiliations();
    const sessionId = "1c252a9b-77ec-4d79-8450-d87be6468c85";
    const attendeeId = "a33407c5-a405-45cd-a607-f84de7ecfff6";
    const personIds = [
      "2c252a9b-77ec-4d79-8450-d87be6468c85",
      "3c252a9b-77ec-4d79-8450-d87be6468c85",
    ];
    const pk = `TRAINING#${sessionId}`;
    const details = {
      firstName: "Sample",
      lastName: "Manager",
      email,
      phone: "415-555-0199",
      role: "Site manager",
      provider: "Example Provider",
      program: "Example Program",
      siteName: "Example Site",
      ...affiliation,
    };
    for (const row of [
      {
        pk,
        sk: "#META",
        id: sessionId,
        status: "open",
        revision: 1,
        groupCount: 1,
        capacity: 5,
      },
      {
        pk: "TRAINING_SESSIONS",
        sk: sessionId,
        id: sessionId,
        name: "Test training",
        date: "2026-12-14",
      },
      { pk, sk: "ROSTER#0", people: [{ id: attendeeId, details: [details] }] },
      ...personIds.slice(0, count).map((personId) => ({
        pk: "PEOPLE",
        sk: `PERSON#${personId}`,
        personId,
        status: "active",
        revision: 1,
        firstName: details.firstName,
        lastName: details.lastName,
        email,
        primaryProviderId: affiliation.providerId,
      })),
    ])
      rows.set(key(row), row);
    const route = "POST /admin/v1/training";
    const body = {
      sessionId,
      action: "checkIn",
      attendeeId,
      details: [details],
    };
    let checkIn = await request(route, { supervisor: true, body });
    if (count === 2) {
      expect(checkIn).toMatchObject({
        status: 409,
        body: {
          error: "training_roster_person_ambiguous",
          candidates: personIds.map((personId) => ({ personId })),
        },
      });
      expect(rows.has(key({ pk, sk: `LIVE#ATTENDEE#${attendeeId}` }))).toBe(
        false,
      );
      const wrongPerson = await request(route, {
        supervisor: true,
        body: { ...body, personId: "4c252a9b-77ec-4d79-8450-d87be6468c85" },
      });
      expect(wrongPerson).toMatchObject({
        status: 409,
        body: { error: "training_person_mismatch" },
      });
      checkIn = await request(route, {
        supervisor: true,
        body: { ...body, personId: personIds[1] },
      });
    }
    expect(checkIn.status).toBe(201);
    const personId = personIds[count - 1];
    expect(checkIn.body.attendee.personId).toBe(personId);
    if (personId) {
      expect(rows.has(key({ pk, sk: `PERSON_ID#${personId}` }))).toBe(true);
      const history = await request("GET /admin/v1/training", {
        supervisor: true,
        query: { attendance: personId },
      });
      expect(history.body.attendance).toMatchObject([{ sessionId }]);
    }
    const replay = await request(route, { supervisor: true, body });
    expect(replay.status).toBe(200);
    expect(replay.body.attendee.personId).toBe(personId);
  },
);
