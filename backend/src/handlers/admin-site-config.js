import { cancelChangeWrites } from "../domain/cancel-requirement-change.js";
import {
  planChange,
  resumedTerm,
  cancelFuture,
} from "../domain/requirement-schedule.js";
import {
  assignmentPointerDelete,
  assignmentPointerPut,
} from "../lib/assignment-pointers.js";
import { perimeterAttribution } from "../lib/perimeter-attribution.js";
import {
  readCompliancePeriods,
  activeCompliancePeriod,
} from "../lib/site-compliance.js";
import { getPerson } from "../lib/people.js";
import { closeComplianceTerms } from "../domain/end-compliance-terms.js";
import { sitePrimaryContactChange } from "../lib/site-primary-contact.js";
import { queryAllItems } from "../lib/query-all-items.js";
import { deactivateManagerMembershipRecord } from "./admin-manager-memberships.js";
import { complianceLetterEmail } from "../domain/compliance-letter-email.js";
import { ownProfile } from "./admin-users.js";
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";
import { getDynamoTableName } from "../config.js";
import { ddb } from "../db.js";
import { jsonResponse } from "../http.js";
import {
  ADMIN_GROUPS,
  adminOnly,
  adminPrincipal,
  siteAdminOnly,
  supervisorOnly,
} from "../lib/admin-auth.js";
import { addDays, pacificToday } from "../lib/pacific-dates.js";
import { complianceTermsExpiryGsi } from "./keys.js";

/** Replace the Compliance managers assigned to one Site. */
/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const replaceSiteComplianceManagers = (event) =>
  supervisorOnly(event, async (body) => {
    const siteId = event.pathParameters?.siteId ?? "";
    const managerIds = [
      ...new Set(
        (Array.isArray(body.managerIds) ? body.managerIds : [])
          .map((value) => String(value || "").trim())
          .filter(Boolean),
      ),
    ];
    if (managerIds.length > 2) {
      return jsonResponse(400, { error: "too_many_compliance_managers" });
    }
    const tableName = getDynamoTableName();
    const [siteResult, managersResult, siteItemsResult] = await Promise.all([
      ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: { pk: `SITE#${siteId}`, sk: "#META" },
        }),
      ),
      ddb.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: {
            ":pk": "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
          },
        }),
      ),
      ddb.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": `SITE#${siteId}`,
            ":prefix": "COMPLIANCE_MANAGER#",
          },
        }),
      ),
    ]);
    if (!siteResult.Item || siteResult.Item.status === "inactive") {
      return jsonResponse(404, { error: "site_not_found" });
    }
    const managers = (managersResult.Items ?? []).filter(
      (item) => item.status !== "inactive",
    );
    const managersById = new Map(
      managers.map((manager) => [String(manager.userId), manager]),
    );
    if (managerIds.some((managerId) => !managersById.has(managerId))) {
      return jsonResponse(400, { error: "invalid_compliance_manager" });
    }
    const current = siteItemsResult.Items ?? [];
    const currentById = new Map(
      current.map((assignment) => [String(assignment.managerId), assignment]),
    );
    const currentIds = new Set(
      current
        .filter((assignment) => assignment.status === "active")
        .map((assignment) => String(assignment.managerId)),
    );
    const nextIds = new Set(managerIds);
    const now = new Date().toISOString();
    const actor = adminPrincipal(event).subject || "central-admin";
    /** @type {import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]} */
    const items = [];
    for (const managerId of managerIds) {
      if (currentIds.has(managerId)) continue;
      const currentAssignment = currentById.get(managerId);
      if (currentAssignment) {
        items.push({
          Update: {
            TableName: tableName,
            Key: {
              pk: currentAssignment.pk,
              sk: currentAssignment.sk,
            },
            UpdateExpression:
              "SET #status = :active, updatedAt = :now, updatedBy = :actor",
            ConditionExpression: "attribute_exists(pk) AND #status = :inactive",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: {
              ":active": "active",
              ":inactive": "inactive",
              ":now": now,
              ":actor": actor,
            },
          },
        });
        continue;
      }
      const manager = managersById.get(managerId);
      items.push(
        put({
          pk: `SITE#${siteId}`,
          sk: `COMPLIANCE_MANAGER#${managerId}`,
          type: "siteComplianceManagerAssignment",
          entityType: "SITE_COMPLIANCE_MANAGER_ASSIGNMENT",
          siteId,
          managerId,
          email: String(manager?.email || ""),
          status: "active",
          createdAt: now,
          createdBy: actor,
          updatedAt: now,
          updatedBy: actor,
        }),
      );
    }
    for (const assignment of current) {
      if (nextIds.has(String(assignment.managerId))) continue;
      items.push({
        Delete: {
          TableName: tableName,
          Key: { pk: assignment.pk, sk: assignment.sk },
          ConditionExpression: "attribute_exists(pk)",
        },
      });
    }
    if (items.length) {
      items.push(
        put({
          pk: `SITE#${siteId}`,
          sk: `AUDIT#${now}#${randomUUID()}`,
          type: "siteAuditEvent",
          eventType: "site_compliance_managers_replaced",
          siteId,
          managerIds,
          actor,
          createdAt: now,
        }),
      );
      await ddb.send(new TransactWriteCommand({ TransactItems: items }));
    }
    return jsonResponse(200, {
      assignments: managerIds.map((managerId) => ({
        siteId,
        managerId,
        manager: managersById.get(managerId),
      })),
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const listSiteTerms = (event) =>
  adminOnly(event, async () => {
    const siteId = event.pathParameters?.siteId ?? "";
    const periods = await readCompliancePeriods(siteId);
    return jsonResponse(200, {
      terms: periods.sort((a, b) =>
        String(b.effectiveStart).localeCompare(String(a.effectiveStart)),
      ),
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const createSiteTerms = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async (body) => {
    const siteId = event.pathParameters?.siteId ?? "";
    const reasons = normalizeReasons(body.reasons);
    const underEnhancedMonitoring = reasons.includes("6");
    const requiredChecksPerDay = Number(body.requiredChecksPerDay);
    const siteManagerUserId = String(body.siteManagerUserId || "").trim();
    const today = pacificToday();
    const changing = body.replaceVersionId !== undefined;
    const effectiveStart = changing ? isoDate(body.effectiveStart) : today;
    if (!effectiveStart || (!changing && body.returnToPrevious))
      return jsonResponse(400, { error: "invalid_terms_range" });
    const periodEnd = body.periodEnd ? isoDate(body.periodEnd) : "";
    const expiresOnExclusive = periodEnd ? nextIsoDate(periodEnd) : "";
    if (!reasons.length)
      return jsonResponse(400, { error: "reasons_required" });
    if (!siteManagerUserId) {
      return jsonResponse(400, { error: "site_manager_required" });
    }

    if (
      !Number.isInteger(requiredChecksPerDay) ||
      requiredChecksPerDay < 1 ||
      requiredChecksPerDay > 8
    ) {
      return jsonResponse(400, { error: "invalid_check_cadence" });
    }
    if (body.periodEnd && !periodEnd) {
      return jsonResponse(400, { error: "invalid_expiry" });
    }
    if (reasons.some((reason) => ["1", "6"].includes(reason)) && !periodEnd) {
      return jsonResponse(400, { error: "expiry_required" });
    }
    if (expiresOnExclusive && expiresOnExclusive <= effectiveStart) {
      return jsonResponse(400, { error: "invalid_terms_range" });
    }
    const tableName = getDynamoTableName();
    const [siteResult, termsResult] = await Promise.all([
      ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: { pk: `SITE#${siteId}`, sk: "#META" },
          ConsistentRead: true,
        }),
      ),
      readCompliancePeriods(siteId, tableName).then((Items) => ({ Items })),
    ]);
    if (!siteResult.Item || siteResult.Item.status === "inactive") {
      return jsonResponse(404, { error: "site_not_found" });
    }
    const site = siteResult.Item;
    const oversight = site.oversight;
    if (!site.name || !site.address || !oversight?.managingCityDepartment) {
      return jsonResponse(409, { error: "letter_details_required" });
    }
    const [siteManagerAssignment, siteManagerResult, generatorResult] =
      await Promise.all([
        ddb.send(
          new GetCommand({
            TableName: tableName,
            Key: {
              pk: `SITE#${siteId}`,
              sk: `ASSIGNED_USER#${siteManagerUserId}`,
            },
          }),
        ),
        ddb.send(
          new GetCommand({
            TableName: tableName,
            Key: {
              pk: `PROGRAM#${site.leadProgramId}`,
              sk: `USER#${siteManagerUserId}`,
            },
          }),
        ),
        resolveLetterGenerator(event, siteId, tableName),
      ]);
    // The assignment, not the site's current lead program, identifies the contact.
    const assignedProgramId = siteManagerAssignment.Item?.programId;
    if (assignedProgramId && assignedProgramId !== site.leadProgramId) {
      const originalStaff = await ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: {
            pk: `PROGRAM#${assignedProgramId}`,
            sk: `USER#${siteManagerUserId}`,
          },
          ConsistentRead: true,
        }),
      );
      siteManagerResult.Item = originalStaff.Item;
    }
    let siteManager = siteManagerResult.Item;
    const person = await getPerson(
      siteManagerAssignment.Item?.personId ||
        siteManager?.personId ||
        (!siteManager ? siteManagerUserId : undefined),
    );
    if (person) siteManager = person;
    let assignedManager =
      siteManagerAssignment.Item?.status !== "inactive" &&
      Boolean(siteManagerAssignment.Item);
    if (!assignedManager && siteManager?.status === "active") {
      const memberships = await ddb.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": `SITE#${siteId}`,
            ":prefix": "MANAGER_MEMBERSHIP#",
          },
        }),
      );
      assignedManager = (memberships.Items || []).some(
        (member) =>
          member.status === "active" &&
          (member.personId === siteManagerUserId ||
            member.userId === siteManagerUserId ||
            (!member.userId &&
              String(member.email || "").toLowerCase() ===
                String(siteManager.email || "").toLowerCase())),
      );
    }
    if (
      !assignedManager ||
      !siteManager ||
      siteManager.status === "inactive" ||
      !siteManager.firstName ||
      !siteManager.lastName ||
      !siteManager.email
    ) {
      return jsonResponse(409, { error: "site_manager_required" });
    }
    if (generatorResult.error) {
      return jsonResponse(generatorResult.status, {
        error: generatorResult.error,
      });
    }
    const generator = generatorResult.manager;
    if (
      !generator?.firstName ||
      !generator?.lastName ||
      !generator?.email ||
      !generator?.phone
    ) {
      return jsonResponse(409, { error: "generator_contact_required" });
    }
    const programManager = generator;
    /* The authenticated generator is snapshotted onto the immutable terms.
     * The client cannot nominate another sender. */
    const generatorDepartment =
      generator.departmentName || oversight.managingCityDepartment;
    if (!generatorDepartment) {
      return jsonResponse(409, { error: "generator_department_required" });
    }
    if (!changing && activeCompliancePeriod(termsResult.Items, today))
      return jsonResponse(409, { error: "terms_write_conflict" });
    const plan = changing
      ? planChange(
          termsResult.Items,
          body,
          today,
          effectiveStart,
          expiresOnExclusive,
          site.latestComplianceTermsVersionId,
        )
      : null;
    if (plan?.error)
      return jsonResponse(plan.error === "terms_write_conflict" ? 409 : 400, {
        error: plan.error,
      });
    const existing = (termsResult.Items ?? [])
      .filter((item) => !plan?.future?.includes(item))
      .filter((item) => item.status !== "cancelled");
    if (
      existing.some(
        (item) =>
          item.effectiveStart === effectiveStart &&
          (!item.expiresOnExclusive ||
            String(item.expiresOnExclusive) > effectiveStart),
      )
    ) {
      return jsonResponse(409, { error: "terms_start_conflict" });
    }
    const futureCollision = existing.some(
      (item) =>
        String(item.effectiveStart) > effectiveStart &&
        (!expiresOnExclusive ||
          String(item.effectiveStart) < expiresOnExclusive),
    );
    if (futureCollision) {
      return jsonResponse(409, { error: "terms_overlap" });
    }
    const prior =
      plan?.active ??
      existing
        .filter(
          (item) =>
            String(item.effectiveStart) < effectiveStart &&
            (!item.expiresOnExclusive ||
              String(item.expiresOnExclusive) > effectiveStart),
        )
        .sort((a, b) =>
          String(b.effectiveStart).localeCompare(String(a.effectiveStart)),
        )[0];
    const now = new Date().toISOString();
    const termsVersionId = randomUUID();
    const observedLatestVersion =
      siteResult.Item.latestComplianceTermsVersionId;
    // The Site record and the terms list are two reads, not one snapshot. If
    // the record names a latest version the list does not contain, a creation
    // landed between them: stop rather than build on a partial view, which
    // would leave that version unshortened and still in the GSI3 expiry index.
    if (
      observedLatestVersion !== undefined &&
      !(termsResult.Items ?? []).some(
        (item) => item.termsVersionId === observedLatestVersion,
      )
    ) {
      return jsonResponse(409, { error: "terms_write_conflict" });
    }
    const actor = adminPrincipal(event).subject || "central-admin";
    const [email, leadProgramResult] = await Promise.all([
      complianceLetterEmail(
        site,
        siteManager,
        generator,
        String(generatorDepartment),
      ),
      site.leadProgramId
        ? ddb.send(
            new GetCommand({
              TableName: tableName,
              Key: { pk: `PROGRAM#${site.leadProgramId}`, sk: "#META" },
            }),
          )
        : Promise.resolve({ Item: undefined }),
    ]);
    const terms = {
      pk: `SITE#${siteId}`,
      sk: `COMPLIANCE_TERMS#${effectiveStart}#${termsVersionId}`,
      type: "complianceTerms",
      entityType: "COMPLIANCE_TERMS",
      siteId,
      termsVersionId,
      reasons,
      underEnhancedMonitoring,
      requiredChecksPerDay,
      effectiveStart,
      ...(periodEnd ? { periodEnd } : {}),
      ...(expiresOnExclusive ? { expiresOnExclusive } : {}),
      // Sparse GSI3 entry for the scheduled expiry sweep. Open-ended terms
      // never expire on their own, so they stay out of the index.
      ...(expiresOnExclusive
        ? complianceTermsExpiryGsi(siteId, expiresOnExclusive, termsVersionId)
        : {}),
      status: termsStatus(effectiveStart, expiresOnExclusive),
      createdAt: now,
      createdBy: actor,
      email,
      ...(plan?.active
        ? {
            reviewRequired: true,
            replaces: plan.active.termsVersionId,
            ...(plan.resume
              ? {
                  resume: {
                    effectiveStart: plan.resume,
                    requiredChecksPerDay: plan.active.requiredChecksPerDay,
                    periodEnd: plan.limit ? addDays(plan.limit, -1) : "",
                  },
                }
              : {}),
          }
        : {}),
      letterInputs: {
        confirmedOn: today,
        siteName: String(site.name),
        leadProgramName: String(
          leadProgramResult.Item?.name || site.leadProgramName || "",
        ),
        providerManagerNames: email.providerManagerNames,
        siteManagerId: siteManagerUserId,
        siteManagerFirstName: String(siteManager.firstName),
        siteManagerName:
          `${siteManager.firstName} ${siteManager.lastName}`.trim(),
        siteAddress: String(site.address),
        departmentName: String(generatorDepartment),
        generatedByRole: adminPrincipal(event).role,
        programManagerName:
          `${programManager.firstName} ${programManager.lastName}`.trim(),
        programManagerPhone: String(programManager.phone),
        programManagerExtension: String(programManager.phoneExtension || ""),
        programManagerEmail: String(programManager.email),
      },
    };
    const letterJobId = randomUUID();
    /** @type {import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]} */
    const transaction = [
      put(terms),
      {
        Update: {
          TableName: tableName,
          Key: { pk: `SITE#${siteId}`, sk: "#META" },
          UpdateExpression:
            "SET latestComplianceTermsVersionId = :version, complianceTermsUpdatedAt = :now, letterState = :dirty, letterJobId = :job, compliance = :compliance, updatedAt = :now",
          ConditionExpression:
            "attribute_exists(pk) AND (attribute_not_exists(#status) OR #status <> :inactive) AND " +
            (observedLatestVersion === undefined
              ? "attribute_not_exists(latestComplianceTermsVersionId)"
              : "latestComplianceTermsVersionId = :observedLatest"),
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":version": termsVersionId,
            ":inactive": "inactive",
            ":now": now,
            ":dirty": "draft_pending",
            ":job": letterJobId,
            ":compliance": {
              perimeterChecksRequired: true,
              periodStart: effectiveStart,
              ...(periodEnd ? { periodEnd } : {}),
              requiredChecksPerDay,
              underEnhancedMonitoring,
            },
            ...(observedLatestVersion === undefined
              ? {}
              : { ":observedLatest": observedLatestVersion }),
          },
        },
      },
      put({
        pk: `SITE#${siteId}`,
        sk: `LETTER_JOB#${now}#${letterJobId}`,
        type: "complianceLetterGenerationJob",
        entityType: "COMPLIANCE_LETTER_OUTBOX",
        siteId,
        letterJobId,
        termsVersionId,
        termsSk: terms.sk,
        status: "pending",
        createdAt: now,
        createdBy: actor,
      }),
      put({
        pk: `SITE#${siteId}`,
        sk: `AUDIT#${now}#${termsVersionId}`,
        type: "siteAuditEvent",
        eventType: changing
          ? "compliance_terms_changed"
          : "compliance_terms_created",
        siteId,
        termsVersionId,
        actor,
        createdAt: now,
      }),
    ];
    if (plan?.active) {
      transaction.push(...cancelFuture(tableName, plan.future, now));
      if (plan.resume)
        transaction.push(
          put(
            resumedTerm(
              plan.active,
              terms,
              randomUUID(),
              plan.resume,
              plan.limit,
            ),
          ),
        );
    }
    if (prior) {
      transaction.push({
        Update: {
          TableName: tableName,
          Key: { pk: String(prior.pk), sk: String(prior.sk) },
          UpdateExpression:
            "SET expiresOnExclusive = :expiry, periodEnd = :end, originalExpiryExclusive = :original, updatedAt = :now REMOVE gsi3pk, gsi3sk",
          ConditionExpression:
            "attribute_exists(pk) AND attribute_not_exists(endedAt) AND (attribute_not_exists(#status) OR #status <> :cancelled)",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":expiry": effectiveStart,
            ":end": addDays(effectiveStart, -1),
            ":now": now,
            ":original": plan?.limit ?? prior.expiresOnExclusive ?? "",
            ":cancelled": "cancelled",
          },
        },
      });
    }
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: transaction }));
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      ) {
        return jsonResponse(409, { error: "terms_write_conflict" });
      }
      throw error;
    }
    return jsonResponse(201, {
      terms,
      letterState: "draft_pending",
      jobId: letterJobId,
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const cancelPendingSiteChange = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async (body) => {
    const siteId = event.pathParameters?.siteId ?? "";
    const TableName = getDynamoTableName();
    const [{ Item: site }, periods] = await Promise.all([
      ddb.send(
        new GetCommand({
          TableName,
          Key: { pk: `SITE#${siteId}`, sk: "#META" },
          ConsistentRead: true,
        }),
      ),
      readCompliancePeriods(siteId, TableName),
    ]);
    if (!site || site.status === "inactive")
      return jsonResponse(404, { error: "site_not_found" });
    const now = new Date();
    const writes = cancelChangeWrites(
      TableName,
      site,
      periods,
      String(body.expectedLatestVersionId || ""),
      pacificToday(now),
      now.toISOString(),
      adminPrincipal(event).subject,
    );
    if (writes) {
      try {
        await ddb.send(new TransactWriteCommand({ TransactItems: writes }));
        const recovery = writes.find(
          (w) => w.Put?.Item?.type === "complianceLetterGenerationJob",
        )?.Put?.Item;
        return jsonResponse(200, {
          cancelled: true,
          ...(recovery
            ? {
                jobId: recovery.letterJobId,
                termsVersionId: recovery.termsVersionId,
              }
            : {}),
        });
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.name !== "TransactionCanceledException"
        )
          throw error;
      }
    }
    return jsonResponse(409, { error: "terms_write_conflict" });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const endSiteTerms = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async (body) => {
    const siteId = event.pathParameters?.siteId ?? "";
    const tableName = getDynamoTableName();
    const [siteResult, termsResult] = await Promise.all([
      ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: { pk: `SITE#${siteId}`, sk: "#META" },
        }),
      ),
      readCompliancePeriods(siteId, tableName).then((Items) => ({ Items })),
    ]);
    if (!siteResult.Item || siteResult.Item.status === "inactive") {
      return jsonResponse(404, { error: "site_not_found" });
    }
    const today = pacificToday();
    const active = activeCompliancePeriod(termsResult.Items ?? [], today);
    if (!active) return jsonResponse(409, { error: "no_active_checks_period" });
    if (
      (body.activeVersionId &&
        body.activeVersionId !== active.termsVersionId) ||
      ((body.expectedLatestVersionId ||
        termsResult.Items.some(
          (p) => p.status !== "cancelled" && p.effectiveStart > today,
        )) &&
        body.expectedLatestVersionId !==
          siteResult.Item.latestComplianceTermsVersionId)
    )
      return jsonResponse(409, { error: "terms_close_conflict" });
    const now = new Date().toISOString();
    const actor = String(
      /** @type {any} */ (event.requestContext)?.authorizer?.jwt?.claims?.sub ??
        "central-admin",
    );
    try {
      await closeComplianceTerms(
        siteResult.Item,
        active,
        today,
        now,
        actor,
        termsResult.Items.filter(
          (p) =>
            p.effectiveStart > today && p.status !== "cancelled" && !p.endedAt,
        ),
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      ) {
        return jsonResponse(409, { error: "terms_close_conflict" });
      }
      throw error;
    }
    return jsonResponse(200, {
      termsVersionId: active.termsVersionId,
      endedAt: now,
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const assignSiteUser = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async (body) => {
    const siteId = event.pathParameters?.siteId ?? "";
    const userId = clean(body.userId);
    if (!userId) return jsonResponse(400, { error: "user_required" });
    const tableName = getDynamoTableName();
    const siteResult = await ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: `SITE#${siteId}`, sk: "#META" },
      }),
    );
    const site = siteResult.Item;
    if (!site || site.status === "inactive") {
      return jsonResponse(404, { error: "site_not_found" });
    }
    if (!site.leadProgramId) {
      return jsonResponse(409, { error: "site_program_required" });
    }
    const [userResult, assignmentResult] = await Promise.all([
      ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: {
            pk: `PROGRAM#${site.leadProgramId}`,
            sk: `USER#${userId}`,
          },
        }),
      ),
      ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: { pk: `SITE#${siteId}`, sk: `ASSIGNED_USER#${userId}` },
        }),
      ),
    ]);
    const user = userResult.Item;
    if (!user || user.status !== "active") {
      return jsonResponse(404, { error: "program_user_not_found" });
    }
    const now = new Date().toISOString();
    if (assignmentResult.Item)
      return jsonResponse(200, { assignment: assignmentResult.Item });
    const assignment = {
      pk: `SITE#${siteId}`,
      sk: `ASSIGNED_USER#${userId}`,
      type: "siteUserAssignment",
      siteId,
      programId: site.leadProgramId,
      userId,
      firstName: user.firstName,
      lastName: user.lastName,
      phone: user.phone,
      email: user.email,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    /** @type {import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]} */
    const items = [
      put(assignment),
      assignmentPointerPut(tableName, {
        programId: site.leadProgramId,
        userId,
        siteId,
        now,
      }),
      {
        Update: {
          TableName: tableName,
          Key: {
            pk: `PROGRAM#${site.leadProgramId}`,
            sk: `USER#${userId}`,
          },
          UpdateExpression: "ADD siteAssignmentCount :one SET updatedAt = :now",
          ConditionExpression: "attribute_exists(pk) AND #status = :active",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":one": 1,
            ":now": now,
            ":active": "active",
          },
        },
      },
    ];
    items.push(
      await sitePrimaryContactChange(tableName, siteId, now, {
        add: assignment,
      }),
    );
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      ) {
        return jsonResponse(409, { error: "site_user_assignment_conflict" });
      }
      throw error;
    }
    return jsonResponse(201, {
      assignment,
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const unassignSiteUser = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async () => {
    const siteId = event.pathParameters?.siteId ?? "";
    const userId = event.pathParameters?.userId ?? "";
    const tableName = getDynamoTableName();
    const [siteResult, assignmentResult] = await Promise.all([
      ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: { pk: `SITE#${siteId}`, sk: "#META" },
        }),
      ),
      ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: { pk: `SITE#${siteId}`, sk: `ASSIGNED_USER#${userId}` },
        }),
      ),
    ]);
    const site = siteResult.Item;
    const assignment = assignmentResult.Item;
    if (!site) return jsonResponse(404, { error: "not_found" });
    const memberships = await queryAllItems({
      TableName: tableName,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: {
        ":pk": `SITE#${siteId}`,
        ":prefix": "MANAGER_MEMBERSHIP#",
      },
    });
    const linked = (memberships.Items || []).filter(
      (member) =>
        member.status === "active" &&
        (member.userId === userId ||
          (!member.userId &&
            assignment?.email &&
            String(member.email || "").toLowerCase() ===
              String(assignment.email).toLowerCase())),
    );
    if (linked.length) {
      if (linked.some((member) => !member.userId)) {
        const { Items: assignments } = await queryAllItems({
          TableName: tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": `SITE#${siteId}`,
            ":prefix": "ASSIGNED_USER#",
          },
          ConsistentRead: true,
        });
        for (const member of linked.filter((member) => !member.userId)) {
          const matches = assignments.filter(
            (row) =>
              row.email &&
              String(row.email).trim().toLowerCase() ===
                String(member.email || "")
                  .trim()
                  .toLowerCase(),
          );
          if (matches.length !== 1 || matches[0].userId !== userId)
            return jsonResponse(409, { error: "ambiguous_manager_identity" });
        }
      }
      let revokedBindingCount = 0;
      for (const member of linked) {
        const removed = await deactivateManagerMembershipRecord({
          siteId,
          membershipId: member.membershipId,
          expectedUserId: userId,
          actor: adminPrincipal(event).subject,
        });
        if (removed?.error) return jsonResponse(409, { error: removed.error });
        revokedBindingCount += Number(removed?.revokedBindingCount || 0);
      }
      return jsonResponse(200, {
        unassigned: true,
        userId,
        revokedBindingCount,
      });
    }
    if (!assignment) return jsonResponse(404, { error: "not_found" });
    const now = new Date().toISOString();
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            await sitePrimaryContactChange(tableName, siteId, now, {
              removeUserId: userId,
            }),
            {
              Delete: {
                TableName: tableName,
                Key: {
                  pk: `SITE#${siteId}`,
                  sk: `ASSIGNED_USER#${userId}`,
                },
                ConditionExpression: "attribute_exists(pk)",
              },
            },
            assignmentPointerDelete(tableName, {
              programId: assignment.programId,
              userId,
              siteId,
            }),
            {
              Update: {
                TableName: tableName,
                Key: {
                  pk: `PROGRAM#${assignment.programId}`,
                  sk: `USER#${userId}`,
                },
                UpdateExpression:
                  "ADD siteAssignmentCount :minusOne SET updatedAt = :now",
                ConditionExpression: "siteAssignmentCount > :zero",
                ExpressionAttributeValues: {
                  ":minusOne": -1,
                  ":zero": 0,
                  ":now": now,
                },
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      ) {
        return jsonResponse(409, { error: "site_user_assignment_conflict" });
      }
      throw error;
    }
    return jsonResponse(200, { unassigned: true });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const getSitePerimeter = (event) =>
  adminOnly(event, async () => {
    const siteId = event.pathParameters?.siteId ?? "";
    const result = await ddb.send(
      new GetCommand({
        TableName: getDynamoTableName(),
        Key: { pk: `SITE#${siteId}`, sk: "#META" },
      }),
    );
    if (!result.Item) return jsonResponse(404, { error: "site_not_found" });
    return jsonResponse(200, {
      perimeter: String(result.Item.perimeter ?? ""),
      updatedAt: result.Item.updatedAt,
      perimeterUpdatedAt: result.Item.perimeterUpdatedAt,
      perimeterUpdatedBy: result.Item.perimeterUpdatedBy,
      ...(await perimeterAttribution(result.Item, siteId)),
    });
  });

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const putSitePerimeter = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async (body) => {
    const siteId = event.pathParameters?.siteId ?? "";
    if (typeof body.perimeter !== "string") {
      return jsonResponse(400, { error: "perimeter_required" });
    }
    const perimeter = body.perimeter.trim();
    if (!perimeter) {
      return jsonResponse(400, { error: "perimeter_required" });
    }
    if (perimeter.length > 4000) {
      return jsonResponse(400, { error: "invalid_perimeter" });
    }
    const expectedUpdatedAt = String(body.expectedUpdatedAt ?? "");
    if (!expectedUpdatedAt) {
      return jsonResponse(400, { error: "expected_version_required" });
    }
    const tableName = getDynamoTableName();
    const now = new Date().toISOString();
    const actor = String(
      /** @type {any} */ (event.requestContext)?.authorizer?.jwt?.claims?.sub ??
        "central-admin",
    );
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: tableName,
                Key: { pk: `SITE#${siteId}`, sk: "#META" },
                UpdateExpression:
                  "SET perimeter = :perimeter, perimeterUpdatedAt = :now, perimeterUpdatedBy = :actor, perimeterUpdatedSource = :source, updatedAt = :now",
                ConditionExpression:
                  "attribute_exists(pk) AND updatedAt = :expectedUpdatedAt",
                ExpressionAttributeValues: {
                  ":perimeter": perimeter,
                  ":now": now,
                  ":actor": actor,
                  ":source": "dashboard",
                  ":expectedUpdatedAt": expectedUpdatedAt,
                },
              },
            },
            put({
              pk: `SITE#${siteId}`,
              sk: `AUDIT#${now}#${randomUUID()}`,
              type: "siteAuditEvent",
              eventType: "perimeter_text_updated",
              siteId,
              actor,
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
        return jsonResponse(409, { error: "perimeter_update_conflict" });
      }
      throw error;
    }
    return jsonResponse(200, {
      perimeter,
      updatedAt: now,
      perimeterUpdatedAt: now,
      perimeterUpdatedBy: actor,
      perimeterUpdatedSource: "dashboard",
      perimeterUpdatedDeviceLabel: "",
    });
  });

/**
 * Resolve the authenticated letter sender and enforce Site assignment for
 * Compliance managers. Supervisors intentionally bypass Site assignment.
 * @param {import("aws-lambda").APIGatewayProxyEventV2} event
 * @param {string} siteId
 * @param {string} tableName
 */
async function resolveLetterGenerator(event, siteId, tableName) {
  const principal = adminPrincipal(event);
  const current = await ownProfile(event);
  if (current.error) {
    return {
      status: current.error.statusCode,
      error: "compliance_manager_profile_required",
    };
  }
  principal.firstName = current.profile.firstName;
  principal.lastName = current.profile.lastName;
  principal.phone = current.profile.phone;
  const email = (current.profile.email || principal.username)
    .trim()
    .toLocaleLowerCase("en-US");
  if (
    principal.role === ADMIN_GROUPS.supervisor &&
    principal.firstName &&
    principal.lastName &&
    email &&
    principal.phone
  ) {
    return {
      status: 200,
      manager: {
        firstName: principal.firstName,
        lastName: principal.lastName,
        email,
        phone: principal.phone,
        phoneExtension: current.profile.phoneExtension || "",
        departmentName: principal.department,
        userId: principal.subject,
      },
    };
  }
  const directoryResult = email
    ? await ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: {
            pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
            sk: `MANAGER#${email}`,
          },
        }),
      )
    : { Item: undefined };
  const directory = directoryResult.Item;
  const manager = {
    firstName: directory?.firstName || principal.firstName,
    lastName: directory?.lastName || principal.lastName,
    email: directory?.email || email,
    phone: directory?.phone || principal.phone,
    phoneExtension:
      directory?.phoneExtension || current.profile.phoneExtension || "",
    departmentName: directory?.departmentName || principal.department,
    userId: directory?.userId || "",
  };
  if (principal.role === ADMIN_GROUPS.supervisor) {
    return { status: 200, manager };
  }
  if (!directory?.userId || directory.status !== "active") {
    return { status: 403, error: "compliance_manager_profile_required" };
  }
  const assignment = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: {
        pk: `SITE#${siteId}`,
        sk: `COMPLIANCE_MANAGER#${directory.userId}`,
      },
      ConsistentRead: true,
    }),
  );
  if (!assignment.Item || assignment.Item.status !== "active") {
    return { status: 403, error: "site_assignment_required" };
  }
  return { status: 200, manager };
}

/**
 * @param {Record<string, unknown>} Item
 * @returns {Record<string, unknown>}
 */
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

/**
 * @param {unknown} value
 * @returns {string}
 */
function isoDate(value) {
  const text = String(value ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return "";
  const date = new Date(`${text}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== text
    ? ""
    : text;
}

/** @param {unknown} value */
function normalizeReasons(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(String))]
    .filter((reason) => ["1", "2", "3", "4", "6"].includes(reason))
    .sort();
}

/** @param {string} value */
function nextIsoDate(value) {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function clean(value) {
  return String(value ?? "").trim();
}

/**
 * @param {string} start
 * @param {string} expiry
 * @returns {"scheduled" | "expired" | "active"}
 */
function termsStatus(start, expiry) {
  const today = pacificToday();
  if (start > today) return "scheduled";
  if (expiry && expiry <= today) return "expired";
  return "active";
}

/** Queue an explicit resend of the saved message and PDF; request IDs make retries safe.
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const resendSiteLetter = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async (body) => {
    const siteId = event.pathParameters?.siteId ?? "";
    const requestId = String(body.requestId || "");
    if (!/^[a-f0-9-]{36}$/.test(requestId))
      return jsonResponse(400, { error: "invalid_request_id" });
    const TableName = getDynamoTableName();
    const site = (
      await ddb.send(
        new GetCommand({
          TableName,
          Key: { pk: `SITE#${siteId}`, sk: "#META" },
          ConsistentRead: true,
        }),
      )
    ).Item;
    const letter = site?.complianceLetters?.current;
    if (!letter?.termsVersionId || site?.status === "inactive")
      return jsonResponse(409, { error: "current_letter_required" });
    const term = (
      await ddb.send(
        new GetCommand({
          TableName,
          Key: {
            pk: `SITE#${siteId}`,
            sk: `COMPLIANCE_TERMS#${letter.effectiveStart}#${letter.termsVersionId}`,
          },
          ConsistentRead: true,
        }),
      )
    ).Item;
    const today = pacificToday();
    const scheduled =
      term?.reviewRequired &&
      !term.endedAt &&
      term.status !== "cancelled" &&
      (term.effectiveStart > today ||
        (term.resume &&
          (!term.resume.periodEnd || term.resume.periodEnd >= today)));
    if (
      !term ||
      (body.termsVersionId && body.termsVersionId !== letter.termsVersionId) ||
      (term.reviewRequired && body.termsVersionId !== term.termsVersionId) ||
      (site?.latestComplianceTermsVersionId &&
        site.latestComplianceTermsVersionId !== term.termsVersionId) ||
      (!activeCompliancePeriod([term], today) && !scheduled)
    )
      return jsonResponse(409, { error: "current_letter_required" });
    if (!term?.email)
      return jsonResponse(409, { error: "letter_email_unavailable" });
    const job = {
      pk: `SITE#${siteId}`,
      sk: `LETTER_JOB#RESEND#${requestId}`,
      type: "complianceLetterGenerationJob",
      entityType: "COMPLIANCE_LETTER_OUTBOX",
      siteId,
      letterJobId: requestId,
      status: "pending",
      createdAt: new Date().toISOString(),
      createdBy: adminPrincipal(event).subject,
      resend: true,
      email: term.email,
      letter,
    };
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName,
                Key: { pk: job.pk, sk: "#META" },
                ConditionExpression:
                  "complianceLetters.#current.s3Key = :key AND (attribute_not_exists(latestComplianceTermsVersionId) OR latestComplianceTermsVersionId = :version)",
                ExpressionAttributeNames: { "#current": "current" },
                ExpressionAttributeValues: {
                  ":key": letter.s3Key,
                  ":version": letter.termsVersionId,
                },
              },
            },
            {
              Put: {
                TableName,
                Item: job,
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "TransactionCanceledException"
      )
        throw error;
      const existing = await ddb.send(
        new GetCommand({
          TableName,
          Key: { pk: job.pk, sk: job.sk },
          ConsistentRead: true,
        }),
      );
      if (!existing.Item)
        return jsonResponse(409, { error: "current_letter_changed" });
    }
    return jsonResponse(202, { queued: true, jobId: requestId });
  });

/** Supervisor-owned delivery setting, atomically audited and version checked.
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const putSiteDeliberate311 = (event) =>
  supervisorOnly(event, async (body) => {
    const enabled = body.deliberate311ProductionEnabled;
    if (typeof enabled !== "boolean")
      return jsonResponse(400, { error: "boolean_required" });
    const siteId = event.pathParameters?.siteId ?? "";
    const tableName = getDynamoTableName();
    const Key = { pk: `SITE#${siteId}`, sk: "#META" };
    const { Item: site } = await ddb.send(
      new GetCommand({ TableName: tableName, Key, ConsistentRead: true }),
    );
    if (!site || site.status === "inactive")
      return jsonResponse(404, { error: "site_not_found" });
    if (body.expectedUpdatedAt !== (site.updatedAt || ""))
      return jsonResponse(409, { error: "site_changed" });
    const now = new Date().toISOString();
    const actor = adminPrincipal(event).subject;
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: tableName,
                Key,
                UpdateExpression:
                  "SET deliberate311ProductionEnabled = :enabled, updatedAt = :now",
                ConditionExpression: site.updatedAt
                  ? "attribute_exists(pk) AND updatedAt = :expected"
                  : "attribute_exists(pk) AND attribute_not_exists(updatedAt)",
                ExpressionAttributeValues: {
                  ":enabled": enabled,
                  ":now": now,
                  ...(site.updatedAt ? { ":expected": site.updatedAt } : {}),
                },
              },
            },
            {
              Put: {
                TableName: tableName,
                Item: {
                  pk: Key.pk,
                  sk: `AUDIT#${now}#${randomUUID()}`,
                  type: "siteAuditEvent",
                  eventType: "site_deliberate_311_delivery_changed",
                  siteId,
                  actor,
                  createdAt: now,
                  previousEnabled:
                    site.deliberate311ProductionEnabled !== false,
                  enabled,
                },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      )
        return jsonResponse(409, { error: "site_changed" });
      throw error;
    }
    return jsonResponse(200, {
      site: {
        ...site,
        deliberate311ProductionEnabled: enabled,
        updatedAt: now,
      },
    });
  });
