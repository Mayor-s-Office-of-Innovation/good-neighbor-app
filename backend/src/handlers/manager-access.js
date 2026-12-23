import { reflectEnrollmentRevocations } from "../lib/provider-enrollment.js";
import {
  provisioningCheckpoint,
  provisioningOperation,
  provisioningSiteCondition,
} from "../lib/provisioning-operation.js";
import { provisioningVerifier } from "./setup-codes.js";
import {
  enrollmentLookupExpiry,
  retireEnrollmentLookup,
} from "./enrollment-retention.js";
import {
  generateEnrollmentCode,
  enrollmentCodeVerifier,
} from "./enrollment-codes.js";
import { providerInvitationAuthority } from "../lib/provider-invitation-authority.js";
import { personEmailChange, personRecord, personPut } from "../lib/people.js";
import { sitePrimaryContactChange } from "../lib/site-primary-contact.js";
import { emailHash, normalizeEmail } from "./setup-codes.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { URLSearchParams } from "node:url";
import {
  GetCommand,
  QueryCommand,
  BatchGetCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { getDynamoTableName } from "../config.js";
import { queryAllItems } from "../lib/query-all-items.js";
import { ddb } from "../db.js";
import { jsonResponse, readJsonBody } from "../http.js";
import { publicDeviceSessions } from "../lib/device-context-sessions.js";
import {
  deriveAccessLevel,
  deriveActorId,
  deriveSiteId,
} from "../lib/principal.js";

const GRANT_TTL_MS = 8 * 60 * 60 * 1000;
const MANAGER_HOURLY_LIMIT = 100;
const SITE_HOURLY_LIMIT = 200;

/** Create one short-lived general-access enrollment grant. */
/** @param {import("aws-lambda").APIGatewayProxyEventV2WithJWTAuthorizer} event */
export const createStaffGrant = async (event) => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await createStaffGrantAttempt(event);
    if (
      response.statusCode !== 409 ||
      JSON.parse(String(response.body)).error !==
        "staff_grant_create_conflict" ||
      attempt === 4
    )
      return response;
    // Contention is not a rate-limit decision. Re-read the rolling window
    // after a competing transaction wins, with bounded jittered backoff.
    await new Promise((resolve) =>
      setTimeout(resolve, (attempt + 1) * 10 + Math.random() * 20),
    );
  }
  throw new Error("Unreachable staff grant retry state");
};

/** @param {import("aws-lambda").APIGatewayProxyEventV2WithJWTAuthorizer} event */
const createStaffGrantAttempt = async (event) => {
  const operation = provisioningOperation(event);
  if (!operation && deriveAccessLevel(event) !== "manager") {
    return jsonResponse(403, { error: "manager_access_required" });
  }
  let body;
  try {
    body = /** @type {Record<string, unknown>} */ (readJsonBody(event) ?? {});
  } catch {
    return jsonResponse(400, { error: "invalid_json" });
  }
  const label = String(body.label ?? "")
    .trim()
    .slice(0, 100);
  if (!label) return jsonResponse(400, { error: "device_label_required" });

  const siteId = operation
    ? (event.pathParameters?.siteId ?? "")
    : deriveSiteId(event);
  const issuerBindingId = operation ? "" : deriveActorId(event);
  const actor = operation?.actor ?? `binding:${issuerBindingId}`;
  const tableName = getDynamoTableName();
  const now = new Date();
  const nowIso = now.toISOString();
  const hourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
  // Read the guard BEFORE counting. Any issuance committed during/after the
  // paginated snapshot changes its version and makes our transaction retry.
  const guardKey = { pk: `SITE#${siteId}`, sk: "STAFF_GRANT_ISSUANCE#VERSION" };
  const guard = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: guardKey,
      ConsistentRead: true,
    }),
  );
  const version = guard.Item?.version;
  const [siteResult, issuerResult, recent, recentProvisionedManagers] =
    await Promise.all([
      get(tableName, `SITE#${siteId}`, "#META", Boolean(operation)),
      operation
        ? null
        : get(tableName, `SITE#${siteId}`, `DEVICE_BINDING#${issuerBindingId}`),
      recentStaffGrants(tableName, siteId, hourAgo),
      operation
        ? recentStaffGrants(tableName, siteId, hourAgo, "MANAGER_GRANT#")
        : [],
    ]);
  const site = siteResult.Item;
  const issuer = issuerResult?.Item;
  if (!site || site.status === "inactive") {
    return jsonResponse(404, { error: "site_not_found" });
  }
  if (
    !operation &&
    (!issuer || issuer.status !== "active" || issuer.accessLevel !== "manager")
  ) {
    return jsonResponse(403, { error: "manager_access_required" });
  }

  recent.push(
    ...recentProvisionedManagers.filter(
      (grant) => grant.issuerAuthorityScope === "provisioning",
    ),
  );
  if (recent.length >= SITE_HOURLY_LIMIT) {
    return jsonResponse(429, { error: "site_grant_rate_limited" });
  }
  if (
    recent.filter(
      (item) =>
        item.issuedBy === actor ||
        (!operation && item.issuedByBindingId === issuerBindingId),
    ).length >= MANAGER_HOURLY_LIMIT
  ) {
    return jsonResponse(429, { error: "manager_grant_rate_limited" });
  }

  const accessLevel = body.accessLevel ?? "general";
  if (!["general", "manager"].includes(String(accessLevel)))
    return jsonResponse(400, { error: "invalid_invitation_role" });
  const providerAuthority =
    issuer?.authorityScope === "provider"
      ? await providerInvitationAuthority(
          tableName,
          { ...site, siteId },
          issuer,
        )
      : null;
  if (issuer?.authorityScope === "provider" && !providerAuthority)
    return jsonResponse(403, { error: "manager_access_required" });
  if (accessLevel === "manager" && !providerAuthority && !operation)
    return jsonResponse(403, { error: "provider_manager_required" });
  const firstName = String(body.firstName ?? "").trim();
  const lastName = String(body.lastName ?? "").trim();
  const name = `${firstName} ${lastName}`;
  const email = normalizeEmail(String(body.email ?? ""));
  if (
    accessLevel === "manager" &&
    (!firstName ||
      !lastName ||
      firstName.length > 100 ||
      lastName.length > 100 ||
      email.length > 320 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
  )
    return jsonResponse(400, { error: "invalid_manager_contact" });
  const serviceSiteCheck = provisioningSiteCondition(
    tableName,
    siteId,
    Number(site.siteCredentialGeneration ?? 0),
  );
  /** @type {NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>} */
  const assignmentWrites = [];
  const providerChecks = providerAuthority?.checks.slice(1) ?? [];
  let membership;
  let primaryChange;
  if ((operation?.reuseMembership || !operation) && accessLevel === "manager") {
    const { Items = [] } = await queryAllItems({
      TableName: tableName,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: {
        ":pk": `SITE#${siteId}`,
        ":prefix": "MANAGER_MEMBERSHIP#",
      },
      ConsistentRead: true,
    });
    const matches = Items.filter(
      (item) =>
        item.status === "active" && normalizeEmail(item.email ?? "") === email,
    );
    if (matches.length > 1)
      return jsonResponse(409, {
        error: operation
          ? "training_ambiguous_membership"
          : "manager_identity_review_required",
      });
    membership = matches.find(
      (item) =>
        operation?.reuseMembership ||
        (item.personId &&
          String(item.firstName ?? "")
            .trim()
            .toLowerCase() === firstName.toLowerCase() &&
          String(item.lastName ?? "")
            .trim()
            .toLowerCase() === lastName.toLowerCase()),
    );
    if (matches.length && !membership)
      return jsonResponse(409, { error: "manager_email_already_assigned" });

    if (membership) {
      assignmentWrites.push({
        ConditionCheck: {
          TableName: tableName,
          Key: { pk: membership.pk, sk: membership.sk },
          ConditionExpression: "#status = :active AND email = :email",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":active": "active",
            ":email": membership.email,
          },
        },
      });
    }
  }
  if (accessLevel === "manager" && !membership) {
    const membershipId = randomUUID();
    const verifier = await emailHash(email);
    const emailChange = await personEmailChange(email);
    const candidate =
      emailChange.matches.length === 1 ? emailChange.matches[0] : null;
    const relationship =
      candidate &&
      String(candidate.firstName ?? "")
        .trim()
        .toLowerCase() === firstName.toLowerCase() &&
      String(candidate.lastName ?? "")
        .trim()
        .toLowerCase() === lastName.toLowerCase()
        ? await invitationPersonRelationship(
            tableName,
            { ...site, siteId },
            candidate,
          )
        : null;
    if (emailChange.matches.length && !relationship)
      return jsonResponse(409, { error: "manager_identity_review_required" });
    const person =
      candidate && relationship
        ? candidate
        : personRecord({
            firstName,
            lastName,
            email,
            siteManager: true,
          });
    membership = {
      pk: `SITE#${siteId}`,
      sk: `MANAGER_MEMBERSHIP#${membershipId}`,
      type: "managerMembership",
      entityType: "MANAGER_MEMBERSHIP",
      membershipId,
      siteId,
      personId: person.personId,
      firstName: person.firstName,
      lastName: person.lastName,
      name: person.name,
      email,
      phone: person.phone,
      phoneExtension: person.phoneExtension,
      emailHash: verifier,
      role: "manager",
      status: "active",
      generation: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      createdBy: actor,
      updatedBy: actor,
    };
    const nextPerson = {
      ...person,
      siteManager: true,
      sources: [...person.sources, { pk: membership.pk, sk: membership.sk }],
      revision: randomUUID(),
    };
    for (const check of relationship ?? []) {
      const existing = providerChecks.find(
        ({ ConditionCheck }) =>
          ConditionCheck.Key.pk === check.Key?.pk &&
          ConditionCheck.Key.sk === check.Key?.sk,
      )?.ConditionCheck;
      if (!existing) {
        assignmentWrites.push({ ConditionCheck: check });
        continue;
      }
      // DynamoDB allows only one operation per item in a transaction.
      existing.ConditionExpression = `(${existing.ConditionExpression}) AND (${check.ConditionExpression})`;
      Object.assign(
        existing.ExpressionAttributeNames,
        check.ExpressionAttributeNames,
      );
      Object.assign(
        existing.ExpressionAttributeValues,
        check.ExpressionAttributeValues,
      );
    }
    assignmentWrites.push(
      personPut(nextPerson, relationship ? person.revision : undefined),
      emailChange.write,
      put(tableName, membership),
      put(tableName, {
        pk: `SITE#${siteId}`,
        sk: `MANAGER_PERSON#${person.personId}`,
        membershipId,
        personId: person.personId,
      }),
      put(tableName, {
        pk: `SITE#${siteId}`,
        sk: `MANAGER_EMAIL#${verifier}`,
        type: "managerMembershipEmail",
        membershipId,
        siteId,
        createdAt: nowIso,
      }),
      put(tableName, {
        pk: `MANAGER_EMAIL#${verifier}`,
        sk: `SITE#${siteId}#MEMBERSHIP#${membershipId}`,
        type: "managerMembershipDirectory",
        membershipId,
        siteId,
        status: "active",
        createdAt: nowIso,
      }),
      put(tableName, {
        pk: `SITE#${siteId}`,
        sk: `AUDIT#${nowIso}#${randomUUID()}`,
        type: "siteAuditEvent",
        eventType: "manager_membership_created",
        siteId,
        membershipId,
        actor,
        createdAt: nowIso,
      }),
    );
    const primary = await sitePrimaryContactChange(tableName, siteId, nowIso, {
      add: membership,
    });
    const check = operation ? serviceSiteCheck : providerAuthority?.siteCheck;
    if (!check)
      return jsonResponse(403, { error: "provider_manager_required" });
    primaryChange = {
      Update: {
        ...primary.Update,
        ConditionExpression:
          `${primary.Update.ConditionExpression} AND (${check.ConditionExpression})` +
          (relationship ? " AND providerId = :identityProvider" : ""),
        ExpressionAttributeNames: {
          ...check.ExpressionAttributeNames,
        },
        ExpressionAttributeValues: {
          ...primary.Update.ExpressionAttributeValues,
          ...check.ExpressionAttributeValues,
          ...(relationship ? { ":identityProvider": site.providerId } : {}),
        },
      },
    };
  }
  const grantId = randomUUID();
  const token = operation
    ? await provisioningVerifier("invite", grantId)
    : randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const code = operation ? null : await generateEnrollmentCode();
  const codeHash = code ? await enrollmentCodeVerifier(code) : undefined;
  const expiresAt = new Date(now.getTime() + GRANT_TTL_MS).toISOString();
  const managedInvitation = operation && membership;
  const currentKey = managedInvitation
    ? `MANAGER_GRANT_CURRENT#${managedInvitation.membershipId}`
    : null;
  const current = currentKey
    ? (await get(tableName, `SITE#${siteId}`, currentKey, true)).Item
    : null;
  const prior =
    current &&
    current.expiresAt > nowIso &&
    current.grantPk === `SITE#${siteId}` &&
    current.grantSk
      ? (await get(tableName, current.grantPk, current.grantSk, true)).Item
      : null;
  // An email that was never submitted can be replaced safely. Replacing a
  // displayed code requires explicit confirmation because someone may hold it.
  const replace =
    prior?.status === "pending" &&
    ((operation?.reuseMembership && prior.deliveryStatus === "failed") ||
      (operation?.reuseMembership &&
        body.replaceScreenInvite === "yes" &&
        prior.deliveryChannel === "screen"))
      ? prior
      : null;
  if (current?.expiresAt > nowIso && !replace)
    return jsonResponse(409, {
      error: !operation?.reuseMembership
        ? "invitation_creation_conflict"
        : prior?.deliveryChannel === "screen" && prior.status === "pending"
          ? "training_invite_screen_pending"
          : "training_invite_pending",
    });

  const grant = {
    pk: `SITE#${siteId}`,
    sk: `${managedInvitation ? "MANAGER_GRANT" : "STAFF_GRANT"}#${nowIso}#${grantId}`,
    type: "enrollmentGrant",
    entityType: "ENROLLMENT_GRANT",
    grantId,
    siteId,
    accessLevel,
    ...(membership
      ? {
          membershipId: membership.membershipId,
          membershipGeneration: Number(membership.generation ?? 1),
          issuedTo: email,
          ...(operation ? { recipientName: name } : {}),
        }
      : operation
        ? { issuedTo: email }
        : {}),
    ...(providerAuthority?.snapshot || {}),
    label,
    tokenHash,
    ...(codeHash ? { codeHash } : {}),
    status: "pending",
    ...(managedInvitation
      ? {
          deliveryMode: "link",
          deliveryChannel: "email",
          deliveryStatus: "queued",
        }
      : {}),
    issuedBy: actor,
    ...(operation
      ? {
          issuerAuthorityScope: "provisioning",
          siteCredentialGeneration: Number(site.siteCredentialGeneration ?? 0),
        }
      : { issuedByBindingId: issuerBindingId }),
    ...(!providerAuthority && !operation
      ? {
          issuerAuthorityScope: "site",
          issuerMembershipId: issuer?.membershipId,
          issuerMembershipGeneration: Number(issuer?.membershipGeneration ?? 0),
          siteCredentialGeneration: Number(site.siteCredentialGeneration ?? 0),
        }
      : {}),
    createdAt: nowIso,
    expiresAt,
  };
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          put(tableName, grant),
          ...assignmentWrites,
          put(tableName, {
            pk: `ENROLLMENT_TOKEN#${tokenHash}`,
            sk: "#META",
            type: "enrollmentGrantToken",
            grantPk: grant.pk,
            grantSk: grant.sk,
            grantId,
            siteId,
            expiresAt: enrollmentLookupExpiry(expiresAt),
          }),
          operation
            ? primaryChange || { ConditionCheck: serviceSiteCheck }
            : providerAuthority
              ? providerAuthority.checks[0]
              : {
                  ConditionCheck: {
                    TableName: tableName,
                    Key: { pk: issuer?.pk, sk: issuer?.sk },
                    ConditionExpression:
                      "#status = :active AND accessLevel = :manager",
                    ExpressionAttributeNames: { "#status": "status" },
                    ExpressionAttributeValues: {
                      ":active": "active",
                      ":manager": "manager",
                    },
                  },
                },
          {
            Put: {
              TableName: tableName,
              Item: {
                ...guardKey,
                entityType: "STAFF_GRANT_ISSUANCE_VERSION",
                version: randomUUID(),
              },
              ConditionExpression:
                version === undefined
                  ? "attribute_not_exists(pk)"
                  : "#version = :version",
              ...(version === undefined
                ? {}
                : {
                    ExpressionAttributeNames: { "#version": "version" },
                    ExpressionAttributeValues: { ":version": version },
                  }),
            },
          },
          put(tableName, {
            pk: `SITE#${siteId}`,
            sk: `AUDIT#${nowIso}#${randomUUID()}`,
            type: "siteAuditEvent",
            eventType: "staff_grant_issued",
            siteId,
            grantId,
            targetLabel: label,
            actor,
            createdAt: nowIso,
          }),
          ...(providerAuthority
            ? [
                ...providerChecks,
                primaryChange || {
                  ConditionCheck: providerAuthority.siteCheck,
                },
              ]
            : []),
          ...(codeHash
            ? [
                put(tableName, {
                  pk: `ENROLLMENT_TOKEN#${codeHash}`,
                  sk: "#META",
                  type: "enrollmentGrantToken",
                  grantPk: grant.pk,
                  grantSk: grant.sk,
                  grantId,
                  siteId,
                  expiresAt: enrollmentLookupExpiry(expiresAt),
                }),
              ]
            : []),
          ...(managedInvitation
            ? [
                {
                  Put: {
                    TableName: tableName,
                    Item: {
                      pk: grant.pk,
                      sk: `MANAGER_GRANT_CURRENT#${managedInvitation.membershipId}`,
                      type: "currentManagerEnrollmentGrant",
                      siteId,
                      membershipId: managedInvitation.membershipId,
                      grantId,
                      grantPk: grant.pk,
                      grantSk: grant.sk,
                      tokenHash,
                      expiresAt,
                      updatedAt: nowIso,
                    },
                    ConditionExpression: replace
                      ? "grantId = :replacedGrantId"
                      : "attribute_not_exists(pk) OR expiresAt <= :now",
                    ExpressionAttributeValues: replace
                      ? { ":replacedGrantId": replace.grantId }
                      : { ":now": nowIso },
                  },
                },
              ]
            : []),
          ...(replace
            ? [
                {
                  Update: {
                    TableName: tableName,
                    Key: { pk: replace.pk, sk: replace.sk },
                    UpdateExpression:
                      "SET #status = :cancelled, cancelledAt = :now, cancelledBy = :actor",
                    ConditionExpression:
                      "#status = :pending AND deliveryStatus = :delivery",
                    ExpressionAttributeNames: { "#status": "status" },
                    ExpressionAttributeValues: {
                      ":cancelled": "cancelled",
                      ":now": nowIso,
                      ":actor": actor,
                      ":pending": "pending",
                      ":delivery": replace.deliveryStatus,
                    },
                  },
                },
                {
                  Delete: {
                    TableName: tableName,
                    Key: {
                      pk: `ENROLLMENT_TOKEN#${replace.tokenHash}`,
                      sk: "#META",
                    },
                  },
                },
              ]
            : []),
          ...provisioningCheckpoint(event, "ready", {
            siteId,
            ...(membership ? { membershipId: membership.membershipId } : {}),
            grantId,
            grantPk: grant.pk,
            grantSk: grant.sk,
          }),
        ],
      }),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "TransactionCanceledException"
    ) {
      const reasons =
        /** @type {{CancellationReasons?: Array<{Code?: string}>}} */ (error)
          .CancellationReasons || [];
      const emailIndex = assignmentWrites.findIndex(
        (write) =>
          write.Put?.Item?.sk.startsWith("MANAGER_EMAIL#") &&
          write.Put?.Item?.pk === `SITE#${siteId}`,
      );
      if (
        emailIndex >= 0 &&
        reasons[1 + emailIndex]?.Code === "ConditionalCheckFailed"
      )
        return jsonResponse(409, { error: "manager_email_already_assigned" });
      const identityIndex = assignmentWrites.findIndex((write) =>
        write.Put?.Item?.pk.startsWith("PERSON_EMAIL_GUARD#"),
      );
      if (
        identityIndex >= 0 &&
        reasons[1 + identityIndex]?.Code === "ConditionalCheckFailed"
      )
        return jsonResponse(409, { error: "staff_grant_create_conflict" });
      if (
        reasons[2 + assignmentWrites.length]?.Code === "ConditionalCheckFailed"
      ) {
        return operation
          ? jsonResponse(409, { error: "staff_grant_create_conflict" })
          : jsonResponse(403, { error: "manager_access_required" });
      }
      if (
        reasons[3 + assignmentWrites.length]?.Code ===
          "ConditionalCheckFailed" ||
        reasons.at(-1)?.Code === "ConditionalCheckFailed" ||
        reasons.some((reason) => reason.Code === "TransactionConflict")
      ) {
        return jsonResponse(409, { error: "staff_grant_create_conflict" });
      }
    }
    if (error instanceof Error && error.name === "TransactionCanceledException")
      return jsonResponse(409, { error: "invitation_creation_conflict" });
    throw error;
  }

  if (operation) return jsonResponse(201, { grantId });
  const enrollmentUrl = new URL(
    process.env.PROVIDER_APP_URL ?? "http://localhost:5173/",
  );
  enrollmentUrl.hash = new URLSearchParams({
    enrollment_grant: grantId,
    enrollment_token: token,
  }).toString();
  return jsonResponse(201, {
    grant: publicGrant(grant, nowIso),
    enrollmentUrl: enrollmentUrl.toString(),
    code,
  });
};

/** Return grant metadata owned by the current Manager binding. */
/** @type {import("aws-lambda").APIGatewayProxyHandlerV2WithJWTAuthorizer} */
export const getCurrentStaffGrant = async (event) => {
  if (deriveAccessLevel(event) !== "manager") {
    return jsonResponse(403, { error: "manager_access_required" });
  }
  const siteId = deriveSiteId(event);
  const issuerBindingId = deriveActorId(event);
  const tableName = getDynamoTableName();
  const grants = await issuerGrants(tableName, siteId, issuerBindingId);
  const issuer = (
    await get(tableName, `SITE#${siteId}`, `DEVICE_BINDING#${issuerBindingId}`)
  )?.Item;
  const site = (await get(tableName, `SITE#${siteId}`, "#META"))?.Item;
  const providerAuthority =
    issuer?.authorityScope === "provider"
      ? await providerInvitationAuthority(
          tableName,
          { ...site, siteId },
          issuer,
        )
      : null;
  const canManageAccess =
    issuer?.authorityScope === "provider"
      ? Boolean(providerAuthority)
      : issuer?.status === "active" &&
        issuer?.accessLevel === "manager" &&
        (!issuer.absoluteExpiresAt ||
          issuer.absoluteExpiresAt > new Date().toISOString()) &&
        site?.status === "active";
  return jsonResponse(200, {
    canInviteManagers: Boolean(providerAuthority),
    canManageAccess: Boolean(canManageAccess),
    grants: grants.map((grant) => publicGrant(grant)),
  });
};

/** Cancel an issuer-owned pending staff grant. */
/** @type {import("aws-lambda").APIGatewayProxyHandlerV2WithJWTAuthorizer} */
export const cancelStaffGrant = async (event) => {
  if (deriveAccessLevel(event) !== "manager") {
    return jsonResponse(403, { error: "manager_access_required" });
  }
  const siteId = deriveSiteId(event);
  const issuerBindingId = deriveActorId(event);
  const grantId = String(event.pathParameters?.grantId ?? "");
  const tableName = getDynamoTableName();
  const grants = await issuerGrants(tableName, siteId, issuerBindingId);
  const grant = grants.find((item) => item.grantId === grantId);
  if (
    !grant ||
    grant.status !== "pending" ||
    grant.issuedByBindingId !== issuerBindingId
  ) {
    return jsonResponse(404, { error: "staff_grant_not_found" });
  }
  const now = new Date().toISOString();
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: tableName,
              Key: { pk: grant.pk, sk: grant.sk },
              UpdateExpression: "SET #status = :cancelled, cancelledAt = :now",
              ConditionExpression:
                "#status = :pending AND issuedByBindingId = :issuer",
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: {
                ":pending": "pending",
                ":cancelled": "cancelled",
                ":now": now,
                ":issuer": issuerBindingId,
              },
            },
          },
          ...[grant.tokenHash, grant.codeHash]
            .filter(Boolean)
            .map((hash) =>
              retireEnrollmentLookup(tableName, grant, hash, "cancelled", now),
            ),
          put(tableName, {
            pk: `SITE#${siteId}`,
            sk: `AUDIT#${now}#${randomUUID()}`,
            type: "siteAuditEvent",
            eventType: "staff_grant_cancelled",
            siteId,
            grantId,
            actor: `binding:${issuerBindingId}`,
            createdAt: now,
          }),
        ],
      }),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "TransactionCanceledException"
    ) {
      return jsonResponse(409, { error: "staff_grant_cancel_conflict" });
    }
    throw error;
  }
  return jsonResponse(200, {
    grant: { ...publicGrant(grant, now), status: "cancelled" },
  });
};

/** List manager and general-access bindings at the Manager's current Site. */
/** @type {import("aws-lambda").APIGatewayProxyHandlerV2WithJWTAuthorizer} */
export const listGeneralBindings = async (event) => {
  if (deriveAccessLevel(event) !== "manager") {
    return jsonResponse(403, { error: "manager_access_required" });
  }
  const siteId = deriveSiteId(event);
  const result = await ddb.send(
    new QueryCommand({
      TableName: getDynamoTableName(),
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: {
        ":pk": `SITE#${siteId}`,
        ":prefix": "DEVICE_BINDING#",
      },
    }),
  );
  const bindings = (result.Items ?? []).filter((item) =>
    ["general", "manager"].includes(item.accessLevel),
  );
  await reflectEnrollmentRevocations(bindings);
  const devices = new Map();
  for (let offset = 0; offset < bindings.length; offset += 100) {
    /** @type {Record<string, any>[]} */
    let keys = bindings.slice(offset, offset + 100).map((item) => ({
      pk: `SITE#${siteId}`,
      sk: `DEVICE#${item.bindingId}`,
    }));
    for (let attempt = 0; keys.length; attempt++) {
      if (attempt === 3) throw new Error("device_sessions_unavailable");
      const page = await ddb.send(
        new BatchGetCommand({
          RequestItems: {
            [getDynamoTableName()]: { Keys: keys, ConsistentRead: true },
          },
        }),
      );
      for (const device of page.Responses?.[getDynamoTableName()] ?? [])
        devices.set(device.deviceId, device);
      keys = page.UnprocessedKeys?.[getDynamoTableName()]?.Keys ?? [];
    }
  }
  return jsonResponse(200, {
    bindings: bindings.map((binding) => {
      const device = devices.get(binding.bindingId);
      return {
        ...publicBinding(binding),
        lastSeenAt: device?.lastSeenAt ?? binding.lastSeenAt,
        sessions: device
          ? publicDeviceSessions({
              ...device,
              status:
                binding.status === "active" ? device.status : binding.status,
            })
          : [],
      };
    }),
  });
};

/** Revoke a team binding, or a site manager binding with Provider Manager authority. */
/** @type {import("aws-lambda").APIGatewayProxyHandlerV2WithJWTAuthorizer} */
export const revokeGeneralBinding = async (event) => {
  if (deriveAccessLevel(event) !== "manager") {
    return jsonResponse(403, { error: "manager_access_required" });
  }
  const siteId = deriveSiteId(event);
  const bindingId = String(event.pathParameters?.bindingId ?? "");
  const tableName = getDynamoTableName();
  const [result, deviceResult] = await Promise.all([
    get(tableName, `SITE#${siteId}`, `DEVICE_BINDING#${bindingId}`),
    get(tableName, `SITE#${siteId}`, `DEVICE#${bindingId}`),
  ]);
  const binding = result.Item;
  const device = deviceResult.Item;
  if (!binding || !["general", "manager"].includes(binding.accessLevel)) {
    return jsonResponse(404, { error: "general_binding_not_found" });
  }
  let providerAuthority;
  if (binding.accessLevel === "manager") {
    if (binding.authorityScope === "provider")
      return jsonResponse(403, {
        error: "provider_device_revocation_not_allowed",
      });
    const [issuerResult, siteResult] = await Promise.all([
      get(
        tableName,
        `SITE#${siteId}`,
        `DEVICE_BINDING#${deriveActorId(event)}`,
      ),
      get(tableName, `SITE#${siteId}`, "#META"),
    ]);
    providerAuthority = await providerInvitationAuthority(
      tableName,
      siteResult.Item || {},
      issuerResult.Item,
    );
    if (!providerAuthority)
      return jsonResponse(403, { error: "provider_manager_access_required" });
  }
  if (binding.status === "revoked") {
    return jsonResponse(200, { binding: publicBinding(binding) });
  }
  const now = new Date().toISOString();
  if (!device)
    return jsonResponse(409, { error: "binding_projection_missing" });
  const nextGeneration = Number(device.tokenGeneration ?? 0) + 1;
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          ...(providerAuthority
            ? [
                ...providerAuthority.checks,
                { ConditionCheck: providerAuthority.siteCheck },
              ]
            : []),
          revokeUpdate(tableName, binding.pk, binding.sk, binding, now),
          revokeUpdate(
            tableName,
            `SITE#${siteId}`,
            `DEVICE#${bindingId}`,
            device,
            now,
          ),
          {
            Update: {
              TableName: tableName,
              Key: {
                pk: `PHYSICAL_DEVICE#${binding.physicalDeviceId}`,
                sk: `BINDING#${bindingId}`,
              },
              UpdateExpression: "SET #status = :revoked, updatedAt = :now",
              ConditionExpression: "attribute_exists(pk)",
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: { ":revoked": "revoked", ":now": now },
            },
          },
          put(tableName, {
            pk: `SITE#${siteId}`,
            sk: `AUDIT#${now}#${randomUUID()}`,
            type: "siteAuditEvent",
            eventType: `${binding.accessLevel}_binding_revoked`,
            siteId,
            bindingId,
            physicalDeviceId: binding.physicalDeviceId,
            actor: `binding:${deriveActorId(event)}`,
            createdAt: now,
          }),
        ],
      }),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "TransactionCanceledException"
    ) {
      return jsonResponse(409, { error: "binding_revocation_conflict" });
    }
    throw error;
  }
  return jsonResponse(200, {
    binding: {
      ...publicBinding(binding),
      status: "revoked",
      tokenGeneration: nextGeneration,
    },
  });
};

/** @param {string} tableName @param {string} pk @param {string} sk @param {boolean} [consistent] */
function get(tableName, pk, sk, consistent = false) {
  return ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: { pk, sk },
      ...(consistent ? { ConsistentRead: true } : {}),
    }),
  );
}

/** @param {string} tableName @param {Record<string, unknown>} Item */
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

/** @typedef {NonNullable<NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>[number]["ConditionCheck"]>} InvitationCondition */

/** Reuse identities only through a current assignment within the inviting Provider.
 * @param {string} TableName
 * @param {Record<string, any>} targetSite
 * @param {Record<string, any>} person
 * @returns {Promise<InvitationCondition[] | null>}
 */
async function invitationPersonRelationship(TableName, targetSite, person) {
  if (!targetSite.providerId) return null;
  for (const source of person.sources ?? []) {
    const providerRole =
      source.pk === `PROVIDER#${targetSite.providerId}` &&
      source.sk.startsWith("PROVIDER_MANAGER#");
    const linkedSite =
      source.pk.startsWith("SITE#") &&
      source.pk !== `SITE#${targetSite.siteId}` &&
      source.sk.startsWith("MANAGER_MEMBERSHIP#");
    const linkedProgram =
      source.pk.startsWith("PROGRAM#") && source.sk.startsWith("USER#");
    if (!providerRole && !linkedSite && !linkedProgram) continue;
    const { Item } = await get(TableName, source.pk, source.sk, true);
    if (!Item || Item.personId !== person.personId || Item.status !== "active")
      continue;
    /** @type {InvitationCondition[]} */
    const guards = [
      {
        TableName,
        Key: source,
        ConditionExpression: "personId = :person AND #status = :active",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":person": person.personId,
          ":active": "active",
        },
      },
    ];
    if (!providerRole) {
      const { Item: parent } = await get(TableName, source.pk, "#META", true);
      if (
        !parent ||
        parent.providerId !== targetSite.providerId ||
        parent.status !== "active"
      )
        continue;
      guards.push({
        TableName,
        Key: { pk: source.pk, sk: "#META" },
        ConditionExpression: "providerId = :provider AND #status = :active",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":provider": targetSite.providerId,
          ":active": "active",
        },
      });
    }
    return guards;
  }
  return null;
}

/** @param {Record<string, any>} item @param {string} [now] */
function publicGrant(item, now = new Date().toISOString()) {
  return {
    grantId: item.grantId,
    accessLevel: item.accessLevel || "general",
    label: item.label,
    status:
      item.status === "pending" && item.expiresAt <= now
        ? "expired"
        : item.status,
    createdAt: item.createdAt,
    expiresAt: item.expiresAt,
  };
}

/** @param {Record<string, any>} item */
function publicBinding(item) {
  return {
    bindingId: item.bindingId,
    label: item.label,
    accessLevel: item.accessLevel,
    authorityScope: item.authorityScope,
    status: item.status,
    enrolledAt: item.enrolledAt,
    lastSeenAt: item.lastSeenAt,
    absoluteExpiresAt: item.absoluteExpiresAt,
  };
}

/** @param {string} tableName @param {string} pk @param {string} sk @param {Record<string, any>} item @param {string} now */
function revokeUpdate(tableName, pk, sk, item, now) {
  return {
    Update: {
      TableName: tableName,
      Key: { pk, sk },
      UpdateExpression:
        "SET #status = :revoked, revokedAt = :now, updatedAt = :now, tokenGeneration = :next",
      ConditionExpression: "#status = :active AND tokenGeneration = :current",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":active": "active",
        ":revoked": "revoked",
        ":now": now,
        ":current": Number(item.tokenGeneration ?? 0),
        ":next": Number(item.tokenGeneration ?? 0) + 1,
      },
    },
  };
}

/** List the issuer's grants without returning any secret; follow all pages.
 * @param {string} tableName @param {string} siteId @param {string} issuer
 */
async function issuerGrants(tableName, siteId, issuer) {
  const grants = [];
  /** @type {Record<string, any> | undefined} */
  let cursor;
  do {
    const result = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "pk = :pk AND sk BETWEEN :start AND :end",
        ExpressionAttributeValues: {
          ":pk": `SITE#${siteId}`,
          ":start": `STAFF_GRANT#${new Date(Date.now() - GRANT_TTL_MS).toISOString()}`,
          ":end": "STAFF_GRANT#~",
        },
        ConsistentRead: true,
        ExclusiveStartKey: cursor,
      }),
    );
    grants.push(
      ...(result.Items ?? []).filter(
        (item) => item.issuedByBindingId === issuer,
      ),
    );
    cursor = result.LastEvaluatedKey;
  } while (cursor);
  return grants;
}

/** Count every issued grant, including terminal grants, in a rolling window.
 * @param {string} tableName
 * @param {string} siteId
 * @param {string} since
 * @param {string} [prefix]
 * @returns {Promise<Record<string, any>[]>}
 */
async function recentStaffGrants(
  tableName,
  siteId,
  since,
  prefix = "STAFF_GRANT#",
) {
  const grants = [];
  /** @type {Record<string, any> | undefined} */
  let cursor;
  do {
    const result = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "pk = :pk AND sk BETWEEN :start AND :end",
        ExpressionAttributeValues: {
          ":pk": `SITE#${siteId}`,
          ":start": `${prefix}${since}`,
          ":end": `${prefix}~`,
        },
        ConsistentRead: true,
        ExclusiveStartKey: cursor,
      }),
    );
    grants.push(...(result.Items ?? []));
    cursor = result.LastEvaluatedKey;
  } while (cursor);
  return grants;
}
