import {
  getPerson,
  personCreateRequest,
  personEmailChange,
  personPut,
  personRecord,
  validPersonContact,
} from "../lib/people.js";
import { assignmentsMatchingEmail } from "../lib/manager-identity.js";
import { sitePrimaryContactChange } from "../lib/site-primary-contact.js";
import { queryAllItems } from "../lib/query-all-items.js";
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { managerAssignmentChanges } from "../lib/site-manager-assignment.js";
import { randomUUID } from "node:crypto";
import { getDynamoTableName } from "../config.js";
import { ddb } from "../db.js";
import { jsonResponse } from "../http.js";
import {
  ADMIN_GROUPS,
  adminOnly,
  adminPrincipal,
  authorizeSiteChanges,
  siteAdminOnly,
} from "../lib/admin-auth.js";
import { emailHash, normalizeEmail } from "./setup-codes.js";

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const listManagerMemberships = (event) =>
  adminOnly(event, async () => {
    const siteId = event.pathParameters?.siteId ?? "";
    const tableName = getDynamoTableName();
    const [result, bindingsResult] = await Promise.all([
      ddb.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": `SITE#${siteId}`,
            ":prefix": "MANAGER_MEMBERSHIP#",
          },
        }),
      ),
      ddb.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": `SITE#${siteId}`,
            ":prefix": "DEVICE_BINDING#",
          },
        }),
      ),
    ]);
    const bindingCounts = new Map();
    for (const binding of bindingsResult.Items ?? []) {
      if (binding.status !== "active" || !binding.membershipId) continue;
      bindingCounts.set(
        binding.membershipId,
        Number(bindingCounts.get(binding.membershipId) ?? 0) + 1,
      );
    }
    return jsonResponse(200, {
      memberships: (result.Items ?? [])
        .filter((item) => item.status === "active")
        .map((item) => ({
          ...item,
          activeBindingCount: Number(bindingCounts.get(item.membershipId) ?? 0),
        })),
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const createManagerMembership = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async (body) => {
    const siteId = event.pathParameters?.siteId ?? "";
    let name = clean(body.name);
    let email = normalizeEmail(String(body.email ?? ""));
    const programId = clean(body.programId);
    let personId = clean(body.personId);
    const userId = clean(body.userId);
    const isSupervisor = adminPrincipal(event).role === ADMIN_GROUPS.supervisor;
    const tableName = getDynamoTableName();
    const actor = actorId(event);
    const creatingPerson = body.newPerson !== undefined;
    const input =
      typeof body.newPerson === "object" &&
      body.newPerson !== null &&
      !Array.isArray(body.newPerson)
        ? /** @type {Record<string, unknown>} */ (body.newPerson)
        : null;
    if (
      creatingPerson &&
      (!input ||
        personId ||
        userId ||
        programId ||
        !/^[a-zA-Z0-9_-]{16,128}$/.test(clean(body.requestId)))
    )
      return jsonResponse(400, { error: "invalid_request_id" });
    if (
      input &&
      !isSupervisor &&
      (input.primaryProviderId || input.primaryProgramId)
    )
      return jsonResponse(403, { error: "supervisor_required" });
    const newPerson = input
      ? personRecord({ ...input, siteManager: true })
      : null;
    if (newPerson && !validPersonContact(newPerson))
      return jsonResponse(400, { error: "invalid_person_contact" });
    if (personId && (body.userId || body.programId))
      return jsonResponse(400, { error: "invalid_program_staff" });
    let person = newPerson || (personId ? await getPerson(personId) : null);
    if (personId && (!person || person.status !== "active"))
      return jsonResponse(404, { error: "person_not_found" });
    if (person) {
      personId = person.personId;
      name = person.name;
      email = person.email;
    }
    if (!name || name.length > 200) {
      return jsonResponse(400, { error: "invalid_manager_name" });
    }
    if (!isPlausibleEmail(email) || email.length > 320) {
      return jsonResponse(400, { error: "invalid_manager_email" });
    }
    const siteResult = await ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: `SITE#${siteId}`, sk: "#META" },
      }),
    );
    if (!siteResult.Item || siteResult.Item.status === "inactive") {
      return jsonResponse(404, { error: "site_not_found" });
    }
    if ((userId && !programId) || (programId && !userId)) {
      return jsonResponse(400, { error: "invalid_program_staff" });
    }
    if (!isSupervisor) {
      const leadProgramId = String(siteResult.Item.leadProgramId || "");
      if (programId && programId !== leadProgramId) {
        return jsonResponse(403, { error: "site_assignment_required" });
      }
      if (person) {
        if (
          person.sources.some((/** @type {{pk:string,sk:string}} */ s) =>
            s.sk.startsWith("PROVIDER_MANAGER#"),
          )
        ) {
          return jsonResponse(403, { error: "supervisor_required" });
        }
        const foreignPrograms = person.sources.filter(
          (/** @type {{pk:string,sk:string}} */ s) =>
            s.pk.startsWith("PROGRAM#") && s.pk.slice(8) !== leadProgramId,
        );
        if (foreignPrograms.length) {
          return jsonResponse(403, { error: "site_assignment_required" });
        }
        const existingSites = [
          ...new Set(
            person.sources
              .filter((/** @type {{pk:string,sk:string}} */ s) =>
                s.pk.startsWith("SITE#"),
              )
              .map((/** @type {{pk:string,sk:string}} */ s) => s.pk.slice(5)),
          ),
        ];
        if (existingSites.length) {
          const denied = await authorizeSiteChanges(event, existingSites);
          if (denied) return denied;
        }
      }
    }
    const request = newPerson
      ? await personCreateRequest(
          actor,
          siteId,
          clean(body.requestId),
          newPerson,
          isSupervisor && input?.allowSharedEmail === true,
        )
      : null;
    const replay = async () => {
      const prior = await request?.read();
      if (!prior) return null;
      if (prior.fingerprint !== request?.fingerprint)
        return jsonResponse(409, { error: "idempotency_key_conflict" });
      const [profile, { Item: membership }] = await Promise.all([
        getPerson(prior.personId),
        ddb.send(
          new GetCommand({
            TableName: tableName,
            Key: {
              pk: `SITE#${siteId}`,
              sk: `MANAGER_MEMBERSHIP#${prior.membershipId}`,
            },
            ConsistentRead: true,
          }),
        ),
      ]);
      return profile?.status === "active" &&
        membership?.status === "active" &&
        membership.personId === profile.personId
        ? jsonResponse(200, { person: profile, membership })
        : jsonResponse(409, { error: "manager_membership_conflict" });
    };
    const prior = request ? await replay() : null;
    if (prior) return prior;
    const emailChange = newPerson ? await personEmailChange(email) : null;
    if (
      emailChange?.matches.length &&
      !(isSupervisor && input?.allowSharedEmail === true)
    )
      return (
        (await replay()) || jsonResponse(409, { error: "person_email_in_use" })
      );
    /** @type {NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>} */
    const affiliationChecks = [];
    for (const [id, prefix] of [
      [newPerson?.primaryProviderId, "PROVIDER"],
      [newPerson?.primaryProgramId, "PROGRAM"],
    ]) {
      if (!id) continue;
      affiliationChecks.push({
        ConditionCheck: {
          TableName: tableName,
          Key: { pk: `${prefix}#${id}`, sk: "#META" },
          ConditionExpression: "#status = :active",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":active": "active" },
        },
      });
    }
    const now = new Date().toISOString();
    const membershipId = randomUUID();

    let assignmentChanges;
    try {
      assignmentChanges = await managerAssignmentChanges(
        tableName,
        siteId,
        programId,
        userId,
        true,
        now,
      );
    } catch (error) {
      if (error instanceof Error && error.message === "program_user_not_found")
        return jsonResponse(404, { error: "program_user_not_found" });
      throw error;
    }
    if (!person) {
      personId = String(
        assignmentChanges.find((change) => change.Put?.Item?.personId)?.Put
          ?.Item?.personId || "",
      );
      person = await getPerson(personId);
      if (person) {
        name = person.name;
        email = person.email;
      }
    }
    const verifier = await emailHash(email);
    const personSources = person ? [...person.sources] : [];
    for (const change of assignmentChanges)
      if (change.Put?.Item && person) {
        const row = change.Put.Item;
        row.personId = personId;
        if (
          !personSources.some(
            (source) => source.pk === row.pk && source.sk === row.sk,
          )
        )
          personSources.push({ pk: row.pk, sk: row.sk });
      }
    const membership = {
      pk: `SITE#${siteId}`,
      sk: `MANAGER_MEMBERSHIP#${membershipId}`,
      type: "managerMembership",
      entityType: "MANAGER_MEMBERSHIP",
      membershipId,
      siteId,
      ...(programId ? { programId } : {}),
      ...(userId ? { userId } : {}),
      ...(person
        ? {
            personId,
            firstName: person.firstName,
            lastName: person.lastName,
            phone: person.phone,
            phoneExtension: person.phoneExtension,
          }
        : {}),
      name,
      email,
      emailHash: verifier,
      role: "manager",
      status: "active",
      generation: 1,
      createdAt: now,
      createdBy: actor,
      updatedAt: now,
      updatedBy: actor,
    };
    const primaryChange = await sitePrimaryContactChange(
      tableName,
      siteId,
      now,
      { add: membership },
    );
    const updatedPerson = person && {
      ...person,
      siteManager: true,
      sources: [...personSources, { pk: membership.pk, sk: membership.sk }],
      revision: randomUUID(),
    };
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            ...assignmentChanges,
            ...(updatedPerson
              ? [
                  personPut(
                    updatedPerson,
                    newPerson ? undefined : person?.revision,
                  ),
                ]
              : []),
            ...(request && emailChange
              ? [
                  request.write(personId, membershipId),
                  emailChange.write,
                  ...affiliationChecks,
                ]
              : []),
            ...(userId
              ? [
                  put(tableName, {
                    pk: `SITE#${siteId}`,
                    sk: `MANAGER_USER#${userId}`,
                    membershipId,
                    userId,
                  }),
                ]
              : []),
            ...(person
              ? [
                  put(tableName, {
                    pk: `SITE#${siteId}`,
                    sk: `MANAGER_PERSON#${personId}`,
                    membershipId,
                    personId,
                  }),
                ]
              : []),
            put(tableName, membership),
            put(tableName, {
              pk: `SITE#${siteId}`,
              sk: `MANAGER_EMAIL#${verifier}`,
              type: "managerMembershipEmail",
              membershipId,
              siteId,
              createdAt: now,
            }),
            put(tableName, {
              pk: `MANAGER_EMAIL#${verifier}`,
              sk: `SITE#${siteId}#MEMBERSHIP#${membershipId}`,
              type: "managerMembershipDirectory",
              membershipId,
              siteId,
              status: "active",
              createdAt: now,
            }),
            put(tableName, {
              pk: `SITE#${siteId}`,
              sk: `AUDIT#${now}#${randomUUID()}`,
              type: "siteAuditEvent",
              eventType: "manager_membership_created",
              siteId,
              membershipId,
              actor,
              createdAt: now,
            }),
            primaryChange,
          ],
        }),
      );
    } catch (error) {
      if (isTransactionConflict(error)) {
        if (request) {
          const completed = await replay();
          if (completed) return completed;
          if (
            (await personEmailChange(email)).matches.length &&
            !(isSupervisor && input?.allowSharedEmail === true)
          )
            return jsonResponse(409, { error: "person_email_in_use" });
        }
        return jsonResponse(409, { error: "manager_membership_exists" });
      }
      throw error;
    }
    return jsonResponse(201, {
      membership,
      ...(newPerson ? { person: updatedPerson } : {}),
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const updateManagerMembership = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async (body) => {
    const siteId = event.pathParameters?.siteId ?? "";
    const membershipId = event.pathParameters?.membershipId ?? "";
    const name = clean(body.name);
    const email = normalizeEmail(String(body.email ?? ""));
    if (!name || name.length > 200) {
      return jsonResponse(400, { error: "invalid_manager_name" });
    }
    if (!isPlausibleEmail(email) || email.length > 320) {
      return jsonResponse(400, { error: "invalid_manager_email" });
    }
    const tableName = getDynamoTableName();
    const currentResult = await ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: {
          pk: `SITE#${siteId}`,
          sk: `MANAGER_MEMBERSHIP#${membershipId}`,
        },
      }),
    );
    const current = currentResult.Item;
    if (!current || current.status !== "active") {
      return jsonResponse(404, { error: "manager_membership_not_found" });
    }
    if (current.personId) {
      const person = await getPerson(current.personId);
      if (!person || person.name !== name || person.email !== email)
        return jsonResponse(409, { error: "edit_person_contact" });
      return jsonResponse(200, { membership: current });
    }
    const principal = adminPrincipal(event);
    if (
      principal.role !== ADMIN_GROUPS.supervisor &&
      email !== normalizeEmail(String(current.email ?? ""))
    ) {
      return jsonResponse(403, { error: "supervisor_required" });
    }
    const nextHash = await emailHash(email);
    const now = new Date().toISOString();
    const actor = actorId(event);
    const hashChanged = nextHash !== current.emailHash;
    const update = {
      Update: {
        TableName: tableName,
        Key: { pk: current.pk, sk: current.sk },
        UpdateExpression:
          "SET #name = :name, email = :email, emailHash = :emailHash, updatedAt = :now, updatedBy = :actor",
        ConditionExpression: "#status = :active",
        ExpressionAttributeNames: { "#name": "name", "#status": "status" },
        ExpressionAttributeValues: {
          ":name": name,
          ":email": email,
          ":emailHash": nextHash,
          ":now": now,
          ":actor": actor,
          ":active": "active",
        },
      },
    };
    /** @type {import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]} */
    const items = [update];
    if (hashChanged) {
      items.push(
        {
          Delete: {
            TableName: tableName,
            Key: {
              pk: `SITE#${siteId}`,
              sk: `MANAGER_EMAIL#${current.emailHash}`,
            },
            ConditionExpression: "membershipId = :membershipId",
            ExpressionAttributeValues: { ":membershipId": membershipId },
          },
        },
        {
          Delete: {
            TableName: tableName,
            Key: {
              pk: `MANAGER_EMAIL#${current.emailHash}`,
              sk: `SITE#${siteId}#MEMBERSHIP#${membershipId}`,
            },
            ConditionExpression: "membershipId = :membershipId",
            ExpressionAttributeValues: { ":membershipId": membershipId },
          },
        },
        put(tableName, {
          pk: `SITE#${siteId}`,
          sk: `MANAGER_EMAIL#${nextHash}`,
          type: "managerMembershipEmail",
          membershipId,
          siteId,
          createdAt: now,
        }),
        put(tableName, {
          pk: `MANAGER_EMAIL#${nextHash}`,
          sk: `SITE#${siteId}#MEMBERSHIP#${membershipId}`,
          type: "managerMembershipDirectory",
          membershipId,
          siteId,
          status: "active",
          createdAt: now,
        }),
      );
    }
    items.push(
      put(tableName, {
        pk: `SITE#${siteId}`,
        sk: `AUDIT#${now}#${randomUUID()}`,
        type: "siteAuditEvent",
        eventType: "manager_membership_updated",
        siteId,
        membershipId,
        actor,
        createdAt: now,
      }),
    );
    try {
      items.push(
        await sitePrimaryContactChange(tableName, siteId, now, {
          removeMembershipId: membershipId,
          add: { ...current, name, email, emailHash: nextHash, updatedAt: now },
        }),
      );
      await ddb.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (error) {
      if (isTransactionConflict(error)) {
        return jsonResponse(409, { error: "manager_membership_conflict" });
      }
      throw error;
    }
    return jsonResponse(200, {
      membership: {
        ...current,
        name,
        email,
        emailHash: nextHash,
        updatedAt: now,
        updatedBy: actor,
      },
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const deactivateManagerMembership = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async () => {
    const siteId = event.pathParameters?.siteId ?? "";
    const membershipId = event.pathParameters?.membershipId ?? "";
    const result = await deactivateManagerMembershipRecord({
      siteId,
      membershipId,
      actor: actorId(event),
    });
    if (!result) {
      return jsonResponse(404, { error: "manager_membership_not_found" });
    }
    if (result.error) {
      return jsonResponse(409, { error: result.error });
    }
    return jsonResponse(200, result);
  });

/**
 * Deactivate one manager membership and revoke its active manager bindings.
 * Returns null when the membership is already absent or inactive.
 * @param {{ siteId: string, membershipId: string, actor: string, expectedUserId?: string }} input
 */
export async function deactivateManagerMembershipRecord({
  siteId,
  membershipId,
  actor,
  expectedUserId,
}) {
  const tableName = getDynamoTableName();
  const result = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: {
        pk: `SITE#${siteId}`,
        sk: `MANAGER_MEMBERSHIP#${membershipId}`,
      },
    }),
  );
  const membership = result.Item;
  if (!membership || membership.status !== "active") {
    return null;
  }
  // Older memberships can identify staff only by email. Resolve the matching
  // projection so removing access cannot leave a second, ghost manager row.
  if ((!membership.userId || !membership.programId) && membership.email) {
    const assignments = await queryAllItems({
      TableName: tableName,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: {
        ":pk": `SITE#${siteId}`,
        ":prefix": "ASSIGNED_USER#",
      },
      ConsistentRead: true,
    });
    const matches = await assignmentsMatchingEmail(
      tableName,
      assignments.Items || [],
      String(membership.email),
    );
    if (
      matches.length > 1 ||
      (membership.userId &&
        matches.length === 1 &&
        matches[0].userId !== membership.userId) ||
      (expectedUserId &&
        (matches.length !== 1 || matches[0].userId !== expectedUserId))
    )
      return { error: "ambiguous_manager_identity" };
    if (matches.length === 1) {
      membership.userId = matches[0].userId;
      membership.programId = matches[0].programId;
    }
  }
  if (expectedUserId && membership.userId !== expectedUserId)
    return { error: "ambiguous_manager_identity" };
  const now = new Date().toISOString();
  const bindingsResult = await ddb.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: {
        ":pk": `SITE#${siteId}`,
        ":prefix": "DEVICE_BINDING#",
      },
    }),
  );
  const bindings = (bindingsResult.Items ?? []).filter(
    (binding) =>
      binding.status === "active" &&
      binding.membershipId === membershipId &&
      binding.accessLevel === "manager",
  );
  if (bindings.length > 30) {
    return { error: "membership_binding_limit_exceeded" };
  }
  const assignmentChanges = await managerAssignmentChanges(
    tableName,
    siteId,
    String(membership.programId || ""),
    String(membership.userId || ""),
    false,
    now,
  );
  const primaryChange = await sitePrimaryContactChange(tableName, siteId, now, {
    removeUserId: membership.userId,
    removeMembershipId: membershipId,
    removeEmail: membership.email,
  });
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          ...assignmentChanges,
          ...(membership.personId
            ? [
                {
                  Delete: {
                    TableName: tableName,
                    Key: {
                      pk: `SITE#${siteId}`,
                      sk: `MANAGER_PERSON#${membership.personId}`,
                    },
                  },
                },
              ]
            : []),
          ...(membership.userId
            ? [
                {
                  Delete: {
                    TableName: tableName,
                    Key: {
                      pk: `SITE#${siteId}`,
                      sk: `MANAGER_USER#${membership.userId}`,
                    },
                    ConditionExpression:
                      "attribute_not_exists(pk) OR membershipId = :member",
                    ExpressionAttributeValues: { ":member": membershipId },
                  },
                },
              ]
            : []),
          {
            Update: {
              TableName: tableName,
              Key: { pk: membership.pk, sk: membership.sk },
              UpdateExpression:
                "SET #status = :inactive, generation = generation + :one, deactivatedAt = :now, deactivatedBy = :actor, updatedAt = :now, updatedBy = :actor",
              ConditionExpression: "#status = :active",
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: {
                ":active": "active",
                ":inactive": "inactive",
                ":one": 1,
                ":now": now,
                ":actor": actor,
              },
            },
          },
          {
            Delete: {
              TableName: tableName,
              Key: {
                pk: `SITE#${siteId}`,
                sk: `MANAGER_EMAIL#${membership.emailHash}`,
              },
              ConditionExpression: "membershipId = :membershipId",
              ExpressionAttributeValues: { ":membershipId": membershipId },
            },
          },
          {
            Delete: {
              TableName: tableName,
              Key: {
                pk: `MANAGER_EMAIL#${membership.emailHash}`,
                sk: `SITE#${siteId}#MEMBERSHIP#${membershipId}`,
              },
              ConditionExpression: "membershipId = :membershipId",
              ExpressionAttributeValues: { ":membershipId": membershipId },
            },
          },
          ...bindings.flatMap((binding) =>
            managerBindingRevocationItems(tableName, binding, now, actor),
          ),
          put(tableName, {
            pk: `SITE#${siteId}`,
            sk: `AUDIT#${now}#${randomUUID()}`,
            type: "siteAuditEvent",
            eventType: "manager_membership_deactivated",
            siteId,
            membershipId,
            revokedBindingCount: bindings.length,
            actor,
            createdAt: now,
          }),
          primaryChange,
        ],
      }),
    );
  } catch (error) {
    if (isTransactionConflict(error)) {
      return { error: "manager_membership_conflict" };
    }
    throw error;
  }
  return {
    deactivated: true,
    membershipId,
    revokedBindingCount: bindings.length,
  };
}

/** @param {string} tableName @param {Record<string, any>} binding @param {string} now @param {string} actor */
function managerBindingRevocationItems(tableName, binding, now, actor) {
  const bindingId = String(binding.bindingId);
  const nextGeneration = Number(binding.tokenGeneration ?? 0) + 1;
  return [
    revokedBindingUpdate(
      tableName,
      binding.pk,
      binding.sk,
      nextGeneration,
      now,
      actor,
    ),
    revokedBindingUpdate(
      tableName,
      `SITE#${binding.siteId}`,
      `DEVICE#${bindingId}`,
      nextGeneration,
      now,
      actor,
    ),
    {
      Update: {
        TableName: tableName,
        Key: {
          pk: `PHYSICAL_DEVICE#${binding.physicalDeviceId}`,
          sk: `BINDING#${bindingId}`,
        },
        UpdateExpression:
          "SET #status = :revoked, revokedAt = :now, updatedAt = :now",
        ConditionExpression:
          "attribute_exists(pk) AND (attribute_not_exists(#status) OR #status <> :revoked)",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":revoked": "revoked", ":now": now },
      },
    },
  ];
}

/** @param {string} tableName @param {string} pk @param {string} sk @param {number} nextGeneration @param {string} now @param {string} actor */
function revokedBindingUpdate(tableName, pk, sk, nextGeneration, now, actor) {
  return {
    Update: {
      TableName: tableName,
      Key: { pk, sk },
      UpdateExpression:
        "SET #status = :revoked, revokedAt = :now, updatedAt = :now, revokedReason = :reason, revokedBy = :actor, tokenGeneration = :next",
      ConditionExpression:
        "attribute_exists(pk) AND (attribute_not_exists(#status) OR #status <> :revoked)",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":revoked": "revoked",
        ":reason": "manager_membership_deactivated",
        ":actor": actor,
        ":now": now,
        ":next": nextGeneration,
      },
    },
  };
}

/**
 * @param {string} tableName
 * @param {Record<string, unknown>} Item
 * @returns {Record<string, unknown>}
 */
function put(tableName, Item) {
  return {
    Put: {
      TableName: tableName,
      Item,
      ConditionExpression:
        "attribute_not_exists(pk) AND attribute_not_exists(sk)",
    },
  };
}

/**
 * @param {import("aws-lambda").APIGatewayProxyEventV2} event
 * @returns {string}
 */
function actorId(event) {
  return String(
    /** @type {any} */ (event.requestContext)?.authorizer?.jwt?.claims?.sub ??
      "central-admin",
  );
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function clean(value) {
  return String(value ?? "").trim();
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isPlausibleEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isTransactionConflict(error) {
  return (
    error instanceof Error && error.name === "TransactionCanceledException"
  );
}
