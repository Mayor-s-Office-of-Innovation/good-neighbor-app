import { readFilters } from "./admin-filters.js";
import { withProfileMutation } from "../lib/profile-mutation.js";
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminDisableUserCommand,
  AdminEnableUserCommand,
  AdminGetUserCommand,
  AdminRemoveUserFromGroupCommand,
  AdminResetUserPasswordCommand,
  AdminUpdateUserAttributesCommand,
  AdminUserGlobalSignOutCommand,
  CognitoIdentityProviderClient,
  AdminListGroupsForUserCommand,
  ListUsersInGroupCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { randomUUID } from "node:crypto";
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  getConfig,
  getDynamoTableName,
  isPolicyEditorEnabled,
} from "../config.js";
import { ddb } from "../db.js";
import { jsonResponse } from "../http.js";
import { LocalCognitoAdminClient } from "../integrations/local-cognito-admin.js";
import {
  ADMIN_GROUPS,
  adminOnly,
  adminPrincipal,
  supervisorOnly,
} from "../lib/admin-auth.js";

const localDirectory = process.env.LOCAL_COGNITO_ADMIN_DIRECTORY === "true";
/** @type {{ send(command: any): Promise<any> }} */
const cognito = localDirectory
  ? new LocalCognitoAdminClient()
  : new CognitoIdentityProviderClient({});
const ROLES = [ADMIN_GROUPS.manager, ADMIN_GROUPS.supervisor];
const ADMIN_GROUP_SET = new Set(
  /** @type {string[]} */ ([...ROLES, ADMIN_GROUPS.legacyManager]),
);
const SUPERVISOR_MUTATION_LOCK = {
  pk: "ADMIN_LOCK#SUPERVISOR_MUTATION",
  sk: "#LOCK",
};
const LOCK_SECONDS = 30;

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const getAdminSession = (event) =>
  adminOnly(event, async () => {
    const principal = adminPrincipal(event);
    await verifyAuthenticatedAdminContact(configuredPool(), principal);
    const filters = await readFilters(principal.subject).catch(() => null);
    return jsonResponse(200, {
      ...(filters ? { filters } : {}),
      role: principal.role,
      capabilities: {
        ...principal.capabilities,
        ...(process.env.DASHBOARD_SUPPORT_ENABLED === "true"
          ? { askDashboardHelp: true }
          : {}),
        ...(principal.role === ADMIN_GROUPS.supervisor &&
        isPolicyEditorEnabled()
          ? { managePolicies: true }
          : {}),
      },
    });
  });

/**
 * Read the caller's current Cognito attributes, never a client-supplied identity.
 * @param {import("aws-lambda").APIGatewayProxyEventV2} event
 */
export async function ownProfile(event) {
  const principal = adminPrincipal(event);
  if (localDirectory && !principal.username)
    principal.username = principal.subject;
  const pool = configuredPool();
  if (!pool) return { error: unavailable() };
  if (!principal.subject || !principal.username) {
    return { error: jsonResponse(403, { error: "forbidden" }) };
  }
  const user = await getUser(pool, principal.username);
  const attrs = attributes(user);
  if (user.Enabled === false || attrs.sub !== principal.subject) {
    return { error: jsonResponse(403, { error: "forbidden" }) };
  }
  const email = clean(attrs.email).toLowerCase();
  const result = await ddb.send(
    new GetCommand({
      TableName: getDynamoTableName(),
      Key: { pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS", sk: `MANAGER#${email}` },
      ConsistentRead: true,
    }),
  );
  const directory = result.Item;
  if (
    directory?.cognitoSubject &&
    directory.cognitoSubject !== principal.subject
  ) {
    return { error: jsonResponse(409, { error: "profile_identity_mismatch" }) };
  }
  const profileContact =
    directory ||
    (
      await ddb.send(
        new GetCommand({
          TableName: getDynamoTableName(),
          Key: { pk: `ADMIN_PROFILE#${principal.subject}`, sk: "#META" },
          ConsistentRead: true,
        }),
      )
    ).Item;
  return {
    pool,
    principal,
    directory,
    profileContact,
    attributes: attrs,
    profile: {
      firstName: attrs.given_name || "",
      lastName: attrs.family_name || "",
      email,
      phone: attrs.phone_number || directory?.phone || "",
      phoneExtension: profileContact?.phoneExtension || "",
      role: principal.role,
      directoryUserId:
        directory?.status === "active" ? directory.userId || "" : "",
    },
  };
}

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const getMyProfile = (event) =>
  adminOnly(event, () =>
    withProfileMutation(adminPrincipal(event).subject, cognito, async () => {
      const current = await ownProfile(event);
      return current.error || jsonResponse(200, { profile: current.profile });
    }),
  );

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const updateMyProfile = (event) =>
  adminOnly(event, async (body) => {
    if (
      Object.keys(body).some(
        (key) =>
          !["firstName", "lastName", "phone", "phoneExtension"].includes(key),
      )
    ) {
      return jsonResponse(400, { error: "unsupported_profile_field" });
    }
    const phone =
      body.phone === undefined ? undefined : toCognitoPhoneNumber(body.phone);
    if (phone === "")
      return jsonResponse(400, { error: "valid_phone_required" });
    const phoneExtension =
      body.phoneExtension === undefined
        ? undefined
        : clean(body.phoneExtension).slice(0, 20);
    const firstName = clean(body.firstName);
    const lastName = clean(body.lastName);
    if (
      !firstName ||
      !lastName ||
      firstName.length > 100 ||
      lastName.length > 100
    ) {
      return jsonResponse(400, { error: "valid_name_required" });
    }
    return withProfileMutation(
      adminPrincipal(event).subject,
      cognito,
      async (prepare) => {
        const current = await ownProfile(event);
        if (current.error) return current.error;
        const contactKey = current.directory
          ? { pk: current.directory.pk, sk: current.directory.sk }
          : { pk: `ADMIN_PROFILE#${current.principal.subject}`, sk: "#META" };
        if (current.profileContact || phoneExtension !== undefined)
          await prepare({
            pool: current.pool,
            username: current.principal.username,
            attributeNames: [
              "given_name",
              "family_name",
              "name",
              ...(phone === undefined ? [] : ["phone_number"]),
            ],
            attributes: Object.fromEntries(
              [
                "given_name",
                "family_name",
                "name",
                ...(phone === undefined ? [] : ["phone_number"]),
              ]
                .filter((key) => current.attributes[key] !== undefined)
                .map((key) => [key, current.attributes[key]]),
            ),
            directoryKey: contactKey,
          });
        await cognito.send(
          new AdminUpdateUserAttributesCommand({
            UserPoolId: current.pool,
            Username: current.principal.username,
            UserAttributes: [
              { Name: "given_name", Value: firstName },
              { Name: "family_name", Value: lastName },
              { Name: "name", Value: `${firstName} ${lastName}` },
              ...(phone === undefined
                ? []
                : [{ Name: "phone_number", Value: phone }]),
            ],
          }),
        );
        if (current.profileContact || phoneExtension !== undefined) {
          await ddb.send(
            new UpdateCommand({
              TableName: getDynamoTableName(),
              Key: contactKey,
              UpdateExpression:
                "SET firstName = :first, lastName = :last, #name = :name, updatedAt = :now" +
                (phone === undefined ? "" : ", phone = :phone") +
                (phoneExtension === undefined
                  ? ""
                  : ", phoneExtension = :extension"),
              ConditionExpression:
                (current.directory ? "attribute_exists(pk) AND " : "") +
                "(attribute_not_exists(cognitoSubject) OR cognitoSubject = :subject)",
              ExpressionAttributeNames: { "#name": "name" },
              ExpressionAttributeValues: {
                ...(phone === undefined ? {} : { ":phone": phone }),
                ...(phoneExtension === undefined
                  ? {}
                  : { ":extension": phoneExtension }),
                ":first": firstName,
                ":last": lastName,
                ":name": `${firstName} ${lastName}`,
                ":now": new Date().toISOString(),
                ":subject": current.principal.subject,
              },
            }),
          );
        }
        return jsonResponse(200, {
          profile: {
            ...current.profile,
            firstName,
            lastName,
            ...(phone === undefined ? {} : { phone }),
            ...(phoneExtension === undefined ? {} : { phoneExtension }),
          },
        });
      },
    );
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const listAdminUsers = (event) =>
  supervisorOnly(event, async () => {
    const pool = configuredPool();
    if (!pool) return unavailable();
    return jsonResponse(200, {
      users: await loadAdminDirectory(pool),
      directoryMode: localDirectory ? "local" : "cognito",
    });
  });

/** Read each admin group once (paginated), rather than fetching every account separately.
 * @param {string} [pool]
 */
export async function loadAdminDirectory(pool = configuredPool()) {
  // Domain directories remain usable without optional account enrichment.
  // configuredPool also supplies the local development directory when enabled.
  if (!pool) return [];
  const [managers, supervisors, legacyManagers] = await Promise.all([
    usersInGroup(pool, ADMIN_GROUPS.manager),
    usersInGroup(pool, ADMIN_GROUPS.supervisor),
    usersInGroup(pool, ADMIN_GROUPS.legacyManager),
  ]);
  const users = new Map();
  /** @type {Array<[string, import("@aws-sdk/client-cognito-identity-provider").UserType[]]>} */
  const byRole = [
    [ADMIN_GROUPS.manager, [...legacyManagers, ...managers]],
    [ADMIN_GROUPS.supervisor, supervisors],
  ];
  for (const [role, entries] of byRole) {
    for (const user of entries) {
      const current = users.get(user.Username);
      users.set(
        user.Username,
        publicUser(
          user,
          current?.role === ADMIN_GROUPS.supervisor ? current.role : role,
        ),
      );
    }
  }
  return [...users.values()].sort((a, b) => a.email.localeCompare(b.email));
}

/** Resolve saved contact details before an invitation, including contacts without accounts.
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const lookupAdminInvitation = (event) =>
  supervisorOnly(event, async (body) => {
    const email = clean(body.email).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return jsonResponse(400, { error: "valid_email_required" });
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: getDynamoTableName(),
        Key: { pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS", sk: `MANAGER#${email}` },
        ConsistentRead: true,
      }),
    );
    return jsonResponse(200, {
      profile: Item
        ? Object.fromEntries(
            [
              "email",
              "firstName",
              "lastName",
              "phone",
              "phoneExtension",
              "departmentId",
              "departmentName",
            ].map((key) => [key, clean(Item[key])]),
          )
        : null,
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const inviteAdminUser = (event) =>
  supervisorOnly(event, async (body) => {
    const pool = configuredPool();
    if (!pool) return unavailable();
    const email = clean(body.email).toLowerCase();
    const firstName = clean(body.firstName);
    const lastName = clean(body.lastName);
    const phone = clean(body.phone);
    const cognitoPhoneNumber = toCognitoPhoneNumber(phone);
    const phoneExtension = clean(body.phoneExtension);
    const departmentId = clean(body.departmentId);
    const departmentName = clean(body.departmentName);
    const role = clean(body.role);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return jsonResponse(400, { error: "valid_email_required" });
    if (!firstName || !lastName)
      return jsonResponse(400, { error: "name_required" });
    if (!cognitoPhoneNumber)
      return jsonResponse(400, { error: "valid_phone_required" });
    if (!(/** @type {string[]} */ (ROLES).includes(role)))
      return jsonResponse(400, { error: "invalid_role" });
    const directoryResult = await ddb.send(
      new GetCommand({
        TableName: getDynamoTableName(),
        Key: {
          pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
          sk: `MANAGER#${email}`,
        },
      }),
    );
    const directory = directoryResult.Item;
    const changedProfile =
      directory &&
      (clean(directory.firstName).toLocaleLowerCase("en-US") !==
        firstName.toLocaleLowerCase("en-US") ||
        clean(directory.lastName).toLocaleLowerCase("en-US") !==
          lastName.toLocaleLowerCase("en-US") ||
        (phone &&
          clean(directory.phone) &&
          toCognitoPhoneNumber(directory.phone) !== cognitoPhoneNumber) ||
        (departmentId &&
          clean(directory.departmentId) &&
          clean(directory.departmentId) !== departmentId));
    const canEditDirectory =
      body.editDirectoryProfile === true &&
      directory &&
      !directory.cognitoSubject;
    if (changedProfile && !canEditDirectory)
      return jsonResponse(409, { error: "compliance_profile_conflict" });
    let created = false;
    let applyDirectoryEdits = false;
    let shouldAssignRole = true;
    let effectiveRole = role;
    let invitationStatus = "invited";
    let existingUser;
    try {
      await cognito.send(
        new AdminCreateUserCommand({
          UserPoolId: pool,
          Username: email,
          DesiredDeliveryMediums: ["EMAIL"],
          UserAttributes: [
            { Name: "email", Value: email },
            { Name: "given_name", Value: firstName },
            { Name: "family_name", Value: lastName },
            { Name: "name", Value: `${firstName} ${lastName}` },
            { Name: "phone_number", Value: cognitoPhoneNumber },
          ],
        }),
      );
      created = true;
      applyDirectoryEdits = Boolean(canEditDirectory);
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "UsernameExistsException")
        throw error;
      existingUser = await getUser(pool, email);
      if (
        canEditDirectory &&
        existingUser.UserStatus === "FORCE_CHANGE_PASSWORD"
      ) {
        // Recover an interrupted directory sync when the pending Cognito
        // account already has the submitted identity. Never edit Cognito here.
        const identity = attributes(existingUser);
        applyDirectoryEdits =
          identity.given_name === firstName &&
          identity.family_name === lastName &&
          identity.phone_number === cognitoPhoneNumber;
      }
      if (changedProfile && !applyDirectoryEdits)
        return jsonResponse(409, { error: "compliance_profile_conflict" });
      const existingGroups = await groupsForUser(pool, email);
      if (existingUser.Enabled === false)
        return jsonResponse(409, { error: "admin_user_exists" });
      const recognizedGroups = existingGroups.filter(
        (/** @type {string} */ group) => ADMIN_GROUP_SET.has(group),
      );
      if (recognizedGroups.length) {
        effectiveRole = recognizedGroups.includes(ADMIN_GROUPS.supervisor)
          ? ADMIN_GROUPS.supervisor
          : ADMIN_GROUPS.manager;
        shouldAssignRole = false;
        invitationStatus =
          existingUser.UserStatus === "FORCE_CHANGE_PASSWORD"
            ? "resent"
            : "active";
        if (invitationStatus === "resent" && applyDirectoryEdits) {
          invitationStatus = "invited";
        } else if (invitationStatus === "resent") {
          await cognito.send(
            new AdminCreateUserCommand({
              UserPoolId: pool,
              Username: email,
              MessageAction: "RESEND",
              DesiredDeliveryMediums: ["EMAIL"],
            }),
          );
        }
      } else if (existingGroups.length) {
        return jsonResponse(409, { error: "admin_user_exists" });
      }
    }
    if (shouldAssignRole) {
      try {
        await cognito.send(
          new AdminAddUserToGroupCommand({
            UserPoolId: pool,
            Username: email,
            GroupName: effectiveRole,
          }),
        );
      } catch {
        let rollback = "not_applicable";
        if (created) {
          try {
            await cognito.send(
              new AdminDeleteUserCommand({
                UserPoolId: pool,
                Username: email,
              }),
            );
            rollback = "completed";
          } catch (rollbackError) {
            rollback = "failed";
            console.error("Failed to roll back ungrouped Cognito user", {
              username: email,
              error: rollbackError,
            });
          }
        }
        return jsonResponse(502, {
          error: "admin_group_assignment_failed",
          rollback,
        });
      }
    }
    const user = existingUser ?? (await getUser(pool, email));
    const cognitoSubject = attributes(user).sub || "";
    let inheritedExtension = "";
    if (!directory && existingUser && !phoneExtension && cognitoSubject) {
      const savedProfile = await ddb.send(
        new GetCommand({
          TableName: getDynamoTableName(),
          Key: { pk: `ADMIN_PROFILE#${cognitoSubject}`, sk: "#META" },
          ConsistentRead: true,
        }),
      );
      inheritedExtension = clean(savedProfile.Item?.phoneExtension);
    }
    const now = new Date().toISOString();
    if (directory) {
      await ddb.send(
        new UpdateCommand({
          TableName: getDynamoTableName(),
          Key: { pk: directory.pk, sk: directory.sk },
          UpdateExpression:
            "SET cognitoSubject = :subject, cognitoRole = :role, phone = :phone, phoneExtension = :extension, departmentId = :department, departmentName = :departmentName, updatedAt = :now" +
            (applyDirectoryEdits
              ? ", firstName = :firstName, lastName = :lastName, #name = :name"
              : ""),
          ...(applyDirectoryEdits
            ? { ExpressionAttributeNames: { "#name": "name" } }
            : {}),
          ConditionExpression:
            "attribute_exists(pk) AND (attribute_not_exists(cognitoSubject) OR cognitoSubject = :subject)",
          ExpressionAttributeValues: {
            ...(applyDirectoryEdits
              ? {
                  ":firstName": firstName,
                  ":lastName": lastName,
                  ":name": `${firstName} ${lastName}`,
                }
              : {}),
            ":subject": cognitoSubject,
            ":role": effectiveRole,
            ":phone": phone || clean(directory.phone),
            ":extension": applyDirectoryEdits
              ? phoneExtension
              : phoneExtension || clean(directory.phoneExtension),
            ":department": applyDirectoryEdits
              ? departmentId
              : departmentId || clean(directory.departmentId),
            ":departmentName": applyDirectoryEdits
              ? departmentName ||
                (departmentId === clean(directory.departmentId)
                  ? clean(directory.departmentName)
                  : "")
              : departmentName || clean(directory.departmentName),
            ":now": now,
          },
        }),
      );
    } else {
      await ddb.send(
        new PutCommand({
          TableName: getDynamoTableName(),
          Item: {
            pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
            sk: `MANAGER#${email}`,
            type: "cityProgramManager",
            entityType: "COMPLIANCE_MANAGER_DIRECTORY",
            userId: randomUUID(),
            firstName,
            lastName,
            name: `${firstName} ${lastName}`,
            email,
            phone,
            phoneExtension: phoneExtension || inheritedExtension,
            departmentId,
            cognitoSubject,
            departmentName,
            cognitoRole: effectiveRole,
            status: "active",
            createdAt: now,
            updatedAt: now,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
    }
    return jsonResponse(shouldAssignRole ? 201 : 200, {
      user: publicUser(user, effectiveRole),
      invitationStatus,
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const updateAdminUserRole = (event) =>
  supervisorOnly(event, async (body) => {
    const pool = configuredPool();
    if (!pool) return unavailable();
    const username = decodeURIComponent(event.pathParameters?.username ?? "");
    const role = clean(body.role);
    if (!username || !(/** @type {string[]} */ (ROLES).includes(role)))
      return jsonResponse(400, { error: "invalid_role" });
    return withSupervisorMutationLock(async () => {
      const target = await getUser(pool, username);
      const principal = adminPrincipal(event);
      if (sameUser(principal, target))
        return jsonResponse(409, {
          error:
            role !== ADMIN_GROUPS.supervisor
              ? "cannot_demote_self"
              : "cannot_change_own_role",
        });
      if (
        role !== ADMIN_GROUPS.supervisor &&
        (await isLastEnabledSupervisor(pool, target))
      )
        return jsonResponse(409, { error: "last_active_supervisor" });
      await cognito.send(
        new AdminAddUserToGroupCommand({
          UserPoolId: pool,
          Username: username,
          GroupName: role,
        }),
      );
      const cleanupFailures = [];
      for (const group of ADMIN_GROUP_SET) {
        if (group === role) continue;
        try {
          await cognito.send(
            new AdminRemoveUserFromGroupCommand({
              UserPoolId: pool,
              Username: username,
              GroupName: group,
            }),
          );
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.name !== "ResourceNotFoundException"
          ) {
            cleanupFailures.push(group);
          }
        }
      }
      const signedOut =
        role === ADMIN_GROUPS.supervisor ||
        (await signOutEverywhere(pool, username));
      return jsonResponse(200, {
        user: publicUser(target, role),
        ...(signedOut ? {} : { signOut: "failed" }),
        ...(cleanupFailures.length
          ? { warning: "role_cleanup_incomplete", cleanupFailures }
          : {}),
      });
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const suspendAdminUser = (event) =>
  supervisorOnly(event, async () => setEnabled(event, false));

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const reinstateAdminUser = (event) =>
  supervisorOnly(event, async () => setEnabled(event, true));

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const reinviteAdminUser = (event) =>
  supervisorOnly(event, async () => {
    const pool = configuredPool();
    if (!pool) return unavailable();
    const username = decodeURIComponent(event.pathParameters?.username ?? "");
    if (!username) return jsonResponse(400, { error: "username_required" });
    const target = await getAdminUser(pool, username);
    if (!target) return jsonResponse(404, { error: "admin_user_not_found" });
    if (target.Enabled === false)
      return jsonResponse(409, { error: "admin_user_suspended" });
    if (target.UserStatus !== "FORCE_CHANGE_PASSWORD") {
      return jsonResponse(409, { error: "invitation_not_pending" });
    }
    await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: pool,
        Username: username,
        MessageAction: "RESEND",
        DesiredDeliveryMediums: ["EMAIL"],
      }),
    );
    return jsonResponse(200, { user: publicUser(target, target.role) });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const resetAdminUserPassword = (event) =>
  supervisorOnly(event, async () => {
    const pool = configuredPool();
    if (!pool) return unavailable();
    const username = decodeURIComponent(event.pathParameters?.username ?? "");
    if (!username) return jsonResponse(400, { error: "username_required" });
    const target = await getAdminUser(pool, username);
    if (!target) return jsonResponse(404, { error: "admin_user_not_found" });
    if (target.Enabled === false)
      return jsonResponse(409, { error: "admin_user_suspended" });
    if (target.UserStatus === "FORCE_CHANGE_PASSWORD") {
      return jsonResponse(409, { error: "invitation_pending" });
    }
    if (!hasVerifiedContact(target)) {
      return jsonResponse(409, { error: "verified_contact_required" });
    }
    await cognito.send(
      new AdminResetUserPasswordCommand({
        UserPoolId: pool,
        Username: username,
      }),
    );
    return jsonResponse(200, { user: publicUser(target, target.role) });
  });

/**
 * Revoke a user's refresh tokens after a suspension or demotion. The change
 * itself has already succeeded, so a failure here must not turn the response
 * into an error: the user's 15-minute access tokens still expire on their own,
 * and a disabled user can't refresh. Logged without the username.
 * @param {string} pool
 * @param {string} username
 * @returns {Promise<boolean>} whether the sign-out succeeded
 */
async function signOutEverywhere(pool, username) {
  try {
    await cognito.send(
      new AdminUserGlobalSignOutCommand({
        UserPoolId: pool,
        Username: username,
      }),
    );
    return true;
  } catch (error) {
    console.error(
      JSON.stringify({
        marker: "AdminSignOutFailed",
        reason: error instanceof Error ? error.name : "unknown",
      }),
    );
    return false;
  }
}

/** @param {import("aws-lambda").APIGatewayProxyEventV2} event @param {boolean} enabled */
async function setEnabled(event, enabled) {
  const pool = configuredPool();
  if (!pool) return unavailable();
  const username = decodeURIComponent(event.pathParameters?.username ?? "");
  if (!username) return jsonResponse(400, { error: "username_required" });
  const changeEnabled = async () => {
    const target = await getUser(pool, username);
    const principal = adminPrincipal(event);
    if (sameUser(principal, target))
      return jsonResponse(409, {
        error: enabled ? "cannot_reinstate_self" : "cannot_suspend_self",
      });
    if (!enabled && (await isLastEnabledSupervisor(pool, target)))
      return jsonResponse(409, { error: "last_active_supervisor" });
    const Command = enabled ? AdminEnableUserCommand : AdminDisableUserCommand;
    await cognito.send(new Command({ UserPoolId: pool, Username: username }));
    const signedOut = enabled || (await signOutEverywhere(pool, username));
    return jsonResponse(200, {
      user: publicUser({ ...target, Enabled: enabled }, ""),
      ...(signedOut ? {} : { signOut: "failed" }),
    });
  };
  return enabled ? changeEnabled() : withSupervisorMutationLock(changeEnabled);
}

/**
 * Serialize changes that could remove the final active supervisor.
 * @param {() => Promise<import("aws-lambda").APIGatewayProxyStructuredResultV2>} fn
 */
async function withSupervisorMutationLock(fn) {
  const token = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  try {
    await ddb.send(
      new PutCommand({
        TableName: getDynamoTableName(),
        Item: {
          ...SUPERVISOR_MUTATION_LOCK,
          type: "adminMutationLock",
          token,
          expiresAt: now + LOCK_SECONDS,
        },
        ConditionExpression:
          "attribute_not_exists(pk) OR expiresAt < :currentTime",
        ExpressionAttributeValues: { ":currentTime": now },
      }),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      return jsonResponse(409, { error: "admin_user_change_in_progress" });
    }
    throw error;
  }
  try {
    return await fn();
  } finally {
    try {
      await ddb.send(
        new DeleteCommand({
          TableName: getDynamoTableName(),
          Key: SUPERVISOR_MUTATION_LOCK,
          ConditionExpression: "#token = :token",
          ExpressionAttributeNames: { "#token": "token" },
          ExpressionAttributeValues: { ":token": token },
        }),
      );
    } catch (error) {
      console.error("Failed to release supervisor mutation lock", { error });
    }
  }
}

/** @param {string} pool @param {any} target */
async function isLastEnabledSupervisor(pool, target) {
  if (target.Enabled === false) return false;
  const supervisors = await usersInGroup(pool, ADMIN_GROUPS.supervisor);
  const targetSub = attributes(target).sub;
  if (!supervisors.some((user) => attributes(user).sub === targetSub))
    return false;
  return supervisors.filter((user) => user.Enabled !== false).length <= 1;
}

/** @param {string} pool @param {string} group @returns {Promise<import("@aws-sdk/client-cognito-identity-provider").UserType[]>} */
async function usersInGroup(pool, group) {
  /** @type {import("@aws-sdk/client-cognito-identity-provider").UserType[]} */
  const users = [];
  let NextToken;
  do {
    const result =
      /** @type {import("@aws-sdk/client-cognito-identity-provider").ListUsersInGroupCommandOutput} */ (
        await cognito.send(
          new ListUsersInGroupCommand({
            UserPoolId: pool,
            GroupName: group,
            ...(NextToken ? { NextToken } : {}),
          }),
        )
      );
    users.push(...(result.Users ?? []));
    NextToken = result.NextToken;
  } while (NextToken);
  return users;
}

/** @param {string} pool @param {string} username */
async function groupsForUser(pool, username) {
  const result = await cognito.send(
    new AdminListGroupsForUserCommand({
      UserPoolId: pool,
      Username: username,
    }),
  );
  return (result.Groups ?? [])
    .map((/** @type {any} */ group) => group.GroupName ?? "")
    .filter(Boolean);
}

/** @param {string} pool @param {string} username */
async function getUser(pool, username) {
  return cognito.send(
    new AdminGetUserCommand({ UserPoolId: pool, Username: username }),
  );
}

/** @param {string} pool @param {string} username */
async function getAdminUser(pool, username) {
  let target;
  try {
    target = await getUser(pool, username);
  } catch (error) {
    if (error instanceof Error && error.name === "UserNotFoundException") {
      return null;
    }
    throw error;
  }
  const groups = await groupsForUser(pool, username);
  const role = groups.includes(ADMIN_GROUPS.supervisor)
    ? ADMIN_GROUPS.supervisor
    : groups.some((/** @type {string} */ group) => ADMIN_GROUP_SET.has(group))
      ? ADMIN_GROUPS.manager
      : "";
  return role ? { ...target, role } : null;
}

/** @param {any} user @param {string} role */
function publicUser(user, role) {
  const attrs = attributes(user);
  const lifecycleStatus =
    user.Enabled === false
      ? "suspended"
      : ["FORCE_CHANGE_PASSWORD", "UNCONFIRMED"].includes(user.UserStatus)
        ? "invited"
        : "active";
  return {
    username: user.Username ?? "",
    subject: attrs.sub ?? "",
    email: attrs.email ?? user.Username ?? "",
    lastName: attrs.family_name ?? "",
    name:
      attrs.name ??
      [attrs.given_name, attrs.family_name].filter(Boolean).join(" ") ??
      "",
    role,
    enabled: user.Enabled !== false,
    status: user.UserStatus ?? "",
    lifecycleStatus,
    canResetPassword: lifecycleStatus === "active" && hasVerifiedContact(user),
  };
}

/**
 * Completing the emailed temporary-password flow and reaching an authenticated
 * admin session demonstrates control of an email-address username. Record that
 * proof once so Cognito can deliver future password-reset codes. Session access
 * itself must not fail if Cognito cannot persist the attribute; reset remains
 * unavailable until verification succeeds.
 * @param {string | undefined} pool
 * @param {ReturnType<typeof adminPrincipal>} principal
 */
async function verifyAuthenticatedAdminContact(pool, principal) {
  if (!pool || !principal.username.includes("@")) return;
  try {
    const target = await getUser(pool, principal.username);
    const attrs = attributes(target);
    if (
      target.Enabled === false ||
      target.UserStatus === "FORCE_CHANGE_PASSWORD" ||
      attrs.email?.toLowerCase() !== principal.username.toLowerCase() ||
      attrs.email_verified === "true"
    ) {
      return;
    }
    await cognito.send(
      new AdminUpdateUserAttributesCommand({
        UserPoolId: pool,
        Username: principal.username,
        UserAttributes: [{ Name: "email_verified", Value: "true" }],
      }),
    );
  } catch (error) {
    console.error("Failed to record authenticated admin email verification", {
      username: principal.username,
      error,
    });
  }
}

/** @param {any} user */
function hasVerifiedContact(user) {
  const attrs = attributes(user);
  return (
    attrs.email_verified === "true" || attrs.phone_number_verified === "true"
  );
}

/** @param {any} user @returns {Record<string, string>} */
function attributes(user) {
  return Object.fromEntries(
    (user.UserAttributes ?? user.Attributes ?? []).map(
      (/** @type {any} */ attribute) => [attribute.Name, attribute.Value],
    ),
  );
}

/** @param {ReturnType<typeof adminPrincipal>} principal @param {any} target */
function sameUser(principal, target) {
  const attrs = attributes(target);
  return Boolean(
    (principal.subject && principal.subject === attrs.sub) ||
      (principal.username && principal.username === target.Username),
  );
}

function configuredPool() {
  return localDirectory
    ? "local-admin-directory"
    : getConfig().cognitoUserPoolId;
}

function unavailable() {
  return jsonResponse(503, { error: "cognito_not_configured" });
}

/** @param {unknown} value */
function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Convert accepted North American contact numbers to Cognito's E.164 form.
 * @param {unknown} value
 */
function toCognitoPhoneNumber(value) {
  const digits = clean(value).replace(/\D/g, "");
  const national =
    digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return national.length === 10 ? `+1${national}` : "";
}
