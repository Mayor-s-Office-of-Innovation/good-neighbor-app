import { provisioningOperation } from "./provisioning-operation.js";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { getDynamoTableName } from "../config.js";
import { ddb } from "../db.js";
import { jsonResponse, readJsonBody } from "../http.js";

import {
  ADMIN_GROUPS,
  adminPrincipal,
  isCentralAdmin,
  isComplianceSupervisor,
} from "./admin-principal.js";
export {
  ADMIN_GROUPS,
  adminPrincipal,
  isCentralAdmin,
  isComplianceSupervisor,
} from "./admin-principal.js";

/**
 * Run `fn` with the parsed JSON body when the caller is a central admin;
 * 403 otherwise, 400 on a malformed body.
 * @param {import("aws-lambda").APIGatewayProxyEventV2} event
 * @param {(body: Record<string, unknown>) => Promise<any>} fn
 * @returns {Promise<any>}
 */
export async function adminOnly(event, fn) {
  if (!isCentralAdmin(event)) return jsonResponse(403, { error: "forbidden" });
  return withBody(event, fn);
}

/**
 * @param {import("aws-lambda").APIGatewayProxyEventV2} event
 * @param {(body: Record<string, unknown>) => Promise<any>} fn
 * @returns {Promise<any>}
 */
export async function supervisorOnly(event, fn) {
  if (!isComplianceSupervisor(event))
    return jsonResponse(403, { error: "supervisor_required" });
  return withBody(event, fn);
}

/**
 * Permit a validated internal provisioning request on explicitly shared routes.
 * @param {import("aws-lambda").APIGatewayProxyEventV2} event
 * @param {(body: Record<string, unknown>) => Promise<any>} fn
 */
export async function provisioningOrSupervisor(event, fn) {
  if (!provisioningOperation(event)) return supervisorOnly(event, fn);
  try {
    return await withBody(event, fn);
  } catch (error) {
    const failure =
      /** @type {{name?: string, CancellationReasons?: {Code?: string}[]}} */ (
        error
      );
    const reasons = (failure?.CancellationReasons ?? []).filter(
      ({ Code }) => Code && Code !== "None",
    );
    if (
      failure?.name === "TransactionCanceledException" &&
      reasons.length &&
      reasons.every(
        ({ Code }) =>
          Code === "ConditionalCheckFailed" || Code === "TransactionConflict",
      )
    ) {
      return jsonResponse(409, { error: "provisioning_conflict" });
    }
    throw error;
  }
}

/**
 * Allow supervisors to administer every Site and Compliance managers only
 * Sites to which their directory identity is actively assigned.
 * @param {import("aws-lambda").APIGatewayProxyEventV2} event
 * @param {string} siteId
 * @param {(body: Record<string, unknown>) => Promise<any>} fn
 */
export async function siteAdminOnly(event, siteId, fn) {
  const denied = await authorizeSiteChanges(event, [siteId]);
  return denied || withBody(event, fn);
}

/** Check every affected Site before any side effects, including cross-site operations.
 * @param {import("aws-lambda").APIGatewayProxyEventV2} event
 * @param {string[]} siteIds
 */
export async function authorizeSiteChanges(event, siteIds) {
  const principal = adminPrincipal(event);
  if (!principal.authenticated) {
    return jsonResponse(403, { error: "forbidden" });
  }
  if (principal.role === ADMIN_GROUPS.supervisor) return null;
  if (!siteIds.length || siteIds.some((id) => !id))
    return jsonResponse(403, { error: "site_assignment_required" });
  if (!principal.subject || principal.emailVerified === false)
    return jsonResponse(403, { error: "site_assignment_required" });
  const email = (principal.email || principal.username)
    .trim()
    .toLocaleLowerCase("en-US");
  if (!email) return jsonResponse(403, { error: "site_assignment_required" });
  const directory = await ddb.send(
    new GetCommand({
      TableName: getDynamoTableName(),
      Key: {
        pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
        sk: `MANAGER#${email}`,
      },
      ConsistentRead: true,
    }),
  );
  let item = directory.Item;
  if (item?.userId && item.status === "active" && !item.cognitoSubject) {
    item = await linkDirectorySubject(item, principal, email);
  }
  if (
    !item?.userId ||
    item.status !== "active" ||
    !item.cognitoSubject ||
    item.cognitoSubject !== principal.subject
  ) {
    return jsonResponse(403, { error: "site_assignment_required" });
  }
  for (const siteId of new Set(siteIds)) {
    const assignment = await ddb.send(
      new GetCommand({
        TableName: getDynamoTableName(),
        Key: {
          pk: `SITE#${siteId}`,
          sk: `COMPLIANCE_MANAGER#${item.userId}`,
        },
        ConsistentRead: true,
      }),
    );
    if (!assignment.Item || assignment.Item.status !== "active") {
      return jsonResponse(403, { error: "site_assignment_required" });
    }
  }
  return null;
}

/**
 * Directory rows made by site imports or `createCityProgramManager` carry no
 * `cognitoSubject`; only an invitation sets it. Link it on first use instead of
 * locking those managers out. Usernames in this pool are the email an admin
 * invited, can't be changed, and can't be self-created, so a username equal to
 * the row's email proves the caller owns the row; the email claim alone can't
 * (finding H2). The write only fills an empty field, so a link is never
 * overwritten.
 * @param {Record<string, any>} item active directory row without a subject
 * @param {ReturnType<typeof adminPrincipal>} principal
 * @param {string} email the normalized email the row was found by
 * @returns {Promise<Record<string, any>>} the row, linked when the proof holds
 */
export async function linkDirectorySubject(item, principal, email) {
  const username = principal.username.trim().toLocaleLowerCase("en-US");
  if (!username || username !== email) {
    // No identifiers in the log: an operator re-sends the invitation to link.
    console.info(
      JSON.stringify({
        marker: "AdminSubjectLinkSkipped",
        reason: "username_mismatch",
      }),
    );
    return item;
  }
  try {
    const result = await ddb.send(
      new UpdateCommand({
        TableName: getDynamoTableName(),
        Key: { pk: item.pk, sk: item.sk },
        UpdateExpression: "SET cognitoSubject = :subject, updatedAt = :now",
        ConditionExpression:
          "attribute_exists(pk) AND attribute_not_exists(cognitoSubject) AND #status = :active",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":subject": principal.subject,
          ":now": new Date().toISOString(),
          ":active": "active",
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    console.info(JSON.stringify({ marker: "AdminSubjectLinked" }));
    return result.Attributes ?? item;
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.name !== "ConditionalCheckFailedException"
    )
      throw error;
    // A concurrent request linked it (or the row changed): use what's stored.
    const current = await ddb.send(
      new GetCommand({
        TableName: getDynamoTableName(),
        Key: { pk: item.pk, sk: item.sk },
        ConsistentRead: true,
      }),
    );
    return current.Item ?? item;
  }
}

/**
 * @param {import("aws-lambda").APIGatewayProxyEventV2} event
 * @param {(body: Record<string, unknown>) => Promise<any>} fn
 */
async function withBody(event, fn) {
  let body = /** @type {Record<string, unknown>} */ ({});
  if (event.body) {
    try {
      body = /** @type {Record<string, unknown>} */ (readJsonBody(event));
    } catch {
      return jsonResponse(400, { error: "invalid_json" });
    }
  }
  return fn(body);
}
