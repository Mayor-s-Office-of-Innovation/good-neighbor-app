import { URLSearchParams } from "node:url";
import { createHash } from "node:crypto";
import {
  GetCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { getDynamoTableName } from "../config.js";
import { ddb } from "../db.js";
import { jsonResponse, readJsonBody } from "../http.js";
import {
  sendManagerEnrollmentEmail,
  sendProviderManagerEnrollmentEmail,
} from "../integrations/email.js";
import { attachProvisioningOperation } from "../lib/provisioning-operation.js";
import { createProvider, createSite } from "./admin.js";
import { createProgram } from "./admin-programs.js";
import {
  createProviderManager,
  createProviderManagerGrant,
} from "./admin-provider-managers.js";
import { createStaffGrant } from "./manager-access.js";
import { normalizeEmail, provisioningVerifier } from "./setup-codes.js";

/** @typedef {import("aws-lambda").APIGatewayProxyEventV2} Event */
/** @typedef {import("aws-lambda").APIGatewayProxyStructuredResultV2} Response */
/** @typedef {Record<string, any>} Row */

// Existing slug-based IDs can include both a Provider and a child record name.
const idPattern = /^[a-z0-9][a-z0-9_-]{0,989}$/i;
const keyPattern = /^[a-z0-9][a-z0-9._-]{15,127}$/i;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const writes = {
  providers: {
    required: ["name"],
    optional: ["externalReference"],
    create: createProvider,
    idField: "providerId",
  },
  programs: {
    required: ["name", "providerId"],
    optional: ["externalReference"],
    create: createProgram,
    idField: "programId",
  },
  sites: {
    required: ["name", "providerId", "address"],
    optional: ["leadProgramId", "externalReference"],
    create: createSite,
    idField: "siteId",
  },
  "provider-managers": {
    required: ["providerId", "firstName", "lastName", "email", "phone"],
    optional: ["phoneExtension"],
    create: createProviderManager,
  },
  "site-managers": {
    required: ["siteId", "firstName", "lastName", "email"],
    optional: [],
    create: createStaffGrant,
  },
  "site-team-invitations": {
    required: ["siteId", "email"],
    optional: [],
    create: createStaffGrant,
  },
};

/**
 * The caller must authorize the saved attendee and target before using this.
 * @param {Event} event
 * @param {"site-managers" | "provider-managers" | "site-team-invitations"} resource
 * @param {string} actor
 * @param {string} id
 * @param {Record<string, string>} payload
 * @param {boolean} statusOnly
 */
export async function trainingProvisioning(
  event,
  resource,
  actor,
  id,
  payload,
  statusOnly,
) {
  if (!statusOnly)
    return write(
      { ...event, body: JSON.stringify(payload), isBase64Encoded: false },
      actor,
      resource,
      id,
      true,
    );
  const row = await get(operationKey(actor, id));
  return row ? operationResult(id, row) : problem(404, "operation_not_found");
}

/** Read the delivery checkpoint without sending or changing an invitation.
 * @param {string} sessionId @param {string} invitationId
 */
export async function trainingInvitationDelivery(sessionId, invitationId) {
  const row = await get(operationKey(`training:${sessionId}`, invitationId));
  if (!row) return { invitationStatus: "not_submitted" };
  const { status } = operationBody(invitationId, row);
  return status === "complete"
    ? { invitationStatus: "accepted", invitedAt: row.updatedAt }
    : { invitationStatus: status };
}

/**
 * Fence a rejected attempt in the same transaction that clears its Training
 * reservation. A retry may have started since the failure was returned.
 * @param {string} actor @param {string} id
 * @returns {Promise<NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>[number] | null>}
 */
export async function abandonUnissuedTrainingInvitation(actor, id) {
  const Key = operationKey(actor, id);
  const previous = await get(Key);
  const TableName = getDynamoTableName();
  if (!previous)
    return {
      Put: {
        TableName,
        Item: {
          ...Key,
          entityType: "PROVISIONING_OPERATION",
          stage: "abandoned",
          expiresAt: Math.floor(Date.now() / 1000) + 30 * 86400,
        },
        ConditionExpression: "attribute_not_exists(pk)",
      },
    };
  if (previous.stage !== "membership" || previous.grantId) return null;
  return {
    Update: {
      TableName,
      Key,
      UpdateExpression: "SET #stage = :abandoned",
      ConditionExpression:
        "#stage = :previous AND attribute_not_exists(grantId)",
      ExpressionAttributeNames: { "#stage": "stage" },
      ExpressionAttributeValues: {
        ":abandoned": "abandoned",
        ":previous": "membership",
      },
    },
  };
}

/** @param {Event} event @param {string} actor @param {keyof typeof writes} resource @param {string} id @param {boolean} [reuseMembership] */
async function write(event, actor, resource, id, reuseMembership = false) {
  if (!keyPattern.test(id)) return problem(400, "invalid_idempotency_key");
  const schema = writes[resource];
  const fields = [
    ...schema.required,
    ...schema.optional,
    ...(reuseMembership && resource === "site-managers"
      ? ["replaceScreenInvite"]
      : []),
  ];
  let input;
  try {
    input = readJsonBody(event);
  } catch {
    return problem(400, "invalid_json");
  }
  if (!input || typeof input !== "object" || Array.isArray(input))
    return problem(400, "invalid_body");
  const entries = Object.entries(input);
  if (
    entries.some(
      ([key, value]) =>
        !fields.includes(key) ||
        typeof value !== "string" ||
        !value.trim() ||
        value.length >
          (["providerId", "siteId", "leadProgramId"].includes(key) ? 990 : 320),
    )
  )
    return problem(400, "invalid_fields");
  /** @type {Record<string, string>} */
  const body = Object.fromEntries(
    entries
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => [key, value.trim()]),
  );
  const missing = schema.required.filter((field) => !body[field]);
  if (missing.length)
    return jsonResponse(400, { error: "required_fields", fields: missing });
  if (
    [body.providerId, body.siteId, body.leadProgramId].some(
      (value) => value && !idPattern.test(value),
    )
  )
    return problem(400, "invalid_resource_id");
  if (body.email) {
    body.email = normalizeEmail(body.email);
    if (!emailPattern.test(body.email)) return problem(400, "invalid_email");
  }
  const key = operationKey(actor, id);
  const fingerprint = await provisioningVerifier(
    "request",
    JSON.stringify([key, resource, body]),
  );
  let row = await get(key);
  if (row?.stage === "abandoned") return problem(409, "invitation_unavailable");
  if (row && row.fingerprint !== fingerprint)
    return problem(409, "idempotency_key_conflict");

  const { externalReference, ...domainBody } = body;
  if (externalReference && "idField" in schema) {
    domainBody[schema.idField] =
      `integration-${digest(JSON.stringify([actor, resource, externalReference])).slice(0, 40)}`;
  }
  const operation = { ...key, actor, fingerprint, resource, reuseMembership };
  if (!row) {
    const invitationBody =
      resource === "site-managers" || resource === "site-team-invitations"
        ? {
            ...domainBody,
            accessLevel: resource === "site-managers" ? "manager" : "general",
            label:
              resource === "site-managers"
                ? "Site Manager device"
                : "Team device",
          }
        : domainBody;
    const response = await schema.create(
      internalEvent(event, operation, invitationBody),
    );
    row = await get(key);
    if (row?.stage === "abandoned")
      return problem(409, "invitation_unavailable");
    if (row && row.fingerprint !== fingerprint)
      return problem(409, "idempotency_key_conflict");
    if (!row) {
      return response.statusCode >= 400
        ? response
        : problem(500, "operation_checkpoint_missing");
    }
  }
  if (row.stage === "membership") {
    const response = await createProviderManagerGrant(
      internalEvent(
        event,
        { ...operation, stage: "membership" },
        { providerId: row.providerId, membershipId: row.membershipId },
      ),
    );
    row = (await get(key)) ?? row;
    if (row.stage === "abandoned")
      return problem(409, "invitation_unavailable");
    if (row.stage === "membership") {
      return jsonResponse(response.statusCode ?? 409, {
        ...operationBody(id, row),
        error: JSON.parse(String(response.body)).error,
      });
    }
  }
  if (row.stage === "ready" || row.stage === "delivery_failed")
    return deliver(id, row, body.email);
  return operationResult(id, row);
}

/** @param {Event} event @param {import("../lib/provisioning-operation.js").ProvisioningOperation} operation @param {Record<string,string>} body */
function internalEvent(event, operation, body) {
  const internal =
    /** @type {import("aws-lambda").APIGatewayProxyEventV2WithJWTAuthorizer} */ ({
      ...event,
      isBase64Encoded: false,
      body: JSON.stringify(body),
      pathParameters: { providerId: body.providerId, siteId: body.siteId },
      requestContext: {
        ...event.requestContext,
        authorizer: {
          principalId: operation.actor,
          integrationLatency: 0,
          jwt: { claims: {}, scopes: [] },
        },
      },
    });
  attachProvisioningOperation(internal, operation);
  return internal;
}

/** @param {string} id @param {Row} row @param {string} email */
async function deliver(id, row, email) {
  const grant = await get({ pk: row.grantPk, sk: row.grantSk });
  if (
    !grant ||
    grant.status !== "pending" ||
    grant.expiresAt <= new Date().toISOString()
  ) {
    const current = await get({ pk: row.pk, sk: row.sk });
    if (current && current.stage !== row.stage)
      return operationResult(id, current);
    return jsonResponse(409, {
      ...operationBody(id, row),
      error: "invitation_unavailable",
    });
  }
  const token = await provisioningVerifier("invite", row.grantId);
  if (digest(token) !== grant.tokenHash)
    return problem(409, "invitation_key_changed");
  const [provider, site, membership] = await Promise.all([
    row.providerId
      ? get({ pk: `PROVIDER#${row.providerId}`, sk: "#META" })
      : null,
    row.siteId ? get({ pk: `SITE#${row.siteId}`, sk: "#META" }) : null,
    row.membershipId
      ? get({
          pk: grant.pk,
          sk: `${row.siteId ? "MANAGER_MEMBERSHIP" : "PROVIDER_MANAGER"}#${row.membershipId}`,
        })
      : null,
  ]);
  if (
    (row.providerId && (!provider || provider.status === "inactive")) ||
    (row.siteId &&
      (!site ||
        site.status === "inactive" ||
        Number(site.siteCredentialGeneration ?? 0) !==
          grant.siteCredentialGeneration)) ||
    (row.membershipId &&
      (!membership ||
        membership.status !== "active" ||
        Number(membership.generation ?? 1) !== grant.membershipGeneration ||
        membership.email !== grant.issuedTo))
  ) {
    return jsonResponse(409, {
      ...operationBody(id, row),
      error: "invitation_unavailable",
    });
  }
  const recipient = grant.issuedTo || email;
  const enrollmentUrl = new URL(
    process.env.PROVIDER_APP_URL ?? "http://localhost:5173/",
  );
  enrollmentUrl.hash = new URLSearchParams({
    enrollment_grant: row.grantId,
    enrollment_token: token,
  }).toString();
  const now = Date.now();
  const table = getDynamoTableName();
  const key = { pk: row.pk, sk: row.sk };
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: table,
        Key: key,
        UpdateExpression:
          "SET #stage = :sending, deliveryStartedAt = :now, updatedAt = :updated",
        ConditionExpression: "#stage = :previous",
        ExpressionAttributeNames: { "#stage": "stage" },
        ExpressionAttributeValues: {
          ":sending": "sending",
          ":previous": row.stage,
          ":now": now,
          ":updated": new Date(now).toISOString(),
        },
      }),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    )
      return operationResult(id, (await get(key)) ?? row);
    throw error;
  }

  const options = {
    to: recipient,
    enrollmentUrl: enrollmentUrl.toString(),
    expiresAt: grant.expiresAt,
    managerName: "",
    provisioning: true,
  };
  let deliveryStatus = "accepted";
  let deliveryProvider = "";
  let messageId = "";
  try {
    const delivery = row.providerId
      ? await sendProviderManagerEnrollmentEmail({
          ...options,
          managerName: grant.recipientName,
          providerName: grant.providerName,
          siteCount: grant.siteCountAtIssue,
        })
      : await sendManagerEnrollmentEmail({
          ...options,
          siteName: site?.name,
          managerName: grant.recipientName ?? "",
          team: !row.membershipId,
        });
    deliveryProvider = delivery.provider;
    messageId = delivery.messageId;
  } catch (error) {
    deliveryStatus = /** @type {{emailNotSubmitted?: boolean}} */ (error)
      ?.emailNotSubmitted
      ? "failed"
      : "unknown";
  }
  const stage = {
    accepted: "complete",
    failed: "delivery_failed",
    unknown: "delivery_unknown",
  }[deliveryStatus];
  const updated = new Date().toISOString();
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Update: {
            TableName: table,
            Key: key,
            UpdateExpression: "SET #stage = :stage, updatedAt = :updated",
            ConditionExpression:
              "#stage = :sending AND deliveryStartedAt = :started",
            ExpressionAttributeNames: { "#stage": "stage" },
            ExpressionAttributeValues: {
              ":stage": stage,
              ":updated": updated,
              ":sending": "sending",
              ":started": now,
            },
          },
        },
        {
          Update: {
            TableName: table,
            Key: { pk: grant.pk, sk: grant.sk },
            UpdateExpression:
              "SET deliveryStatus = :status, deliveryUpdatedAt = :updated, deliveryProvider = :provider, deliveryMessageId = :messageId",
            ConditionExpression: "attribute_exists(pk)",
            ExpressionAttributeValues: {
              ":status": deliveryStatus,
              ":updated": updated,
              ":provider": deliveryProvider,
              ":messageId": messageId,
            },
          },
        },
      ],
    }),
  );
  return operationResult(id, { ...row, stage });
}

/** @param {string} id @param {Row} row */
function operationBody(id, row) {
  const { providerId, programId, siteId, membershipId, grantId } = row;
  const stage =
    row.stage === "sending" && Date.now() - row.deliveryStartedAt > 60_000
      ? "delivery_unknown"
      : row.stage;
  return {
    operationId: id,
    status: stage,
    ...(grantId
      ? { invitationStatus: stage === "complete" ? "accepted" : stage }
      : {}),
    providerId,
    programId,
    siteId,
    membershipId,
    grantId,
  };
}

/** @param {string} id @param {Row} row */
function operationResult(id, row) {
  const result = operationBody(id, row);
  const status =
    result.status === "delivery_failed"
      ? 502
      : result.status === "delivery_unknown"
        ? 409
        : result.status === "complete"
          ? 200
          : 202;
  return jsonResponse(status, result);
}

/** @param {{pk: string, sk: string}} Key */
async function get(Key) {
  return (
    await ddb.send(
      new GetCommand({
        TableName: getDynamoTableName(),
        Key,
        ConsistentRead: true,
      }),
    )
  ).Item;
}

/** @param {string} actor @param {string} id */
function operationKey(actor, id) {
  const hash = digest(JSON.stringify([actor, id]));
  return { pk: `PROVISIONING#${hash}`, sk: "#META" };
}

/** @param {string} value */
function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** @param {number} status @param {string} error @returns {Response} */
function problem(status, error) {
  return /** @type {Response} */ (jsonResponse(status, { error }));
}
