import {
  canAddProviderSite,
  providerDiscoverySites,
  providerSiteState,
  enrollmentBindings,
  providerBindingId,
} from "../lib/provider-enrollment.js";
import { batchGet } from "../lib/status-batch-get.js";

import {
  adminOnly,
  adminPrincipal,
  provisioningOrSupervisor,
} from "../lib/admin-auth.js";
import {
  provisioningActiveParent,
  provisioningCheckpoint,
  provisioningOperation,
} from "../lib/provisioning-operation.js";
import { provisioningVerifier } from "./setup-codes.js";
import {
  getPerson,
  personKey,
  personEmailChange,
  personRecord,
  personPut,
  updatePersonRecord,
} from "../lib/people.js";
import {
  generateEnrollmentCode,
  enrollmentCodeVerifier,
} from "./enrollment-codes.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { URLSearchParams } from "node:url";
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { getDynamoTableName } from "../config.js";
import { ddb } from "../db.js";
import { jsonResponse } from "../http.js";
import { sendProviderManagerEnrollmentEmail } from "../integrations/email.js";

/** Keep internal provisioning and its conflict handling limited to creation and grant issuance.
 * @type {typeof provisioningOrSupervisor} */
const provisioningOrAdmin = (event, fn) =>
  provisioningOperation(event)
    ? provisioningOrSupervisor(event, fn)
    : adminOnly(event, fn);

const GRANT_TTL_MS = 24 * 60 * 60 * 1000;

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const listProviderManagers = (event) =>
  adminOnly(event, async () => {
    const providerId = event.pathParameters?.providerId ?? "";
    const [providerResult, managersResult, enrollmentsResult] =
      await Promise.all([
        get(providerKey(providerId, "#META")),
        query(providerId, "PROVIDER_MANAGER#", true, true),
        query(providerId, "PROVIDER_MANAGER_ENROLLMENT#", true, true),
      ]);
    if (!providerResult.Item) {
      return jsonResponse(404, { error: "provider_not_found" });
    }
    const enrollments = await reconcileEnrollmentStatus(
      enrollmentsResult.Items ?? [],
      managersResult.Items ?? [],
      providerId,
      providerResult.Item.status !== "inactive",
    );
    const counts = new Map();
    for (const enrollment of enrollments) {
      if (enrollment.status === "revoked") continue;
      counts.set(
        enrollment.membershipId,
        Number(counts.get(enrollment.membershipId) ?? 0) + 1,
      );
    }
    return jsonResponse(200, {
      managers: (managersResult.Items ?? []).map((item) => ({
        ...publicManager(item),
        activeDeviceCount:
          item.status === "active"
            ? Number(counts.get(item.membershipId) ?? 0)
            : 0,
      })),
      enrollments: enrollments.map(publicEnrollment),
    });
  });

/** @param {import("aws-lambda").APIGatewayProxyEventV2} event */
export const createProviderManager = (event) =>
  provisioningOrAdmin(event, async (body) => {
    const providerId = event.pathParameters?.providerId ?? "";
    const operation = provisioningOperation(event);
    const input = managerInput(body);
    if (!input.value) return jsonResponse(400, { error: input.error });
    const providerResult = await get(
      providerKey(providerId, "#META"),
      Boolean(operation),
    );
    if (!providerResult.Item || providerResult.Item.status === "inactive") {
      return jsonResponse(404, { error: "provider_not_found" });
    }
    const { email } = input.value;
    const emailGuard = operation
      ? providerKey(providerId, `PROVISIONING_MANAGER_EMAIL#${stableId(email)}`)
      : null;
    // Read the email guard before the roster. The transaction then rejects a
    // concurrent API creation for this email without tying person IDs to email.
    const priorEmailGuard = emailGuard
      ? (await get(emailGuard, true)).Item
      : null;
    if (operation) {
      const [{ error }, managers] = await Promise.all([
        providerEnrollmentSites(providerId, true),
        query(providerId, "PROVIDER_MANAGER#", true, true),
      ]);
      if (error) return error;
      const matches = (managers.Items ?? []).filter(
        (manager) => clean(manager.email).toLowerCase() === email,
      );
      if (matches.length) {
        const existing =
          matches.length === 1 && matches[0].status === "active"
            ? matches[0]
            : null;
        if (!operation.reuseMembership || !existing)
          return jsonResponse(409, {
            error: "provider_manager_email_already_assigned",
          });
        try {
          await ddb.send(
            new TransactWriteCommand({
              TransactItems: [
                ...provisioningActiveParent(
                  event,
                  providerKey(providerId, "#META").pk,
                ),
                ...provisioningCheckpoint(event, "membership", {
                  providerId,
                  membershipId: existing.membershipId,
                }),
                {
                  ConditionCheck: {
                    TableName: getDynamoTableName(),
                    Key: { pk: existing.pk, sk: existing.sk },
                    ConditionExpression: "#status = :active AND email = :email",
                    ExpressionAttributeNames: { "#status": "status" },
                    ExpressionAttributeValues: {
                      ":active": "active",
                      ":email": email,
                    },
                  },
                },
              ],
            }),
          );
        } catch (error) {
          if (isConflict(error))
            return jsonResponse(409, { error: "provider_manager_conflict" });
          throw error;
        }
        return jsonResponse(200, { manager: publicManager(existing) });
      }
    }
    const now = new Date().toISOString();
    const membershipId = randomUUID();
    /** @type {Record<string, any>} */
    const item = {
      pk: `PROVIDER#${providerId}`,
      sk: `PROVIDER_MANAGER#${membershipId}`,
      type: "providerManagerMembership",
      entityType: "PROVIDER_MANAGER_MEMBERSHIP",
      membershipId,
      managerId: membershipId,
      providerId,
      ...input.value,
      status: "active",
      generation: 1,
      createdAt: now,
      createdBy: actorId(event),
      updatedAt: now,
      updatedBy: actorId(event),
    };
    const existingPerson = body.personId
      ? await getPerson(String(body.personId))
      : null;
    if (
      body.personId &&
      (!existingPerson || existingPerson.status !== "active")
    )
      return jsonResponse(404, { error: "person_not_found" });
    if (existingPerson) {
      for (const source of existingPerson.sources.filter(
        (/** @type {{pk:string,sk:string}} */ source) =>
          source.pk === `PROVIDER#${providerId}` &&
          source.sk.startsWith("PROVIDER_MANAGER#"),
      )) {
        const current = await get(source);
        if (current.Item?.status === "active")
          return jsonResponse(409, {
            error: "provider_manager_already_assigned",
          });
      }
    }
    const emailChange = existingPerson ? null : await personEmailChange(email);
    if (emailChange?.matches.length)
      return jsonResponse(409, { error: "person_email_in_use" });
    const person = existingPerson
      ? {
          ...existingPerson,
          sources: [...existingPerson.sources, { pk: item.pk, sk: item.sk }],
          revision: randomUUID(),
        }
      : personRecord(
          { ...input.value, primaryProviderId: providerId },
          membershipId,
          [{ pk: item.pk, sk: item.sk }],
        );
    item.personId = person.personId;
    if (existingPerson)
      Object.assign(item, {
        firstName: person.firstName,
        lastName: person.lastName,
        name: person.name,
        email: person.email,
        phone: person.phone,
        phoneExtension: person.phoneExtension,
      });
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            personPut(person, existingPerson?.revision),
            ...(emailChange ? [emailChange.write] : []),
            put(item),
            put(emailDirectory(item, now)),
            ...(emailGuard
              ? [
                  {
                    Put: {
                      TableName: getDynamoTableName(),
                      Item: { ...emailGuard, membershipId },
                      ConditionExpression: priorEmailGuard
                        ? "membershipId = :previousMembership"
                        : "attribute_not_exists(pk)",
                      ...(priorEmailGuard
                        ? {
                            ExpressionAttributeValues: {
                              ":previousMembership":
                                priorEmailGuard.membershipId,
                            },
                          }
                        : {}),
                    },
                  },
                ]
              : []),
            ...provisioningActiveParent(event, `PROVIDER#${providerId}`),
            ...provisioningCheckpoint(event, "membership", {
              providerId,
              membershipId,
            }),
            put(
              providerAudit(providerId, "provider_manager_created", now, {
                membershipId,
                actor: actorId(event),
              }),
            ),
          ],
        }),
      );
    } catch (error) {
      if (isConflict(error)) {
        return jsonResponse(409, { error: "provider_manager_conflict" });
      }
      throw error;
    }
    return jsonResponse(201, { manager: publicManager(item) });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const updateProviderManager = (event) =>
  adminOnly(event, async (body) => {
    const providerId = event.pathParameters?.providerId ?? "";
    const membershipId = event.pathParameters?.membershipId ?? "";
    const input = managerInput(body);
    if (input.error) return jsonResponse(400, { error: input.error });
    const manager = await findManager(providerId, membershipId);
    if (!manager) {
      return jsonResponse(404, { error: "provider_manager_not_found" });
    }
    if (manager.personId) {
      const person = await getPerson(manager.personId);
      if (!person || person.status === "inactive")
        return jsonResponse(409, { error: "person_not_found" });
      try {
        await updatePersonRecord(person, input.value || {}, actorId(event));
      } catch (error) {
        if (error instanceof Error && error.message === "person_email_in_use")
          return jsonResponse(409, { error: "person_email_in_use" });
        if (isConflict(error))
          return jsonResponse(409, { error: "provider_manager_conflict" });
        throw error;
      }
      return jsonResponse(200, {
        manager: publicManager({ ...manager, ...input.value }),
      });
    }
    const now = new Date().toISOString();
    const updated = {
      ...manager,
      ...input.value,
      updatedAt: now,
      updatedBy: actorId(event),
    };
    /** @type {import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]} */
    const items = [
      {
        Update: {
          TableName: getDynamoTableName(),
          Key: { pk: manager.pk, sk: manager.sk },
          UpdateExpression:
            "SET firstName = :firstName, lastName = :lastName, #name = :name, email = :email, phone = :phone, phoneExtension = :extension, updatedAt = :now, updatedBy = :actor",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeNames: { "#name": "name" },
          ExpressionAttributeValues: {
            ":firstName": updated.firstName,
            ":lastName": updated.lastName,
            ":name": updated.name,
            ":email": updated.email,
            ":phone": updated.phone,
            ":extension": updated.phoneExtension,
            ":now": now,
            ":actor": actorId(event),
          },
        },
      },
      put(
        providerAudit(providerId, "provider_manager_updated", now, {
          membershipId,
          actor: actorId(event),
        }),
      ),
    ];
    if (manager.email !== updated.email && manager.status === "active") {
      items.push(
        {
          Delete: {
            TableName: getDynamoTableName(),
            Key: providerManagerEmailKey(
              manager.email,
              providerId,
              membershipId,
            ),
          },
        },
        put(emailDirectory(updated, now)),
      );
    }
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (error) {
      if (isConflict(error)) {
        return jsonResponse(409, { error: "provider_manager_conflict" });
      }
      throw error;
    }
    return jsonResponse(200, { manager: publicManager(updated) });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const deactivateProviderManager = (event) =>
  adminOnly(event, async () => setProviderManagerStatus(event, "inactive"));

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const reinstateProviderManager = (event) =>
  adminOnly(event, async () => setProviderManagerStatus(event, "active"));

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const listProviderManagerGrants = (event) =>
  adminOnly(event, async () => {
    const providerId = event.pathParameters?.providerId ?? "";
    const result = await query(providerId, "PROVIDER_MANAGER_GRANT#", false);
    const now = new Date().toISOString();
    return jsonResponse(200, {
      grants: (result.Items ?? []).map((item) => publicGrant(item, now)),
    });
  });

/** @param {import("aws-lambda").APIGatewayProxyEventV2} event */
export const createProviderManagerGrant = (event) =>
  provisioningOrAdmin(event, async (body) => {
    const providerId = event.pathParameters?.providerId ?? "";
    const membershipId = clean(body.membershipId);
    if (!membershipId) {
      return jsonResponse(400, { error: "provider_manager_required" });
    }
    const operation = provisioningOperation(event);
    const [providerResult, manager, siteResult, currentResult] =
      await Promise.all([
        get(providerKey(providerId, "#META"), Boolean(operation)),
        operation
          ? get(
              providerKey(providerId, `PROVIDER_MANAGER#${membershipId}`),
              true,
            ).then(({ Item }) => Item)
          : findManager(providerId, membershipId),
        providerEnrollmentSites(providerId, Boolean(operation)),
        get(
          providerKey(
            providerId,
            `PROVIDER_MANAGER_GRANT_CURRENT#${membershipId}`,
          ),
          true,
        ),
      ]);
    if (!providerResult.Item || providerResult.Item.status === "inactive") {
      return jsonResponse(404, { error: "provider_not_found" });
    }
    if (!manager || manager.status !== "active") {
      return jsonResponse(404, { error: "provider_manager_not_found" });
    }
    if (siteResult.error) return siteResult.error;
    const siteCount = siteResult.siteCount;
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + GRANT_TTL_MS).toISOString();
    const grantId = randomUUID();
    if (
      body.deliveryMode !== undefined &&
      body.deliveryMode !== "link" &&
      body.deliveryMode !== "code"
    ) {
      return jsonResponse(400, { error: "invalid_delivery_mode" });
    }
    const deliveryMode = body.deliveryMode === "code" ? "code" : "link";
    const deliveryChannel = body.deliveryChannel ?? "email";
    if (
      (deliveryChannel !== "email" && deliveryChannel !== "screen") ||
      (deliveryChannel === "screen" && deliveryMode !== "code")
    )
      return jsonResponse(400, { error: "invalid_delivery_channel" });
    const token =
      deliveryMode === "code"
        ? await generateEnrollmentCode()
        : operation
          ? await provisioningVerifier("invite", grantId)
          : randomBytes(32).toString("base64url");
    const tokenHash =
      deliveryMode === "code"
        ? await enrollmentCodeVerifier(token)
        : createHash("sha256").update(token).digest("hex");
    const grant = {
      pk: `PROVIDER#${providerId}`,
      sk: `PROVIDER_MANAGER_GRANT#${nowIso}#${grantId}`,
      type: "providerManagerEnrollmentGrant",
      entityType: "PROVIDER_MANAGER_ENROLLMENT_GRANT",
      scope: "provider",
      grantId,
      providerId,
      providerName: providerResult.Item.name,
      membershipId,
      membershipGeneration: Number(manager.generation ?? 1),
      accessLevel: "manager",
      tokenHash,
      deliveryMode,
      deliveryChannel,
      status: "pending",
      deliveryStatus: deliveryChannel === "screen" ? "issued" : "queued",
      ...(deliveryChannel === "screen" ? { deliveryProvider: "screen" } : {}),
      issuedTo: manager.email,
      ...(operation ? { recipientName: manager.name } : {}),
      issuedBy: actorId(event),
      siteCountAtIssue: siteCount,
      createdAt: nowIso,
      expiresAt,
    };
    const current = currentResult.Item;
    if (current && current.expiresAt > nowIso) {
      return jsonResponse(409, {
        error: "provider_manager_grant_already_active",
      });
    }
    /** @type {import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]} */
    const items = [
      put(grant),
      put({
        pk: `ENROLLMENT_TOKEN#${tokenHash}`,
        sk: "#META",
        type: "enrollmentGrantToken",
        scope: "provider",
        grantPk: grant.pk,
        grantSk: grant.sk,
        grantId,
        providerId,
        expiresAt,
      }),
      {
        Put: {
          TableName: getDynamoTableName(),
          Item: {
            pk: `PROVIDER#${providerId}`,
            sk: `PROVIDER_MANAGER_GRANT_CURRENT#${membershipId}`,
            type: "currentProviderManagerEnrollmentGrant",
            providerId,
            membershipId,
            grantId,
            grantPk: grant.pk,
            grantSk: grant.sk,
            tokenHash,
            expiresAt,
            updatedAt: nowIso,
          },
          ConditionExpression: "attribute_not_exists(pk) OR expiresAt <= :now",
          ExpressionAttributeValues: { ":now": nowIso },
        },
      },
      put(
        providerAudit(providerId, "provider_manager_grant_issued", nowIso, {
          membershipId,
          grantId,
          siteCount,
          actor: actorId(event),
        }),
      ),
    ];
    items.push(
      ...provisioningActiveParent(event, `PROVIDER#${providerId}`),
      ...provisioningCheckpoint(event, "ready", {
        providerId,
        membershipId,
        grantId,
        grantPk: grant.pk,
        grantSk: grant.sk,
      }),
    );
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (error) {
      if (isConflict(error)) {
        return jsonResponse(409, { error: "provider_manager_grant_conflict" });
      }
      throw error;
    }
    if (operation) return jsonResponse(201, { grantId });
    const enrollmentUrl =
      deliveryMode === "code"
        ? new URL(
            "#login=1",
            process.env.PROVIDER_APP_URL ?? "http://localhost:5173/",
          ).toString()
        : enrollmentLink(
            process.env.PROVIDER_APP_URL ?? "http://localhost:5173/",
            grantId,
            token,
          );
    if (deliveryChannel === "screen") {
      return jsonResponse(201, {
        grant: publicGrant(grant, nowIso),
        enrollmentCode: token,
      });
    }

    let deliveryStatus = "accepted";
    let deliveryProvider = configuredDeliveryProvider();
    let messageId = "";
    try {
      const delivery = await sendProviderManagerEnrollmentEmail({
        to: String(manager.email),
        managerName: String(manager.name),
        providerName: String(providerResult.Item.name),
        siteCount,
        enrollmentUrl,
        ...(deliveryMode === "code" ? { enrollmentCode: token } : {}),
        expiresAt,
      });
      deliveryProvider = delivery.provider;
      messageId = delivery.messageId;
    } catch {
      deliveryStatus = "failed";
    }
    await updateDelivery(grant, deliveryStatus, deliveryProvider, messageId);
    return jsonResponse(201, {
      grant: publicGrant(
        { ...grant, deliveryStatus, deliveryProvider },
        nowIso,
      ),
      enrollmentUrl,
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const cancelProviderManagerGrant = (event) =>
  adminOnly(event, async () => {
    const providerId = event.pathParameters?.providerId ?? "";
    const grantId = event.pathParameters?.grantId ?? "";
    const grants = await query(providerId, "PROVIDER_MANAGER_GRANT#");
    const grant = (grants.Items ?? []).find(
      (item) => item.grantId === grantId && item.status === "pending",
    );
    if (!grant) {
      return jsonResponse(404, { error: "provider_manager_grant_not_found" });
    }
    const now = new Date().toISOString();
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: getDynamoTableName(),
                Key: { pk: grant.pk, sk: grant.sk },
                UpdateExpression:
                  "SET #status = :cancelled, cancelledAt = :now, cancelledBy = :actor",
                ConditionExpression: "#status = :pending",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: {
                  ":pending": "pending",
                  ":cancelled": "cancelled",
                  ":now": now,
                  ":actor": actorId(event),
                },
              },
            },
            {
              Delete: {
                TableName: getDynamoTableName(),
                Key: { pk: `ENROLLMENT_TOKEN#${grant.tokenHash}`, sk: "#META" },
              },
            },
            {
              Delete: {
                TableName: getDynamoTableName(),
                Key: providerKey(
                  providerId,
                  `PROVIDER_MANAGER_GRANT_CURRENT#${grant.membershipId}`,
                ),
                ConditionExpression:
                  "attribute_not_exists(pk) OR grantId = :grantId",
                ExpressionAttributeValues: { ":grantId": grantId },
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (isConflict(error)) {
        return jsonResponse(409, { error: "provider_manager_grant_conflict" });
      }
      throw error;
    }
    return jsonResponse(200, { cancelled: true, grantId });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const revokeProviderManagerEnrollment = (event) =>
  adminOnly(event, async () => {
    const providerId = event.pathParameters?.providerId ?? "";
    const enrollmentId = event.pathParameters?.enrollmentId ?? "";
    const enrollment = (
      await get(
        providerKey(providerId, `PROVIDER_MANAGER_ENROLLMENT#${enrollmentId}`),
        true,
      )
    ).Item;
    if (!enrollment || !["active", "revoked"].includes(enrollment.status)) {
      return jsonResponse(404, {
        error: "provider_manager_enrollment_not_found",
      });
    }
    const TableName = getDynamoTableName();
    const Key = { pk: enrollment.pk, sk: enrollment.sk };
    const now = new Date().toISOString();
    const actor = actorId(event);
    const detail = {
      membershipId: enrollment.membershipId,
      enrollmentId,
      physicalDeviceId: enrollment.physicalDeviceId,
      actor,
    };
    try {
      // Close the enrollment before enumerating. Every first selection checks
      // this same row, so a racing new site is either included or rejected.
      if (enrollment.status === "active") {
        await ddb.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName,
                  Key,
                  UpdateExpression:
                    "SET #s = :revoked, revokedAt = :now, revokedBy = :actor, cleanupPending = :pending",
                  ConditionExpression: "#s = :active",
                  ExpressionAttributeNames: { "#s": "status" },
                  ExpressionAttributeValues: {
                    ":pending": true,
                    ":active": "active",
                    ":revoked": "revoked",
                    ":now": now,
                    ":actor": actor,
                  },
                },
              },
              put(
                providerAudit(
                  providerId,
                  "provider_manager_enrollment_revoked",
                  now,
                  detail,
                ),
              ),
            ],
          }),
        );
      }
      // The deployment backfill publishes this marker only after every
      // historical selection is indexed. Never report partial cleanup as done.
      if (enrollment.selectionIndexVersion !== 1)
        return jsonResponse(409, {
          error: "provider_manager_enrollment_conflict",
        });
      const bindings = (
        await enrollmentBindings(providerId, enrollment)
      ).filter((b) => b.status === "active");
      let count = Number(enrollment.revokedBindingCount ?? 0);
      // Three projections per site plus one progress update. Retrying after
      // interruption skips completed batches without double counting them.
      // The last transaction clears the retry flag, even for an empty scan.
      for (
        let offset = 0;
        offset < Math.max(1, bindings.length);
        offset += 33
      ) {
        const batch = bindings.slice(offset, offset + 33);
        const updates = await enrollmentCleanupWrites(batch, now, actor);
        await ddb.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName,
                  Key,
                  UpdateExpression:
                    "SET cleanupPending = :pending ADD revokedBindingCount :increment",
                  ConditionExpression:
                    "#s = :revoked AND (attribute_not_exists(revokedBindingCount) OR revokedBindingCount = :previous)",
                  ExpressionAttributeNames: { "#s": "status" },
                  ExpressionAttributeValues: {
                    ":revoked": "revoked",
                    ":pending": offset + batch.length < bindings.length,
                    ":increment": batch.length,
                    ":previous": count,
                  },
                },
              },
              ...updates,
            ],
          }),
        );
        count += batch.length;
      }
      return jsonResponse(200, {
        revoked: true,
        enrollmentId,
        revokedBindingCount: count,
      });
    } catch (error) {
      if (isConflict(error))
        return jsonResponse(409, {
          error: "provider_manager_enrollment_conflict",
        });
      throw error;
    }
  });

/** @param {import("aws-lambda").APIGatewayProxyEventV2} event @param {"active"|"inactive"} status */
async function setProviderManagerStatus(event, status) {
  const providerId = event.pathParameters?.providerId ?? "";
  const membershipId = event.pathParameters?.membershipId ?? "";
  const manager = await findManager(providerId, membershipId);
  if (!manager) {
    return jsonResponse(404, { error: "provider_manager_not_found" });
  }
  if (manager.status === status) {
    return jsonResponse(200, {
      manager: publicManager(manager),
      unchanged: true,
    });
  }
  const now = new Date().toISOString();
  const expression =
    status === "inactive"
      ? "SET #status = :status, generation = generation + :one, deactivatedAt = :now, updatedAt = :now, updatedBy = :actor"
      : "SET #status = :status, reinstatedAt = :now, updatedAt = :now, updatedBy = :actor REMOVE deactivatedAt";
  /** @type {import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]} */
  const items = [
    {
      Update: {
        TableName: getDynamoTableName(),
        Key: { pk: manager.pk, sk: manager.sk },
        UpdateExpression: expression,
        ConditionExpression: "#status = :expected",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":status": status,
          ":expected": status === "inactive" ? "active" : "inactive",
          ...(status === "inactive" ? { ":one": 1 } : {}),
          ":now": now,
          ":actor": actorId(event),
        },
      },
    },
    put(
      providerAudit(
        providerId,
        status === "inactive"
          ? "provider_manager_deactivated"
          : "provider_manager_reinstated",
        now,
        { membershipId, actor: actorId(event) },
      ),
    ),
  ];
  if (status === "inactive") {
    items.push({
      Delete: {
        TableName: getDynamoTableName(),
        Key: providerManagerEmailKey(manager.email, providerId, membershipId),
      },
    });
  } else {
    items.push(put(emailDirectory({ ...manager, status }, now)));
    if (manager.personId) {
      items.push({
        ConditionCheck: {
          TableName: getDynamoTableName(),
          Key: personKey(manager.personId),
          ConditionExpression: "#status = :active",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":active": "active" },
        },
      });
    }
  }
  try {
    await ddb.send(new TransactWriteCommand({ TransactItems: items }));
  } catch (error) {
    if (isConflict(error)) {
      return jsonResponse(409, { error: "provider_manager_conflict" });
    }
    throw error;
  }
  return jsonResponse(200, {
    manager: publicManager({
      ...manager,
      status,
      generation:
        status === "inactive"
          ? Number(manager.generation ?? 1) + 1
          : manager.generation,
      updatedAt: now,
    }),
  });
}

function configuredDeliveryProvider() {
  return process.env.EMAIL_TRANSPORT === "smtp" ? "smtp" : "ses";
}

/** @param {string} providerId @param {boolean} consistentRead */
async function providerEnrollmentSites(providerId, consistentRead) {
  const sites = await query(providerId, "SITE#", true, consistentRead);
  const siteCount = (sites.Items ?? []).filter(
    (site) => site.status !== "inactive",
  ).length;
  if (!siteCount)
    return {
      error: jsonResponse(409, { error: "provider_has_no_active_sites" }),
    };
  return { siteCount };
}

/** @param {string} providerId @param {string} membershipId */
async function findManager(providerId, membershipId) {
  const result = await query(providerId, "PROVIDER_MANAGER#");
  return (result.Items ?? []).find(
    (item) => String(item.membershipId) === membershipId,
  );
}

/** @param {Record<string, unknown>} body */
function managerInput(body) {
  const firstName = clean(body.firstName);
  const lastName = clean(body.lastName);
  const email = clean(body.email).toLocaleLowerCase("en-US");
  const phone = clean(body.phone);
  if (
    !firstName ||
    !lastName ||
    firstName.length > 100 ||
    lastName.length > 100
  ) {
    return { error: "provider_manager_name_required" };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) {
    return { error: "provider_manager_email_invalid" };
  }
  if (!phone || phone.length > 40) {
    return { error: "provider_manager_phone_required" };
  }
  return {
    value: {
      firstName,
      lastName,
      name: `${firstName} ${lastName}`,
      email,
      phone,
      phoneExtension: clean(body.phoneExtension).slice(0, 20),
    },
  };
}

/** @param {Record<string, any>} item */
function publicManager(item) {
  return {
    personId: item.personId,
    membershipId: item.membershipId,
    providerId: item.providerId,
    firstName: item.firstName,
    lastName: item.lastName,
    name: item.name,
    email: item.email,
    phone: item.phone,
    phoneExtension: item.phoneExtension,
    status: item.status,
    generation: Number(item.generation ?? 1),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

/** @param {Record<string, any>} item @param {string} now */
function publicGrant(item, now) {
  return {
    deliveryMode: item.deliveryMode ?? "link",
    deliveryChannel: item.deliveryChannel ?? "email",
    grantId: item.grantId,
    membershipId: item.membershipId,
    providerId: item.providerId,
    providerName: item.providerName,
    siteCount: item.redeemedSiteCount ?? item.siteCountAtIssue,
    status:
      item.status === "pending" && item.expiresAt <= now
        ? "expired"
        : item.status,
    deliveryStatus: item.deliveryStatus,
    deliveryProvider: item.deliveryProvider,
    securityNotificationStatus: item.securityNotificationStatus,
    issuedTo: item.issuedTo,
    issuedBy: item.issuedBy,
    createdAt: item.createdAt,
    expiresAt: item.expiresAt,
  };
}

/** @param {Record<string, any>} item */
function publicEnrollment(item) {
  return {
    enrollmentId: item.enrollmentId,
    membershipId: item.membershipId,
    physicalDeviceId: item.physicalDeviceId,
    status: item.status,
    cleanupPending: item.status === "revoked" && item.cleanupPending === true,
    siteCount: item.siteCount,
    activeSiteCount:
      item.status === "revoked"
        ? 0
        : Number(item.activeBindingCount ?? item.siteCount ?? 0),
    createdAt: item.createdAt,
  };
}

/** Read optional projections consistently and check their presence again at
 * commit. A missing row stays absent, and a replacement cannot be revoked.
 * @param {Record<string,any>[]} bindings @param {string} now @param {string} actor */
async function enrollmentCleanupWrites(bindings, now, actor) {
  const TableName = getDynamoTableName();
  const targets = bindings.map((binding) => ({
    binding,
    device: { pk: "SITE#" + binding.siteId, sk: "DEVICE#" + binding.bindingId },
    pointer: {
      pk: "PHYSICAL_DEVICE#" + binding.physicalDeviceId,
      sk: "BINDING#" + binding.bindingId,
    },
  }));
  const rows = await batchGet(
    targets.flatMap(({ device, pointer }) => [device, pointer]),
  );
  const rowKey = (/** @type {Record<string,any>} */ row) =>
    JSON.stringify([row.pk, row.sk]);
  const present = new Set(rows.map(rowKey));
  return targets.flatMap(({ binding, device, pointer }) => {
    const identity = {
      ":site": binding.siteId,
      ":binding": binding.bindingId,
      ":physical": binding.physicalDeviceId,
      ":enrollment": binding.providerEnrollmentId,
    };
    const sameBinding =
      "siteId = :site AND bindingId = :binding AND physicalDeviceId = :physical";
    const revoke = (
      /** @type {{pk:string,sk:string}} */ Key,
      isDevice = false,
    ) => ({
      Update: {
        TableName,
        Key,
        UpdateExpression:
          "SET #status = :revoked, revokedAt = :now, updatedAt = :now, revokedReason = :reason, revokedBy = :actor ADD tokenGeneration :one",
        ConditionExpression:
          sameBinding +
          " AND providerEnrollmentId = :enrollment AND authorityScope = :scope AND providerId = :provider AND providerMembershipId = :member AND providerMembershipGeneration = :generation" +
          (isDevice ? " AND deviceId = :binding" : " AND #status = :active"),
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ...identity,
          ":scope": "provider",
          ":provider": binding.providerId,
          ":member": binding.providerMembershipId,
          ":generation": binding.providerMembershipGeneration,
          ...(isDevice ? {} : { ":active": "active" }),
          ":revoked": "revoked",
          ":now": now,
          ":actor": actor,
          ":reason": "provider_manager_enrollment_revoked",
          ":one": 1,
        },
      },
    });
    const absent = (/** @type {{pk:string,sk:string}} */ Key) => ({
      ConditionCheck: {
        TableName,
        Key,
        ConditionExpression: "attribute_not_exists(pk)",
      },
    });
    return [
      revoke({ pk: device.pk, sk: "DEVICE_BINDING#" + binding.bindingId }),
      present.has(rowKey(device)) ? revoke(device, true) : absent(device),
      present.has(rowKey(pointer))
        ? {
            Update: {
              TableName,
              Key: pointer,
              UpdateExpression:
                "SET #status = :revoked, revokedAt = :now, updatedAt = :now",
              ConditionExpression:
                sameBinding +
                " AND (attribute_not_exists(providerEnrollmentId) OR providerEnrollmentId = :enrollment)",
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: {
                ...identity,
                ":revoked": "revoked",
                ":now": now,
              },
            },
          }
        : absent(pointer),
    ];
  });
}

/** @param {Record<string, any>} manager @param {string} now */
function emailDirectory(manager, now) {
  return {
    ...providerManagerEmailKey(
      manager.email,
      manager.providerId,
      manager.membershipId,
    ),
    type: "providerManagerEmailDirectory",
    membershipId: manager.membershipId,
    managerId: manager.managerId ?? manager.membershipId,
    providerId: manager.providerId,
    status: manager.status,
    createdAt: now,
  };
}

/** @param {string} email @param {string} providerId @param {string} membershipId */
function providerManagerEmailKey(email, providerId, membershipId) {
  return {
    pk: `PROVIDER_MANAGER_EMAIL#${stableId(email)}`,
    sk: `PROVIDER#${providerId}#MEMBERSHIP#${membershipId}`,
  };
}

/** @param {string} providerId @param {string} eventType @param {string} createdAt @param {Record<string, unknown>} detail */
function providerAudit(providerId, eventType, createdAt, detail) {
  return {
    pk: `PROVIDER#${providerId}`,
    sk: `AUDIT#${createdAt}#${randomUUID()}`,
    type: "providerAuditEvent",
    providerId,
    eventType,
    createdAt,
    ...detail,
  };
}

/** @param {Record<string, any>} grant @param {string} status @param {string} provider @param {string} messageId */
async function updateDelivery(grant, status, provider, messageId) {
  await ddb.send(
    new UpdateCommand({
      TableName: getDynamoTableName(),
      Key: { pk: grant.pk, sk: grant.sk },
      UpdateExpression:
        "SET deliveryStatus = :status, deliveryProvider = :provider, deliveryMessageId = :messageId, deliveryUpdatedAt = :now",
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeValues: {
        ":status": status,
        ":provider": provider,
        ":messageId": messageId,
        ":now": new Date().toISOString(),
      },
    }),
  );
}

/** @param {string} appUrl @param {string} grantId @param {string} token */
function enrollmentLink(appUrl, grantId, token) {
  const url = new URL(appUrl);
  const fragment = new URLSearchParams(url.hash.slice(1));
  fragment.set("enrollment_grant", grantId);
  fragment.set("enrollment_token", token);
  url.hash = fragment.toString();
  return url.toString();
}

/** @param {string} providerId @param {string} sk */
function providerKey(providerId, sk) {
  return { pk: `PROVIDER#${providerId}`, sk };
}

/** @param {{pk:string,sk:string}} Key @param {boolean} [ConsistentRead] */
function get(Key, ConsistentRead = false) {
  return ddb.send(
    new GetCommand({
      TableName: getDynamoTableName(),
      Key,
      ConsistentRead,
    }),
  );
}

/** @param {string} providerId @param {string} prefix @param {boolean} [ascending] @param {boolean} [consistentRead] */
async function query(
  providerId,
  prefix,
  ascending = true,
  consistentRead = false,
) {
  const Items = [];
  let ExclusiveStartKey;
  do {
    /** @type {import("@aws-sdk/lib-dynamodb").QueryCommandOutput} */
    const page = await ddb.send(
      new QueryCommand({
        TableName: getDynamoTableName(),
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: {
          ":pk": `PROVIDER#${providerId}`,
          ":prefix": prefix,
        },
        ScanIndexForward: ascending,
        ...(consistentRead ? { ConsistentRead: true } : {}),
        ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
      }),
    );
    Items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return { Items };
}

/**
 * Resolve enrollment display state from authoritative physical and binding rows.
 * @param {Array<Record<string, any>>} enrollments
 * @param {Array<Record<string, any>>} managers
 * @param {string} providerId @param {boolean} enabled
 */
async function reconcileEnrollmentStatus(
  enrollments,
  managers,
  providerId,
  enabled,
) {
  const byMembership = new Map(managers.map((m) => [m.membershipId, m]));
  // Deactivation invalidates the enrollment before its cleanup starts. Keep
  // these rows actionable without reading every site for an obsolete grant.
  const eligible = new Set(
    enrollments.filter((item) => {
      const manager = byMembership.get(item.membershipId);
      return (
        item.status !== "revoked" &&
        manager?.status === "active" &&
        manager.generation === item.membershipGeneration
      );
    }),
  );
  const sites =
    enabled && eligible.size ? await providerDiscoverySites(providerId) : [];
  const requested = new Map();
  const coverage = new Map();
  for (const item of eligible) {
    const pk = "PHYSICAL_DEVICE#" + item.physicalDeviceId;
    requested.set(pk, { pk, sk: "#META" });
    const originals = new Map(
      (item.siteBindings ?? []).map((/** @type {any} */ b) => [
        b.siteId,
        b.bindingId,
      ]),
    );
    coverage.set(
      item,
      sites.map((site) => {
        const original = originals.get(site.siteId);
        const id =
          original ?? providerBindingId(item.enrollmentId, site.siteId);
        const key = { pk: site.pk, sk: "DEVICE_BINDING#" + id };
        const device = { pk: site.pk, sk: "DEVICE#" + id };
        const pointer = { pk, sk: "BINDING#" + id };
        for (const k of [key, device, pointer])
          requested.set(k.pk + "|" + k.sk, k);
        return { site, original, key, device, pointer };
      }),
    );
  }
  const records = new Map(
    (await batchGet([...requested.values()])).map((row) => [
      row.pk + "|" + row.sk,
      row,
    ]),
  );
  return enrollments.map((item) => {
    if (item.status === "revoked") return item;
    if (!eligible.has(item)) {
      const manager = byMembership.get(item.membershipId);
      return {
        ...item,
        status: "revoked",
        activeBindingCount: 0,
        cleanupPending:
          item.status === "active" &&
          manager != null &&
          (manager.status === "inactive" ||
            manager.generation > item.membershipGeneration),
      };
    }
    const physical = records.get(
      "PHYSICAL_DEVICE#" + item.physicalDeviceId + "|#META",
    );
    let live = 0,
      available = 0;
    if (physical?.status === "active") {
      for (const { site, original, key, device, pointer } of coverage.get(
        item,
      )) {
        const row = records.get(key.pk + "|" + key.sk);
        const session = records.get(device.pk + "|" + device.sk);
        const link = records.get(pointer.pk + "|" + pointer.sk);
        if (!original && !row && !session && !link) {
          if (canAddProviderSite(item, site)) available++;
        } else {
          const state = providerSiteState(item, site, row, session, link);
          if (state === "live") live++;
          if (state === "renewable") available++;
        }
      }
    }
    // A live session is required to select a previously unused site.
    const activeBindingCount = live ? live + available : 0;
    const status = !activeBindingCount
      ? "revoked"
      : activeBindingCount < sites.length
        ? "partially_revoked"
        : "active";
    return { ...item, status, siteCount: sites.length, activeBindingCount };
  });
}

/** @param {Record<string, any>} Item */
function put(Item) {
  return {
    Put: {
      TableName: getDynamoTableName(),
      Item,
      ConditionExpression:
        "attribute_not_exists(pk) AND attribute_not_exists(sk)",
    },
  };
}

/** @param {string} value */
function stableId(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

/** @param {unknown} value */
function clean(value) {
  return String(value ?? "").trim();
}

/** @param {import("aws-lambda").APIGatewayProxyEventV2} event */
function actorId(event) {
  return (
    provisioningOperation(event)?.actor ??
    String(
      /** @type {any} */ (event.requestContext)?.authorizer?.jwt?.claims?.sub ??
        /** @type {any} */ (event.requestContext)?.authorizer?.["claims.sub"] ??
        adminPrincipal(event).role,
    )
  );
}

/** @param {unknown} error */
function isConflict(error) {
  return (
    error instanceof Error && error.name === "TransactionCanceledException"
  );
}

/** Transfer authority, never the old device bindings. */
/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const transferProviderManager = (event) =>
  adminOnly(event, async (body) => {
    const providerId = event.pathParameters?.providerId || "";
    const manager = await findManager(
      providerId,
      event.pathParameters?.membershipId || "",
    );
    const targetId = clean(body.providerId);
    if (!manager || manager.status !== "active")
      return jsonResponse(404, { error: "provider_manager_not_found" });
    if (!targetId || targetId === providerId)
      return jsonResponse(400, { error: "different_provider_required" });
    const target = await get(providerKey(targetId, "#META"));
    if (!target.Item || target.Item.status !== "active")
      return jsonResponse(404, { error: "provider_not_found" });
    const person = await getPerson(manager.personId);
    if (!person)
      return jsonResponse(409, { error: "person_migration_required" });
    for (const source of person.sources.filter(
      (/** @type {{pk:string,sk:string}} */ source) =>
        source.pk === `PROVIDER#${targetId}` &&
        source.sk.startsWith("PROVIDER_MANAGER#"),
    )) {
      const existing = await get(source);
      if (existing.Item?.status === "active")
        return jsonResponse(409, {
          error: "provider_manager_already_assigned",
        });
    }
    const now = new Date().toISOString();
    const membershipId = randomUUID();
    const next = {
      ...manager,
      pk: `PROVIDER#${targetId}`,
      sk: `PROVIDER_MANAGER#${membershipId}`,
      providerId: targetId,
      membershipId,
      managerId: membershipId,
      generation: 1,
      createdAt: now,
      updatedAt: now,
      createdBy: actorId(event),
      updatedBy: actorId(event),
    };
    const old = {
      ...manager,
      status: "inactive",
      generation: Number(manager.generation || 1) + 1,
      deactivatedAt: now,
      updatedAt: now,
      transferredTo: { providerId: targetId, membershipId },
    };
    const changedPerson = {
      ...person,
      primaryProviderId: targetId,
      sources: [...person.sources, { pk: next.pk, sk: next.sk }],
      revision: randomUUID(),
    };
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: getDynamoTableName(),
                Key: providerKey(targetId, "#META"),
                ConditionExpression: "#status = :active",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: { ":active": "active" },
              },
            },
            personPut(changedPerson, person.revision),
            {
              Put: {
                TableName: getDynamoTableName(),
                Item: old,
                ConditionExpression:
                  manager.generation === undefined
                    ? "#status = :active AND attribute_not_exists(generation)"
                    : "#status = :active AND generation = :generation",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: {
                  ":active": "active",
                  ...(manager.generation === undefined
                    ? {}
                    : { ":generation": manager.generation }),
                },
              },
            },
            put(next),
            put(emailDirectory(next, now)),
            {
              Delete: {
                TableName: getDynamoTableName(),
                Key: providerManagerEmailKey(
                  manager.email,
                  providerId,
                  manager.membershipId,
                ),
              },
            },
            put(
              providerAudit(providerId, "provider_manager_transferred", now, {
                membershipId: manager.membershipId,
                targetProviderId: targetId,
                newMembershipId: membershipId,
                actor: actorId(event),
              }),
            ),
            put(
              providerAudit(targetId, "provider_manager_transferred_in", now, {
                membershipId,
                sourceProviderId: providerId,
                actor: actorId(event),
              }),
            ),
          ],
        }),
      );
    } catch (error) {
      if (isConflict(error))
        return jsonResponse(409, { error: "provider_manager_conflict" });
      throw error;
    }
    return jsonResponse(200, { manager: publicManager(next) });
  });
