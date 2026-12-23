import { reflectEnrollmentRevocations } from "../lib/provider-enrollment.js";
import { isUsPhoneValid } from "../lib/us-phone.js";
import { provisioningOrSupervisor } from "../lib/admin-auth.js";
import {
  provisioningActiveParent,
  provisioningCheckpoint,
} from "../lib/provisioning-operation.js";
import { assignmentPointerPut } from "../lib/assignment-pointers.js";
import { perimeterAttribution } from "../lib/perimeter-attribution.js";
import { readSiteParts, boundedReads } from "../lib/admin-site-reads.js";
import { loadAdminDirectory } from "./admin-users.js";
import { registerPeopleChanges } from "../lib/people.js";
import { queryAllItems } from "../lib/query-all-items.js";
import { contactRevisionChange } from "../lib/staff-contact-guard.js";
import { currentManagerOversight } from "../lib/site-manager-name.js";
import { projectSiteCompliance } from "../lib/site-compliance.js";
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";
import { getComplianceLetterBucket, getDynamoTableName } from "../config.js";
import { ddb } from "../db.js";
import { jsonResponse } from "../http.js";
import {
  deleteObject,
  headObject,
  presignGet,
  presignPut,
  setObjectTags,
} from "../s3.js";
import { GeocodingError } from "../integrations/census-geocoder.js";
import {
  geocodeSiteAddress,
  locationFromSite,
  siteSearchItem,
  siteSearchSk,
} from "../domain/site-metadata.js";
import {
  issueSetupCode,
  normalizeEmail,
  revokePendingSetupCodesForSite,
} from "./setup-codes.js";
import {
  adminOnly,
  siteAdminOnly,
  supervisorOnly,
  authorizeSiteChanges,
  adminPrincipal,
  isComplianceSupervisor,
  ADMIN_GROUPS,
} from "../lib/admin-auth.js";

/** GET /admin/v1/program-managers — non-authenticating domain directory. */
/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const listCityProgramManagers = (event) =>
  adminOnly(event, async () => {
    const items = await queryAll({
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: {
        ":pk": "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
      },
    });
    const accounts = await loadAdminDirectory();
    const bySubject = new Map(
      accounts.map((account) => [account.subject, account]),
    );
    const byEmail = new Map(
      accounts.map((account) => [account.email.toLowerCase(), account]),
    );
    return jsonResponse(200, {
      programManagers: items
        .filter((item) => item.status !== "inactive")
        .map((item) => {
          const account = item.cognitoSubject
            ? bySubject.get(item.cognitoSubject)
            : byEmail.get(String(item.email || "").toLowerCase());
          return {
            ...publicProgramManager(item),
            accountStatus:
              account?.lifecycleStatus ||
              (item.cognitoSubject ? "" : "not-invited"),
          };
        }),
    });
  });

/** POST /admin/v1/program-managers — add a Compliance manager directory identity. */
/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const createCityProgramManager = (event) =>
  supervisorOnly(event, async (body) => {
    const firstName = cleanText(body.firstName);
    const lastName = cleanText(body.lastName);
    const email = cleanText(body.email).toLowerCase();
    const phone = normalizePhone(body.phone);
    if (!firstName || !lastName) {
      return jsonResponse(400, { error: "name_required" });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return jsonResponse(400, { error: "valid_email_required" });
    }
    if (!phone) return jsonResponse(400, { error: "valid_phone_required" });
    const now = new Date().toISOString();
    const item = {
      pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
      sk: `MANAGER#${email}`,
      type: "cityProgramManager",
      userId: randomUUID(),
      firstName,
      lastName,
      name: `${firstName} ${lastName}`,
      email,
      phone,
      phoneExtension: cleanText(body.phoneExtension),
      departmentId: cleanText(body.departmentId),
      departmentName: cleanText(body.departmentName),
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    await ddb.send(
      new PutCommand({
        TableName: getDynamoTableName(),
        Item: item,
        ConditionExpression: "attribute_not_exists(pk)",
      }),
    );
    return jsonResponse(201, {
      programManager: publicProgramManager(item),
    });
  });

/** PATCH /admin/v1/program-managers/{userId} — update shared contact details. */
/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const updateCityProgramManager = (event) =>
  supervisorOnly(event, async (body) => {
    const userId = event.pathParameters?.userId ?? "";
    const phone = normalizePhone(body.phone);
    if (!phone) return jsonResponse(400, { error: "valid_phone_required" });
    const items = await queryAll({
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": "ADMIN_DIRECTORY#PROGRAM_MANAGERS" },
    });
    const manager = items.find((item) => item.userId === userId);
    if (!manager)
      return jsonResponse(404, { error: "program_manager_not_found" });
    const result = await ddb.send(
      new UpdateCommand({
        TableName: getDynamoTableName(),
        Key: { pk: manager.pk, sk: manager.sk },
        UpdateExpression: "SET phone = :phone, updatedAt = :now",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: {
          ":phone": phone,
          ":now": new Date().toISOString(),
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    return jsonResponse(200, {
      programManager: publicProgramManager(
        result.Attributes || { ...manager, phone },
      ),
    });
  });

/**
 * GET /admin/v1/providers
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const listProviders = (event) =>
  adminOnly(event, async () => {
    const providers = await queryAll({
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": "PROVIDER_SEARCH#ACTIVE" },
      Limit: 100,
    });
    if (event.queryStringParameters?.directory === "1") {
      const memberships = await boundedReads(providers, (provider) =>
        queryAll({
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": `PROVIDER#${provider.providerId}`,
            ":prefix": "SITE#",
          },
        }),
      );
      const ids = [
        ...new Set(memberships.flat().map((site) => String(site.siteId))),
      ];
      const sites = await boundedReads(ids, async (id) => {
        const items = await readSiteParts(id, [
          "ASSIGNED_USER#",
          "MANAGER_MEMBERSHIP#",
          "COMPLIANCE_MANAGER#",
        ]);
        return {
          items: items.map((item) => {
            if (item.sk !== "#META") return item;
            const summary = { ...item };
            delete summary.complianceLetters;
            delete summary.compliance;
            return summary;
          }),
        };
      });
      return jsonResponse(200, { providers, sites });
    }
    return jsonResponse(200, { providers });
  });

/**
 * POST /admin/v1/providers
 * @param {import("aws-lambda").APIGatewayProxyEventV2} event
 */
export const createProvider = (event) =>
  provisioningOrSupervisor(event, async (body) => {
    const name = String(body.name ?? "").trim();
    if (!name) return jsonResponse(400, { error: "name_required" });
    const providerId = slug(body.providerId, name);
    const now = new Date().toISOString();
    const item = {
      pk: `PROVIDER#${providerId}`,
      sk: "#META",
      type: "provider",
      entityType: "PROVIDER",
      providerId,
      name,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: getDynamoTableName(),
                Item: item,
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Put: {
                TableName: getDynamoTableName(),
                Item: providerSearchItem(providerId, name, now),
              },
            },
            ...provisioningCheckpoint(event, "complete", { providerId }),
          ],
        }),
      );
    } catch (error) {
      if (creationConflict(error))
        return jsonResponse(409, { error: "provider_already_exists" });
      throw error;
    }
    return jsonResponse(201, { provider: item });
  });

/**
 * GET /admin/v1/providers/{providerId}
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const getProvider = (event) =>
  adminOnly(event, async () => {
    const providerId = event.pathParameters?.providerId ?? "";
    const [provider, sites] = await Promise.all([
      ddb.send(
        new GetCommand({
          TableName: getDynamoTableName(),
          Key: { pk: `PROVIDER#${providerId}`, sk: "#META" },
        }),
      ),
      ddb.send(
        new QueryCommand({
          TableName: getDynamoTableName(),
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :site)",
          ExpressionAttributeValues: {
            ":pk": `PROVIDER#${providerId}`,
            ":site": "SITE#",
          },
        }),
      ),
    ]);
    if (!provider.Item) return jsonResponse(404, { error: "not_found" });
    return jsonResponse(200, {
      provider: provider.Item,
      sites: sites.Items ?? [],
    });
  });

/**
 * PATCH /admin/v1/providers/{providerId}
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const updateProvider = (event) =>
  supervisorOnly(event, async (body) => {
    const providerId = event.pathParameters?.providerId ?? "";
    const name = String(body.name ?? "").trim();
    if (!name) return jsonResponse(400, { error: "name_required" });
    const now = new Date().toISOString();
    const res = await ddb.send(
      new UpdateCommand({
        TableName: getDynamoTableName(),
        Key: { pk: `PROVIDER#${providerId}`, sk: "#META" },
        UpdateExpression: "SET #name = :name, updatedAt = :now",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: { "#name": "name" },
        ExpressionAttributeValues: { ":name": name, ":now": now },
        ReturnValues: "ALL_NEW",
      }),
    );
    await putProviderSearch(providerId, name, now);
    return jsonResponse(200, { provider: res.Attributes });
  });

/**
 * DELETE /admin/v1/providers/{providerId}
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const deactivateProvider = (event) =>
  supervisorOnly(event, async () => {
    const providerId = event.pathParameters?.providerId ?? "";
    const now = new Date().toISOString();
    const res = await ddb.send(
      new UpdateCommand({
        TableName: getDynamoTableName(),
        Key: { pk: `PROVIDER#${providerId}`, sk: "#META" },
        UpdateExpression: "SET #status = :inactive, updatedAt = :now",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":inactive": "inactive",
          ":now": now,
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    await ddb.send(
      new DeleteCommand({
        TableName: getDynamoTableName(),
        Key: { pk: "PROVIDER_SEARCH#ACTIVE", sk: providerId },
      }),
    );
    return jsonResponse(200, { provider: res.Attributes });
  });

/**
 * POST /admin/v1/providers/{providerId}/sites
 * @param {import("aws-lambda").APIGatewayProxyEventV2} event
 */
export const createSite = (event) =>
  provisioningOrSupervisor(event, async (body) => {
    const providerId = event.pathParameters?.providerId ?? "";
    const name = String(body.name ?? "").trim();
    if (!name) return jsonResponse(400, { error: "name_required" });
    const address = normalizeAddress(body.address);
    if (!address) return jsonResponse(400, { error: "address_required" });
    const provider = await ddb.send(
      new GetCommand({
        TableName: getDynamoTableName(),
        Key: { pk: `PROVIDER#${providerId}`, sk: "#META" },
      }),
    );
    if (!provider.Item || provider.Item.status === "inactive") {
      return jsonResponse(404, { error: "provider_not_found" });
    }
    const leadProgramId = cleanText(body.leadProgramId);
    const primaryContactUserId = cleanText(body.primaryContactUserId);
    const addressParts =
      body.addressParts === undefined
        ? null
        : normalizeAddressParts(body.addressParts);
    if (body.addressParts !== undefined && !addressParts) {
      return jsonResponse(400, { error: "invalid_address" });
    }
    const publicContact =
      body.publicContact === undefined
        ? null
        : normalizePublicContact(body.publicContact, true);
    if (body.publicContact !== undefined && !publicContact) {
      return jsonResponse(400, { error: "invalid_public_contact" });
    }
    const siteType = normalizeSiteType(body.siteType);
    if (body.siteType !== undefined && body.siteType !== "" && !siteType) {
      return jsonResponse(400, { error: "invalid_site_type" });
    }
    let program = null;
    let primaryContact = null;
    if (leadProgramId) {
      const result = await ddb.send(
        new GetCommand({
          TableName: getDynamoTableName(),
          Key: { pk: `PROGRAM#${leadProgramId}`, sk: "#META" },
        }),
      );
      program = result.Item;
      if (!program || program.status === "inactive") {
        return jsonResponse(400, { error: "incompatible_program" });
      }
      if (primaryContactUserId) {
        const user = await ddb.send(
          new GetCommand({
            TableName: getDynamoTableName(),
            Key: {
              pk: `PROGRAM#${leadProgramId}`,
              sk: `USER#${primaryContactUserId}`,
            },
          }),
        );
        primaryContact = user.Item;
        if (!primaryContact || primaryContact.status !== "active") {
          return jsonResponse(400, { error: "invalid_internal_site_contact" });
        }
      }
    } else if (primaryContactUserId) {
      return jsonResponse(400, { error: "site_program_required" });
    }
    const geocoded = await geocodeSiteAddress(address);
    if (geocoded instanceof GeocodingError) {
      return jsonResponse(422, { error: geocoded.code });
    }
    const siteId = slug(body.siteId, `${providerId}-${name}`);
    const providerSiteId = String(
      body.providerSiteId ?? `provider-site-${siteId}`,
    );
    const now = new Date().toISOString();
    const site = {
      pk: `SITE#${siteId}`,
      sk: "#META",
      type: "site",
      entityType: "SITE",
      deliberate311ProductionEnabled: true,
      siteId,
      name,
      address,
      location: {
        latitude: geocoded.latitude,
        longitude: geocoded.longitude,
      },
      geocodedAddress: geocoded.matchedAddress,
      ...(addressParts ? { addressParts } : {}),
      ...(publicContact ? { publicContact } : {}),
      ...(siteType ? { siteType } : {}),
      providerId,
      providerName: provider.Item.name,
      ...(program ? { leadProgramId, programName: String(program.name) } : {}),
      ...(primaryContact
        ? {
            primaryContactUserId,
            primaryContact: {
              firstName: primaryContact.firstName,
              lastName: primaryContact.lastName,
              phone: primaryContact.phone,
              phoneExtension: primaryContact.phoneExtension || "",
              email: primaryContact.email,
            },
          }
        : {}),
      providerSiteId,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    const membership = {
      pk: `PROVIDER#${providerId}`,
      sk: `SITE#${siteId}`,
      type: "providerSiteMembership",
      providerId,
      providerName: provider.Item.name,
      siteId,
      siteName: name,
      providerSiteId,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    const tableName = getDynamoTableName();
    /** @type {import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]} */
    const transactItems = [
      {
        Put: {
          TableName: tableName,
          Item: site,
          ConditionExpression:
            "attribute_not_exists(pk) AND attribute_not_exists(sk)",
        },
      },
      {
        Put: {
          TableName: tableName,
          Item: membership,
          ConditionExpression:
            "attribute_not_exists(pk) AND attribute_not_exists(sk)",
        },
      },
      {
        Put: {
          TableName: tableName,
          Item: siteSearchItem(
            siteId,
            name,
            providerId,
            provider.Item.name,
            providerSiteId,
            now,
          ),
          ConditionExpression:
            "attribute_not_exists(pk) AND attribute_not_exists(sk)",
        },
      },
    ];
    if (program) {
      transactItems.push({
        Put: {
          TableName: tableName,
          Item: {
            pk: `PROGRAM#${leadProgramId}`,
            sk: `SITE#${siteId}`,
            type: "programSiteMembership",
            programId: leadProgramId,
            programName: program.name,
            siteId,
            siteName: name,
            status: "active",
            createdAt: now,
            updatedAt: now,
          },
          ConditionExpression:
            "attribute_not_exists(pk) AND attribute_not_exists(sk)",
        },
      });
    }
    if (primaryContact && program) {
      transactItems.push(
        {
          Put: {
            TableName: tableName,
            Item: {
              pk: `SITE#${siteId}`,
              sk: `ASSIGNED_USER#${primaryContactUserId}`,
              type: "siteUserAssignment",
              siteId,
              programId: leadProgramId,
              userId: primaryContactUserId,
              firstName: primaryContact.firstName,
              lastName: primaryContact.lastName,
              phone: primaryContact.phone,
              phoneExtension: primaryContact.phoneExtension || "",
              email: primaryContact.email,
              status: "active",
              createdAt: now,
              updatedAt: now,
            },
            ConditionExpression:
              "attribute_not_exists(pk) AND attribute_not_exists(sk)",
          },
        },
        assignmentPointerPut(tableName, {
          programId: leadProgramId,
          userId: primaryContactUserId,
          siteId,
          now,
        }),
        {
          Update: {
            TableName: tableName,
            Key: {
              pk: `PROGRAM#${leadProgramId}`,
              sk: `USER#${primaryContactUserId}`,
            },
            UpdateExpression:
              "ADD siteAssignmentCount :one SET updatedAt = :now",
            ConditionExpression: "attribute_exists(pk) AND #status = :active",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: {
              ":one": 1,
              ":now": now,
              ":active": "active",
            },
          },
        },
      );
    }
    if (primaryContact && program) {
      transactItems.push(
        contactRevisionChange(getDynamoTableName(), leadProgramId, program),
      );
    }
    if (primaryContact?.personId)
      transactItems.push(...(await registerPeopleChanges(transactItems)));
    transactItems.push(
      ...provisioningActiveParent(event, `PROVIDER#${providerId}`),
      ...(program
        ? provisioningActiveParent(event, `PROGRAM#${leadProgramId}`)
        : []),
      ...provisioningCheckpoint(event, "complete", { siteId, providerId }),
    );
    try {
      await ddb.send(
        new TransactWriteCommand({ TransactItems: transactItems }),
      );
    } catch (error) {
      if (creationConflict(error))
        return jsonResponse(409, { error: "site_already_exists" });
      throw error;
    }
    return jsonResponse(201, { site });
  });

/**
 * GET /admin/v1/sites/{siteId}
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const getAdminSite = (event) =>
  adminOnly(event, async () => {
    const siteId = event.pathParameters?.siteId ?? "";
    if (event.queryStringParameters?.roster === "1") {
      const tableName = getDynamoTableName();
      const { Item: site } = await ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: { pk: `SITE#${siteId}`, sk: "#META" },
          ConsistentRead: true,
        }),
      );
      if (!site) return jsonResponse(404, { error: "not_found" });
      const batches = await Promise.all(
        ["ASSIGNED_USER#", "MANAGER_MEMBERSHIP#"].map((prefix) =>
          queryAll({
            KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
            ExpressionAttributeValues: {
              ":pk": `SITE#${siteId}`,
              ":prefix": prefix,
            },
            ConsistentRead: true,
          }),
        ),
      );
      return jsonResponse(200, { items: [site, ...batches.flat()] });
    }
    const view = event.queryStringParameters?.view;
    /** @type {Record<string, string[]>} */
    const prefixes = {
      details: ["ASSIGNED_USER#", "MANAGER_MEMBERSHIP#", "COMPLIANCE_MANAGER#"],
      oversight: ["COMPLIANCE_MANAGER#"],
      settings: [],
      access: ["ASSIGNED_USER#", "MANAGER_MEMBERSHIP#", "COMPLIANCE_MANAGER#"],
      compliance: [
        "ASSIGNED_USER#",
        "MANAGER_MEMBERSHIP#",
        "COMPLIANCE_MANAGER#",
        "COMPLIANCE_TERMS#",
        "LETTER_JOB#",
      ],
      status: ["LETTER_EMAIL#", "LETTER_JOB#"],
      letters: ["COMPLIANCE_TERMS#", "LETTER_JOB#"],
    };
    if (view && !Object.hasOwn(prefixes, view)) {
      return jsonResponse(400, { error: "invalid_view" });
    }
    // Never fall back to an unfiltered SITE# partition dump (which would expose
    // DEVICE#, DEVICE_BINDING#, *GRANT#, CHECK#, TASK#, COMPLAINT#, and CARE_WORK#).
    const defaultPrefixes = [
      "ASSIGNED_USER#",
      "MANAGER_MEMBERSHIP#",
      "COMPLIANCE_MANAGER#",
      "COMPLIANCE_TERMS#",
      "LETTER_JOB#",
    ];
    const res = {
      Items: await readSiteParts(
        siteId,
        view ? prefixes[view] : defaultPrefixes,
      ),
    };
    let nextCursor = "";
    if (view === "letters" && res.Items.length) {
      const cursor = event.queryStringParameters?.cursor;
      if (cursor && !cursor.startsWith("LETTER_EMAIL#"))
        return jsonResponse(400, { error: "invalid_cursor" });
      const page = await ddb.send(
        new QueryCommand({
          TableName: getDynamoTableName(),
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": `SITE#${siteId}`,
            ":prefix": "LETTER_EMAIL#",
          },
          Limit: 20,
          ScanIndexForward: false,
          ...(cursor
            ? { ExclusiveStartKey: { pk: `SITE#${siteId}`, sk: cursor } }
            : {}),
        }),
      );
      res.Items.push(...(page.Items || []));
      nextCursor = String(page.LastEvaluatedKey?.sk || "");
    }
    if (!res.Items?.length) return jsonResponse(404, { error: "not_found" });
    const items = await Promise.all(
      res.Items.map(async (item) => {
        if (item.sk === "#META" && item.perimeterUpdatedBy)
          item = { ...item, ...(await perimeterAttribution(item, siteId)) };
        if (
          item.sk === "#META" &&
          (!view || view === "compliance" || view === "letters")
        ) {
          const periods = res.Items.filter((row) =>
            String(row.sk).startsWith("COMPLIANCE_TERMS#"),
          );
          item = { ...item, ...projectSiteCompliance(item, periods) };
        }
        if (view === "status")
          return item.sk === "#META"
            ? {
                sk: item.sk,
                siteId,
                letterState: item.letterState,
                letterJobId: item.letterJobId,
                deliveryState: item.deliveryState,
              }
            : {
                type: item.type,
                sk: item.sk,
                letterJobId: item.letterJobId,
                deliveryState: item.deliveryState,
                provider: item.provider,
              };
        if (
          view &&
          view !== "letters" &&
          view !== "compliance" &&
          item.sk === "#META"
        ) {
          const summary = { ...item };
          delete summary.complianceLetters;
          delete summary.compliance;
          item = summary;
        }
        if (item.sk === "#META" && item.oversight) {
          item = {
            ...item,
            oversight: await currentManagerOversight(item.oversight),
          };
        }
        if (item.type === "complianceLetterEmail" && item.letter?.s3Key) {
          const originalEmail = res.Items?.find(
            (row) =>
              String(row.sk).startsWith("COMPLIANCE_TERMS#") &&
              row.termsVersionId === item.letter.termsVersionId,
          )?.email;
          const recipients =
            item.recipients ||
            (originalEmail
              ? [
                  ...new Set(
                    [originalEmail.to, ...(originalEmail.cc || [])].filter(
                      Boolean,
                    ),
                  ),
                ]
              : []);
          return {
            ...item,
            recipients,
            letter: {
              ...item.letter,
              url: await presignGet({
                bucket: getComplianceLetterBucket(),
                key: item.letter.s3Key,
                expiresIn: 300,
              }),
            },
          };
        }
        if (
          view === "compliance" ||
          item.sk !== "#META" ||
          !item.complianceLetters
        )
          return item;
        /** @param {Record<string, any> | null | undefined} letter */
        const link = async (letter) => {
          if (!letter?.s3Key) return letter;
          const [url, previewUrl] = await Promise.all([
            presignGet({
              bucket: getComplianceLetterBucket(),
              key: letter.s3Key,
              expiresIn: 300,
            }),
            letter.previewS3Key
              ? presignGet({
                  bucket: getComplianceLetterBucket(),
                  key: letter.previewS3Key,
                  expiresIn: 300,
                })
              : Promise.resolve(""),
          ]);
          return { ...letter, url, ...(previewUrl ? { previewUrl } : {}) };
        };
        return {
          ...item,
          complianceLetters: {
            current: await link(item.complianceLetters.current),
            ...(item.complianceLetters.upcoming
              ? { upcoming: await link(item.complianceLetters.upcoming) }
              : {}),
            past: await Promise.all(
              (item.complianceLetters.past || []).map(link),
            ),
          },
        };
      }),
    );
    return jsonResponse(200, {
      items,
      ...(view === "letters" ? { nextCursor } : {}),
      permissions: {
        canEdit:
          view === "status"
            ? false
            : !(await authorizeSiteChanges(event, [siteId])),
      },
    });
  });

/**
 * POST /admin/v1/sites/{siteId}/reassign
 * Changes only the Site's Provider/Program relationships. Site identity,
 * device credentials, checks, tasks, and access generations are untouched.
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const reassignSite = (event) =>
  supervisorOnly(event, async (body) => {
    const siteId = event.pathParameters?.siteId ?? "";
    const providerId = cleanText(body.providerId);
    const leadProgramId = cleanText(body.leadProgramId);
    if (!providerId || typeof body.leadProgramId !== "string") {
      return jsonResponse(400, { error: "provider_and_program_required" });
    }
    const tableName = getDynamoTableName();
    const [siteResult, providerResult, programResult] = await Promise.all([
      ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: { pk: `SITE#${siteId}`, sk: "#META" },
        }),
      ),
      ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: { pk: `PROVIDER#${providerId}`, sk: "#META" },
        }),
      ),
      leadProgramId
        ? ddb.send(
            new GetCommand({
              TableName: tableName,
              Key: { pk: `PROGRAM#${leadProgramId}`, sk: "#META" },
            }),
          )
        : Promise.resolve({ Item: undefined }),
    ]);
    const site = siteResult.Item;
    const provider = providerResult.Item;
    const program = programResult.Item;
    if (!site || site.status === "inactive") {
      return jsonResponse(404, { error: "site_not_found" });
    }
    if (!provider || provider.status === "inactive") {
      return jsonResponse(404, { error: "provider_not_found" });
    }
    if (leadProgramId && (!program || program.status === "inactive")) {
      return jsonResponse(400, { error: "incompatible_program" });
    }
    if (body.expectedUpdatedAt && body.expectedUpdatedAt !== site.updatedAt)
      return jsonResponse(409, { error: "site_reassignment_conflict" });
    if (body.preview === true) {
      const previousProgram = site.leadProgramId
        ? site.leadProgramId === leadProgramId
          ? program
          : (
              await ddb.send(
                new GetCommand({
                  TableName: tableName,
                  Key: { pk: `PROGRAM#${site.leadProgramId}`, sk: "#META" },
                }),
              )
            ).Item
        : undefined;
      const children = await queryAllItems({
        TableName: tableName,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": `SITE#${siteId}` },
        ConsistentRead: true,
      });
      return jsonResponse(200, {
        preview: {
          updatedAt: site.updatedAt,
          previousProvider: site.providerName,
          newProvider: provider.name,
          previousProgram: previousProgram?.name || "",
          newProgram: program?.name || "",
          retainedManagers: (children.Items || [])
            .filter(
              (r) =>
                r.sk.startsWith("MANAGER_MEMBERSHIP#") && r.status === "active",
            )
            .map((r) => r.name || r.email),
          affectedProviderDevices: (children.Items || []).filter(
            (r) =>
              r.sk.startsWith("DEVICE_BINDING#") &&
              r.status === "active" &&
              r.authorityScope === "provider" &&
              r.providerId !== providerId,
          ).length,
        },
      });
    }
    if (
      site.providerId === providerId &&
      (site.leadProgramId || "") === leadProgramId
    ) {
      return jsonResponse(200, { site, unchanged: true });
    }
    const now = new Date().toISOString();
    /** @type {import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]} */
    const items = [
      {
        Update: {
          TableName: tableName,
          Key: { pk: `SITE#${siteId}`, sk: "#META" },
          UpdateExpression: program
            ? "SET providerId = :providerId, providerName = :providerName, leadProgramId = :programId, programName = :programName, updatedAt = :now, providerAccessGeneration = :providerGeneration REMOVE programMigrationRunId"
            : "SET providerId = :providerId, providerName = :providerName, updatedAt = :now, providerAccessGeneration = :providerGeneration REMOVE leadProgramId, programName, programMigrationRunId",
          ConditionExpression: site.updatedAt
            ? "attribute_exists(pk) AND updatedAt = :expectedUpdatedAt"
            : "attribute_exists(pk)",
          ExpressionAttributeValues: {
            ":providerGeneration":
              Number(site.providerAccessGeneration || 0) +
              Number(site.providerId !== providerId),
            ":providerId": providerId,
            ":providerName": provider.name,
            ...(program
              ? { ":programId": leadProgramId, ":programName": program.name }
              : {}),
            ":now": now,
            ...(site.updatedAt ? { ":expectedUpdatedAt": site.updatedAt } : {}),
          },
        },
      },
      {
        Put: {
          TableName: tableName,
          Item: {
            pk: `PROVIDER#${providerId}`,
            sk: `SITE#${siteId}`,
            type: "providerSiteMembership",
            providerAccessGeneration:
              Number(site.providerAccessGeneration || 0) +
              Number(site.providerId !== providerId),
            providerId,
            providerName: provider.name,
            siteId,
            siteName: site.name,
            providerSiteId: site.providerSiteId,
            status: "active",
            createdAt: now,
            updatedAt: now,
          },
        },
      },
      ...(program
        ? [
            {
              Put: {
                TableName: tableName,
                Item: {
                  pk: `PROGRAM#${leadProgramId}`,
                  sk: `SITE#${siteId}`,
                  type: "programSiteMembership",
                  programId: leadProgramId,
                  programName: program.name,
                  siteId,
                  siteName: site.name,
                  status: "active",
                  createdAt: now,
                  updatedAt: now,
                },
              },
            },
          ]
        : []),
      {
        Put: {
          TableName: tableName,
          Item: siteSearchItem(
            siteId,
            String(site.name),
            providerId,
            String(provider.name),
            String(site.providerSiteId ?? ""),
            now,
          ),
        },
      },
    ];
    if (site.providerId && site.providerId !== providerId) {
      items.push({
        Delete: {
          TableName: tableName,
          Key: { pk: `PROVIDER#${site.providerId}`, sk: `SITE#${siteId}` },
        },
      });
    }
    if (site.leadProgramId && site.leadProgramId !== leadProgramId) {
      items.push({
        Delete: {
          TableName: tableName,
          Key: { pk: `PROGRAM#${site.leadProgramId}`, sk: `SITE#${siteId}` },
        },
      });
    }
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      ) {
        return jsonResponse(409, { error: "site_reassignment_conflict" });
      }
      throw error;
    }
    return jsonResponse(200, {
      site: {
        ...site,
        providerId,
        providerName: provider.name,
        providerAccessGeneration:
          Number(site.providerAccessGeneration || 0) +
          Number(site.providerId !== providerId),
        leadProgramId,
        programName: program?.name || "",
        updatedAt: now,
      },
    });
  });

const COMPLIANCE_LETTER_CONTENT_TYPE = "application/pdf";
const MAX_COMPLIANCE_LETTER_BYTES = 10 * 1024 * 1024;

/**
 * POST /admin/v1/sites/{siteId}/compliance-letters:presign
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const presignComplianceLetter = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async (body) => {
    const siteId = event.pathParameters?.siteId ?? "";
    const contentType = String(body.contentType ?? "").toLowerCase();
    const size = Number(body.size);
    if (contentType !== COMPLIANCE_LETTER_CONTENT_TYPE) {
      return jsonResponse(400, { error: "pdf_required" });
    }
    if (
      !Number.isInteger(size) ||
      size < 1 ||
      size > MAX_COMPLIANCE_LETTER_BYTES
    ) {
      return jsonResponse(400, { error: "invalid_file_size" });
    }
    const site = await ddb.send(
      new GetCommand({
        TableName: getDynamoTableName(),
        Key: { pk: `SITE#${siteId}`, sk: "#META" },
      }),
    );
    if (!site.Item || site.Item.status === "inactive") {
      return jsonResponse(404, { error: "site_not_found" });
    }
    const s3Key = `compliance-letters/${siteId}/${randomUUID()}.pdf`;
    const uploadUrl = await presignPut({
      bucket: getComplianceLetterBucket(),
      key: s3Key,
      contentType: COMPLIANCE_LETTER_CONTENT_TYPE,
      tagging: "state=pending",
      expiresIn: 300,
    });
    return jsonResponse(200, {
      s3Key,
      uploadUrl,
      expiresIn: 300,
    });
  });

/**
 * PATCH /admin/v1/sites/{siteId}
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const updateSite = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async (body) => {
    const siteId = event.pathParameters?.siteId ?? "";
    const name = String(body.name ?? "").trim();
    if (!name) return jsonResponse(400, { error: "name_required" });
    const now = new Date().toISOString();
    const tableName = getDynamoTableName();
    const siteRes = await ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: `SITE#${siteId}`, sk: "#META" },
      }),
    );
    const site = /** @type {any} */ (siteRes.Item);
    if (!site?.siteId) return jsonResponse(404, { error: "not_found" });

    const addressParts =
      body.addressParts === undefined
        ? null
        : normalizeAddressParts(body.addressParts);
    if (body.addressParts !== undefined && !addressParts) {
      return jsonResponse(400, { error: "invalid_address" });
    }
    const address = addressParts
      ? formatAddressParts(addressParts)
      : normalizeAddress(
          body.address === undefined ? site.address : body.address,
        );
    if (
      (body.addressParts !== undefined || body.address !== undefined) &&
      !address
    ) {
      return jsonResponse(400, { error: "address_required" });
    }

    const contactPerson =
      body.contactPerson === undefined
        ? null
        : normalizeContactPerson(body.contactPerson);
    if (body.contactPerson !== undefined && !contactPerson) {
      return jsonResponse(400, { error: "invalid_contact_person" });
    }
    const publicContact =
      body.publicContact === undefined
        ? null
        : normalizePublicContact(body.publicContact);
    if (body.publicContact !== undefined && !publicContact) {
      return jsonResponse(400, { error: "invalid_public_contact" });
    }
    const oversight =
      body.oversight === undefined ? null : normalizeOversight(body.oversight);
    if (body.oversight !== undefined && !oversight) {
      return jsonResponse(400, { error: "invalid_oversight" });
    }
    const programManagerPhone =
      body.programManagerPhone === undefined
        ? undefined
        : normalizePhone(body.programManagerPhone);
    if (body.programManagerPhone !== undefined && !programManagerPhone) {
      return jsonResponse(400, { error: "valid_phone_required" });
    }
    /** @type {Record<string, any> | undefined} */
    let selectedProgramManager;
    if (
      programManagerPhone !== undefined &&
      adminPrincipal(event).role !== ADMIN_GROUPS.supervisor
    )
      return jsonResponse(403, { error: "supervisor_required" });
    if (programManagerPhone !== undefined) {
      if (!oversight?.cityProgramManagerId) {
        return jsonResponse(400, { error: "program_manager_required" });
      }
      const programManagers = await queryAll({
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: {
          ":pk": "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
        },
      });
      selectedProgramManager = programManagers.find(
        (item) => item.userId === oversight.cityProgramManagerId,
      );
      if (!selectedProgramManager) {
        return jsonResponse(400, { error: "program_manager_not_found" });
      }
    }
    const compliance =
      body.compliance === undefined
        ? null
        : normalizeCompliance(body.compliance);
    if (body.compliance !== undefined && !compliance) {
      return jsonResponse(400, { error: "invalid_compliance" });
    }
    const siteType =
      body.siteType === undefined
        ? undefined
        : normalizeSiteType(body.siteType);
    if (body.siteType !== undefined && body.siteType !== "" && !siteType) {
      return jsonResponse(400, { error: "invalid_site_type" });
    }
    const perimeter =
      body.perimeter === undefined ? null : cleanLongText(body.perimeter);
    if (body.perimeter !== undefined && perimeter === null) {
      return jsonResponse(400, { error: "invalid_perimeter" });
    }
    const complianceLetters =
      body.complianceLetter === undefined
        ? null
        : supersedeComplianceLetter(
            siteId,
            site.complianceLetters,
            body.complianceLetter,
          );
    if (body.complianceLetter !== undefined && !complianceLetters) {
      return jsonResponse(400, { error: "invalid_compliance_letter" });
    }
    const currentLetterKey = site.complianceLetters?.current?.s3Key;
    const nextLetterKey = complianceLetters?.current?.s3Key;
    const uploadedLetterKey =
      nextLetterKey && nextLetterKey !== currentLetterKey
        ? String(nextLetterKey)
        : null;
    let geocoded = null;
    if (address) {
      const existingLocation = locationFromSite(site);
      geocoded =
        address !== site.address || existingLocation instanceof GeocodingError
          ? await geocodeSiteAddress(address)
          : existingLocation;
      if (geocoded instanceof GeocodingError) {
        if (uploadedLetterKey) {
          await deleteComplianceLetterUpload(uploadedLetterKey);
        }
        return jsonResponse(422, { error: geocoded.code });
      }
    }
    if (uploadedLetterKey) {
      const validUpload =
        await validateComplianceLetterUpload(uploadedLetterKey);
      if (!validUpload) {
        await deleteComplianceLetterUpload(uploadedLetterKey);
        return jsonResponse(400, { error: "invalid_compliance_letter" });
      }
      await setObjectTags({
        bucket: getComplianceLetterBucket(),
        key: uploadedLetterKey,
        tags: { state: "active" },
      });
    }

    const nextSite = {
      ...site,
      name,
      ...(address ? { address } : {}),
      ...(addressParts ? { addressParts } : {}),
      ...(contactPerson ? { contactPerson } : {}),
      ...(publicContact ? { publicContact } : {}),
      ...(oversight ? { oversight } : {}),
      ...(compliance ? { compliance } : {}),
      ...(siteType !== undefined ? { siteType: siteType || undefined } : {}),
      ...(perimeter !== null ? { perimeter } : {}),
      ...(complianceLetters ? { complianceLetters } : {}),
      ...(geocoded
        ? {
            location: {
              latitude: geocoded.latitude,
              longitude: geocoded.longitude,
            },
            geocodedAddress: geocoded.matchedAddress,
          }
        : {}),
      updatedAt: now,
    };
    const setExpressions = ["#name = :name", "updatedAt = :now"];
    const removeExpressions = [];
    /** @type {Record<string, unknown>} */
    const expressionAttributeValues = {
      ":name": name,
      ":now": now,
    };
    if (address && geocoded) {
      setExpressions.push(
        "address = :address",
        "#location = :location",
        "geocodedAddress = :geocodedAddress",
      );
      expressionAttributeValues[":address"] = address;
      expressionAttributeValues[":location"] = {
        latitude: geocoded.latitude,
        longitude: geocoded.longitude,
      };
      expressionAttributeValues[":geocodedAddress"] = geocoded.matchedAddress;
    }
    if (addressParts) {
      setExpressions.push("addressParts = :addressParts");
      expressionAttributeValues[":addressParts"] = addressParts;
    }
    if (contactPerson) {
      setExpressions.push("contactPerson = :contactPerson");
      expressionAttributeValues[":contactPerson"] = contactPerson;
    }
    if (publicContact) {
      setExpressions.push("publicContact = :publicContact");
      expressionAttributeValues[":publicContact"] = publicContact;
    }
    if (oversight) {
      setExpressions.push("oversight = :oversight");
      expressionAttributeValues[":oversight"] = oversight;
    }
    if (compliance) {
      setExpressions.push("compliance = :compliance");
      expressionAttributeValues[":compliance"] = compliance;
    }
    if (siteType !== undefined) {
      if (siteType) {
        setExpressions.push("siteType = :siteType");
        expressionAttributeValues[":siteType"] = siteType;
      } else {
        removeExpressions.push("siteType");
      }
    }
    if (perimeter !== null) {
      setExpressions.push("perimeter = :perimeter");
      expressionAttributeValues[":perimeter"] = perimeter;
    }
    if (complianceLetters) {
      setExpressions.push("complianceLetters = :complianceLetters");
      expressionAttributeValues[":complianceLetters"] = complianceLetters;
    }
    /** @type {import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]} */
    const transactItems = [
      {
        Update: {
          TableName: tableName,
          Key: { pk: `SITE#${siteId}`, sk: "#META" },
          UpdateExpression: `SET ${setExpressions.join(", ")}${removeExpressions.length ? ` REMOVE ${removeExpressions.join(", ")}` : ""}`,
          ConditionExpression: site.updatedAt
            ? "attribute_exists(pk) AND updatedAt = :expectedUpdatedAt"
            : "attribute_exists(pk) AND attribute_not_exists(updatedAt)",
          ExpressionAttributeNames: {
            "#name": "name",
            ...(geocoded ? { "#location": "location" } : {}),
          },
          ExpressionAttributeValues: expressionAttributeValues,
        },
      },
    ];
    if (selectedProgramManager && programManagerPhone !== undefined) {
      transactItems.push({
        Update: {
          TableName: tableName,
          Key: {
            pk: selectedProgramManager.pk,
            sk: selectedProgramManager.sk,
          },
          UpdateExpression: "SET phone = :phone, updatedAt = :managerNow",
          ConditionExpression: selectedProgramManager.updatedAt
            ? "attribute_exists(pk) AND updatedAt = :managerUpdatedAt"
            : "attribute_exists(pk) AND attribute_not_exists(updatedAt)",
          ExpressionAttributeValues: {
            ":phone": programManagerPhone,
            ":managerNow": now,
            ...(selectedProgramManager.updatedAt
              ? { ":managerUpdatedAt": selectedProgramManager.updatedAt }
              : {}),
          },
        },
      });
    }
    if (site.providerId) {
      transactItems.push({
        Update: {
          TableName: tableName,
          Key: { pk: `PROVIDER#${site.providerId}`, sk: `SITE#${siteId}` },
          UpdateExpression: "SET siteName = :name, updatedAt = :now",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":name": name, ":now": now },
        },
      });
    }
    if (site.status !== "inactive") {
      const oldSearchSk = siteSearchSk(site.name, siteId);
      const nextSearchSk = siteSearchSk(name, siteId);
      if (oldSearchSk !== nextSearchSk) {
        transactItems.push({
          Delete: {
            TableName: tableName,
            Key: { pk: "SITE_SEARCH#ACTIVE", sk: oldSearchSk },
          },
        });
      }
      transactItems.push({
        Put: {
          TableName: tableName,
          Item: siteSearchItem(
            siteId,
            name,
            site.providerId,
            site.providerName,
            site.providerSiteId,
            now,
          ),
        },
      });
    }
    if (site.updatedAt) {
      expressionAttributeValues[":expectedUpdatedAt"] = site.updatedAt;
    }
    try {
      await ddb.send(
        new TransactWriteCommand({ TransactItems: transactItems }),
      );
    } catch (error) {
      if (uploadedLetterKey) {
        await deleteComplianceLetterUpload(uploadedLetterKey);
      }
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      ) {
        return jsonResponse(409, { error: "site_update_conflict" });
      }
      throw error;
    }
    return jsonResponse(200, { site: nextSite });
  });

/**
 * @param {string} key
 * @returns {Promise<boolean>}
 */
async function validateComplianceLetterUpload(key) {
  try {
    const object = await headObject({
      bucket: getComplianceLetterBucket(),
      key,
    });
    return (
      object.contentType === COMPLIANCE_LETTER_CONTENT_TYPE &&
      Number.isInteger(object.contentLength) &&
      Number(object.contentLength) > 0 &&
      Number(object.contentLength) <= MAX_COMPLIANCE_LETTER_BYTES
    );
  } catch {
    return false;
  }
}

/**
 * @param {string} key
 * @returns {Promise<void>}
 */
async function deleteComplianceLetterUpload(key) {
  try {
    await deleteObject({
      bucket: getComplianceLetterBucket(),
      key,
    });
  } catch (error) {
    console.error("Failed to clean up compliance-letter upload", {
      key,
      error,
    });
  }
}

/**
 * DELETE /admin/v1/sites/{siteId}
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const deactivateSite = (event) =>
  supervisorOnly(event, async () => {
    const siteId = event.pathParameters?.siteId ?? "";
    const now = new Date().toISOString();
    const tableName = getDynamoTableName();
    const siteRes = await ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: `SITE#${siteId}`, sk: "#META" },
      }),
    );
    const site = /** @type {any} */ (siteRes.Item);
    if (!site?.siteId) return jsonResponse(404, { error: "not_found" });

    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: tableName,
              Key: { pk: `SITE#${siteId}`, sk: "#META" },
              // Its own close time: later edits and term sweeps move updatedAt.
              UpdateExpression:
                "SET #status = :inactive, deactivatedAt = :now, updatedAt = :now",
              ConditionExpression: "attribute_exists(pk)",
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: {
                ":inactive": "inactive",
                ":now": now,
              },
            },
          },
          ...(site.providerId
            ? [
                {
                  Update: {
                    TableName: tableName,
                    Key: {
                      pk: `PROVIDER#${site.providerId}`,
                      sk: `SITE#${siteId}`,
                    },
                    UpdateExpression:
                      "SET #status = :inactive, updatedAt = :now",
                    ConditionExpression: "attribute_exists(pk)",
                    ExpressionAttributeNames: { "#status": "status" },
                    ExpressionAttributeValues: {
                      ":inactive": "inactive",
                      ":now": now,
                    },
                  },
                },
              ]
            : []),
          ...(site.leadProgramId
            ? [
                {
                  Delete: {
                    TableName: tableName,
                    Key: {
                      pk: `PROGRAM#${site.leadProgramId}`,
                      sk: `SITE#${siteId}`,
                    },
                  },
                },
              ]
            : []),
          {
            Delete: {
              TableName: tableName,
              Key: {
                pk: "SITE_SEARCH#ACTIVE",
                sk: siteSearchSk(site.name, siteId),
              },
            },
          },
        ],
      }),
    );
    await cleanupDeactivatedSite(siteId, "site_deactivated", now);
    return jsonResponse(200, {
      site: {
        ...site,
        status: "inactive",
        deactivatedAt: now,
        updatedAt: now,
      },
    });
  });

/**
 * POST /admin/v1/sites/{siteId}/setup-codes
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const issueAdminSetupCode = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async (body) => {
    const siteId = event.pathParameters?.siteId ?? "";
    const email = normalizeEmail(String(body.email ?? ""));
    const accessLevel = body.accessLevel === "manager" ? "manager" : "general";
    if (!email) return jsonResponse(400, { error: "email_required" });
    const siteRes = await ddb.send(
      new GetCommand({
        TableName: getDynamoTableName(),
        Key: { pk: `SITE#${siteId}`, sk: "#META" },
      }),
    );
    const site = /** @type {any} */ (siteRes.Item);
    if (!site?.siteId || site.status === "inactive") {
      return jsonResponse(404, { error: "site_not_found" });
    }
    const issued = await issueSetupCode({
      siteId,
      siteName: site.name,
      providerId: site.providerId,
      providerName: site.providerName,
      providerSiteId: site.providerSiteId,
      issuedTo: email,
      issuedBy: "central-admin",
      accessLevel,
      siteCredentialGeneration: Number(site.siteCredentialGeneration ?? 0),
    });
    return jsonResponse(201, {
      setupCode: {
        code: issued.code,
        expiresAt: issued.item.expiresAt,
        maxUses: issued.item.maxUses,
        uses: issued.item.uses,
        siteId,
        siteName: issued.item.siteName,
        issuedTo: issued.item.issuedTo,
        accessLevel: issued.item.accessLevel,
      },
    });
  });

/**
 * GET /admin/v1/sites/{siteId}/devices
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const listDevices = (event) =>
  adminOnly(event, async () => {
    const siteId = event.pathParameters?.siteId ?? "";
    const [bindings, legacyDevices, memberships, staffGrants] =
      await Promise.all([
        queryAll({
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :binding)",
          ExpressionAttributeValues: {
            ":pk": `SITE#${siteId}`,
            ":binding": "DEVICE_BINDING#",
          },
        }),
        queryAll({
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :device)",
          ExpressionAttributeValues: {
            ":pk": `SITE#${siteId}`,
            ":device": "DEVICE#",
          },
        }),
        ...["MANAGER_MEMBERSHIP#", "STAFF_GRANT#"].map((prefix) =>
          queryAll({
            KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
            ExpressionAttributeValues: {
              ":pk": `SITE#${siteId}`,
              ":prefix": prefix,
            },
          }),
        ),
      ]);
    const members = new Map(
      memberships.map((member) => [member.membershipId, member]),
    );
    const grants = new Map(staffGrants.map((grant) => [grant.grantId, grant]));
    await reflectEnrollmentRevocations(bindings);
    const providerEmails = new Map();
    for (const binding of bindings) {
      if (!binding.providerId || !binding.providerMembershipId) continue;
      const key = `${binding.providerId}/${binding.providerMembershipId}`;
      if (!providerEmails.has(key)) {
        const { Item } = await ddb.send(
          new GetCommand({
            TableName: getDynamoTableName(),
            Key: {
              pk: `PROVIDER#${binding.providerId}`,
              sk: `PROVIDER_MANAGER#${binding.providerMembershipId}`,
            },
          }),
        );
        providerEmails.set(key, Item?.email || "");
      }
    }
    const includePhysicalDeviceId = isComplianceSupervisor(event);
    /** @param {Record<string, any>} item */
    const describeDevice = (item) => {
      const grant = grants.get(item.enrolledByGrantId);
      return {
        ...publicDevice(item, { includePhysicalDeviceId }),
        managerEmail:
          item.authorityScope === "provider"
            ? providerEmails.get(
                `${item.providerId}/${item.providerMembershipId}`,
              ) || ""
            : members.get(item.membershipId)?.email || "",
        enrolledByEmail: members.get(grant?.issuerMembershipId)?.email || "",
      };
    };
    const canonicalIds = new Set(bindings.map((item) => item.bindingId));
    return jsonResponse(200, {
      devices: [
        ...bindings.map(describeDevice),
        ...legacyDevices
          .filter((item) => !canonicalIds.has(item.bindingId ?? item.deviceId))
          .map((item) => describeDevice({ ...item, legacy: true })),
      ],
    });
  });

/**
 * DELETE /admin/v1/sites/{siteId}/devices/{deviceId}
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const revokeDevice = (event) =>
  siteAdminOnly(event, event.pathParameters?.siteId ?? "", async () => {
    const siteId = event.pathParameters?.siteId ?? "";
    const deviceId = event.pathParameters?.deviceId ?? "";
    const tableName = getDynamoTableName();
    const bindingResult = await ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: `SITE#${siteId}`, sk: `DEVICE_BINDING#${deviceId}` },
        ConsistentRead: true,
      }),
    );
    const binding = bindingResult.Item;
    if (!binding) {
      return revokeLegacyDevice(tableName, siteId, deviceId);
    }
    if (binding.status === "revoked") {
      return jsonResponse(200, {
        device: publicDevice(binding),
        alreadyRevoked: true,
      });
    }
    const now = new Date().toISOString();
    const actor = String(
      /** @type {any} */ (event.requestContext)?.authorizer?.jwt?.claims?.sub ??
        "central-admin",
    );
    const nextGeneration = Number(binding.tokenGeneration ?? 0) + 1;
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            revokeBindingUpdate(
              tableName,
              binding.pk,
              binding.sk,
              nextGeneration,
              now,
              actor,
            ),
            revokeBindingUpdate(
              tableName,
              `SITE#${siteId}`,
              `DEVICE#${deviceId}`,
              nextGeneration,
              now,
              actor,
            ),
            {
              Update: {
                TableName: tableName,
                Key: {
                  pk: `PHYSICAL_DEVICE#${binding.physicalDeviceId}`,
                  sk: `BINDING#${deviceId}`,
                },
                UpdateExpression:
                  "SET #status = :revoked, revokedAt = :now, updatedAt = :now",
                ConditionExpression: "attribute_exists(pk)",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: {
                  ":revoked": "revoked",
                  ":now": now,
                },
              },
            },
            transactionPut(tableName, {
              pk: `SITE#${siteId}`,
              sk: `AUDIT#${now}#${randomUUID()}`,
              type: "siteAuditEvent",
              eventType: "device_binding_revoked",
              siteId,
              bindingId: deviceId,
              physicalDeviceId: binding.physicalDeviceId,
              accessLevel: binding.accessLevel,
              reason: "city_admin_revocation",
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
        return jsonResponse(409, { error: "device_revocation_conflict" });
      }
      throw error;
    }
    return jsonResponse(200, {
      device: publicDevice({
        ...binding,
        status: "revoked",
        tokenGeneration: nextGeneration,
        revokedAt: now,
        revokedBy: actor,
        revokedReason: "city_admin_revocation",
      }),
    });
  });

/** @param {string} tableName @param {string} siteId @param {string} deviceId */
async function revokeLegacyDevice(tableName, siteId, deviceId) {
  const now = new Date().toISOString();
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { pk: `SITE#${siteId}`, sk: `DEVICE#${deviceId}` },
        UpdateExpression:
          "SET #status = :revoked, revokedAt = :now, updatedAt = :now, revokedReason = :reason, tokenGeneration = if_not_exists(tokenGeneration, :zero) + :one",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":revoked": "revoked",
          ":reason": "city_admin_revocation",
          ":now": now,
          ":zero": 0,
          ":one": 1,
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    return jsonResponse(200, {
      device: publicDevice({ ...res.Attributes, legacy: true }),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      return jsonResponse(404, { error: "device_not_found" });
    }
    throw error;
  }
}

/** @param {unknown} value */
function normalizeAddressParts(value) {
  if (!value || typeof value !== "object") return null;
  const input = /** @type {Record<string, unknown>} */ (value);
  const parts = {
    streetNumber: cleanText(input.streetNumber),
    streetAddress: cleanText(input.streetAddress),
    secondLine: cleanText(input.secondLine),
    city: cleanText(input.city),
    state: cleanText(input.state).toUpperCase(),
    zip: cleanText(input.zip),
  };
  if (
    !parts.streetNumber ||
    !parts.streetAddress ||
    !parts.city ||
    !/^[A-Z]{2}$/.test(parts.state) ||
    !/^\d{5}(?:-\d{4})?$/.test(parts.zip)
  ) {
    return null;
  }
  return parts;
}

/** @param {Record<string, string>} parts */
function formatAddressParts(parts) {
  return [
    `${parts.streetNumber} ${parts.streetAddress}`,
    parts.secondLine,
    `${parts.city}, ${parts.state} ${parts.zip}`,
  ]
    .filter(Boolean)
    .join(", ");
}

/** @param {unknown} value */
function normalizeContactPerson(value) {
  if (!value || typeof value !== "object") return null;
  const input = /** @type {Record<string, unknown>} */ (value);
  const firstName = cleanText(input.firstName);
  const lastName = cleanText(input.lastName);
  const email = cleanText(input.email).toLowerCase();
  const phoneDigits = cleanText(input.phone).replace(/\D/g, "");
  const nationalPhone =
    phoneDigits.length === 11 && phoneDigits.startsWith("1")
      ? phoneDigits.slice(1)
      : phoneDigits;
  if (
    !firstName ||
    !lastName ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    nationalPhone.length !== 10
  ) {
    return null;
  }
  return {
    firstName,
    lastName,
    email,
    phone: `${nationalPhone.slice(0, 3)}-${nationalPhone.slice(3, 6)}-${nationalPhone.slice(6)}`,
  };
}

/** @param {unknown} value @param {boolean} [validateUsPhone] */
function normalizePublicContact(value, validateUsPhone = false) {
  if (!value || typeof value !== "object") return null;
  const input = /** @type {Record<string, unknown>} */ (value);
  const email = cleanText(input.email).toLowerCase();
  const phone = cleanText(input.phone);
  const phoneDigits = phone.replace(/\D/g, "");
  const nationalPhone =
    phoneDigits.length === 11 && phoneDigits.startsWith("1")
      ? phoneDigits.slice(1)
      : phoneDigits;
  if (
    (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) ||
    (phone && nationalPhone.length !== 10) ||
    (validateUsPhone && !isUsPhoneValid(phone))
  )
    return null;
  return {
    email,
    phoneExtension: cleanText(input.phoneExtension).slice(0, 20),
    phone: nationalPhone
      ? `${nationalPhone.slice(0, 3)}-${nationalPhone.slice(3, 6)}-${nationalPhone.slice(6)}`
      : "",
  };
}

/** @param {unknown} value */
function normalizeOversight(value) {
  if (!value || typeof value !== "object") return null;
  const input = /** @type {Record<string, unknown>} */ (value);
  const managingCityDepartment = cleanText(input.managingCityDepartment);
  return {
    managingCityDepartment,
    managingSystemOfCare: cleanText(input.managingSystemOfCare),
    ...(cleanText(input.cityProgramManagerId)
      ? { cityProgramManagerId: cleanText(input.cityProgramManagerId) }
      : {}),
    cityProgramManager:
      cleanText(input.cityProgramManager) ||
      [
        cleanText(input.cityProgramManagerFirstName),
        cleanText(input.cityProgramManagerLastName),
      ]
        .filter(Boolean)
        .join(" "),
  };
}

/** @param {unknown} value */
function normalizeCompliance(value) {
  if (!value || typeof value !== "object") return null;
  const input = /** @type {Record<string, unknown>} */ (value);
  const underEnhancedMonitoring = input.underEnhancedMonitoring === true;
  const periodStart = cleanText(input.periodStart);
  const periodEnd = cleanText(input.periodEnd);
  const requiredChecksPerDay = Number(input.requiredChecksPerDay);
  if (
    !isIsoDate(periodStart) ||
    (periodEnd && (!isIsoDate(periodEnd) || periodEnd < periodStart)) ||
    !Number.isInteger(requiredChecksPerDay) ||
    requiredChecksPerDay < 0 ||
    requiredChecksPerDay > 100
  ) {
    return null;
  }
  return {
    underEnhancedMonitoring,
    periodStart,
    periodEnd,
    requiredChecksPerDay,
  };
}

/**
 * @param {string} siteId
 * @param {unknown} existing
 * @param {unknown} value
 */
function supersedeComplianceLetter(siteId, existing, value) {
  if (!value || typeof value !== "object") return null;
  const input = /** @type {Record<string, unknown>} */ (value);
  const s3Key = cleanText(input.s3Key);
  const effectiveStart = cleanText(input.effectiveStart);
  const fileName = cleanText(input.fileName);
  if (
    !s3Key.startsWith(`compliance-letters/${siteId}/`) ||
    !s3Key.endsWith(".pdf") ||
    !isIsoDate(effectiveStart) ||
    !fileName.toLowerCase().endsWith(".pdf")
  ) {
    return null;
  }
  const letters =
    existing && typeof existing === "object"
      ? /** @type {Record<string, any>} */ (existing)
      : {};
  if (letters.current?.s3Key === s3Key) return letters;
  const past = Array.isArray(letters.past) ? [...letters.past] : [];
  if (letters.current) {
    past.unshift({
      ...letters.current,
      effectiveEnd: previousIsoDate(effectiveStart),
    });
  }
  return {
    current: { s3Key, effectiveStart, fileName },
    past,
  };
}

/** @param {unknown} value */
function cleanText(value) {
  return typeof value === "string" ? value.trim().slice(0, 250) : "";
}

/** @param {Record<string, any>} item */
function publicProgramManager(item) {
  return {
    userId: String(item.userId || ""),
    firstName: cleanText(item.firstName),
    lastName: cleanText(item.lastName),
    name:
      cleanText(item.name) ||
      [cleanText(item.firstName), cleanText(item.lastName)]
        .filter(Boolean)
        .join(" "),
    email: cleanText(item.email),
    phone: cleanText(item.phone),
    phoneExtension: cleanText(item.phoneExtension),
    departmentId: cleanText(item.departmentId),
    departmentName: cleanText(item.departmentName),
    accountStatus: cleanText(item.cognitoSubject) ? "" : "not-invited",
  };
}

/** @param {unknown} value */
function normalizePhone(value) {
  const digits = cleanText(value).replace(/\D/g, "");
  const national =
    digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return national.length === 10
    ? `${national.slice(0, 3)}-${national.slice(3, 6)}-${national.slice(6)}`
    : "";
}

/** @param {unknown} value */
function normalizeSiteType(value) {
  const siteType = cleanText(value);
  return [
    "permanent_supportive_housing",
    "shelter",
    "drop_in",
    "other",
  ].includes(siteType)
    ? siteType
    : "";
}

/** @param {unknown} value */
function cleanLongText(value) {
  if (typeof value !== "string") return null;
  const cleaned = value.trim();
  return cleaned.length <= 4000 ? cleaned : null;
}

/** @param {string} value */
function isIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

/** @param {string} value */
function previousIsoDate(value) {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeAddress(value) {
  const address =
    typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  return address.length >= 3 && address.length <= 240 ? address : "";
}

/**
 * @param {string} siteId
 * @param {string} reason
 * @param {string} now
 * @returns {Promise<void>}
 */
function cleanupDeactivatedSite(siteId, reason, now) {
  return Promise.all([
    revokePendingSetupCodesForSite({
      siteId,
      reason,
    }),
    revokeSiteDevices(siteId, now),
    deactivateSiteManagerAssociations(siteId, now),
  ]).then(() => undefined);
}

/**
 * Archive Site-specific manager memberships without changing their Program users.
 * @param {string} siteId
 * @param {string} now
 * @returns {Promise<void>}
 */
async function deactivateSiteManagerAssociations(siteId, now) {
  const memberships = await queryAll({
    KeyConditionExpression: "pk = :pk AND begins_with(sk, :membership)",
    ExpressionAttributeValues: {
      ":pk": `SITE#${siteId}`,
      ":membership": "MANAGER_MEMBERSHIP#",
    },
  });
  await Promise.all(
    memberships
      .filter((membership) => membership.status === "active")
      .map((membership) =>
        ddb.send(
          new UpdateCommand({
            TableName: getDynamoTableName(),
            Key: { pk: membership.pk, sk: membership.sk },
            UpdateExpression:
              "SET #status = :inactive, deactivatedAt = :now, updatedAt = :now, generation = if_not_exists(generation, :zero) + :one",
            ConditionExpression: "attribute_exists(pk)",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: {
              ":inactive": "inactive",
              ":now": now,
              ":zero": 0,
              ":one": 1,
            },
          }),
        ),
      ),
  );
}

/**
 * @param {string} siteId
 * @param {string} now
 * @returns {Promise<void>}
 */
async function revokeSiteDevices(siteId, now) {
  const devices = await queryAll({
    KeyConditionExpression: "pk = :pk AND begins_with(sk, :device)",
    ExpressionAttributeValues: {
      ":pk": `SITE#${siteId}`,
      ":device": "DEVICE#",
    },
  });

  await Promise.all(
    devices.map((device) =>
      ddb.send(
        new UpdateCommand({
          TableName: getDynamoTableName(),
          Key: { pk: `SITE#${siteId}`, sk: device.sk },
          UpdateExpression:
            "SET #status = :revoked, revokedAt = :now, updatedAt = :now, tokenGeneration = if_not_exists(tokenGeneration, :zero) + :one",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":revoked": "revoked",
            ":now": now,
            ":zero": 0,
            ":one": 1,
          },
        }),
      ),
    ),
  );
}

/**
 * @param {unknown} provided
 * @param {string} fallback
 * @returns {string}
 */
function slug(provided, fallback) {
  const value = String(provided || fallback)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return value || randomUUID();
}

/**
 * @param {Record<string, any>} item
 * @param {{ includePhysicalDeviceId?: boolean }} [options]
 */
function publicDevice(item, { includePhysicalDeviceId = true } = {}) {
  const bindingId = String(item.bindingId ?? item.deviceId ?? "");
  return {
    bindingId,
    deviceId: bindingId,
    ...(includePhysicalDeviceId
      ? { physicalDeviceId: item.physicalDeviceId }
      : {}),
    siteId: item.siteId,
    label: item.label,
    accessLevel: item.accessLevel === "admin" ? "manager" : item.accessLevel,
    status: item.status ?? "active",
    enrolledAt: item.enrolledAt ?? item.registeredAt,
    lastSeenAt: item.lastSeenAt,
    absoluteExpiresAt: item.absoluteExpiresAt,
    revokedAt: item.revokedAt,
    revokedReason: item.revokedReason,
    suspendedAt: item.suspendedAt,
    suspendedReason: item.suspendedReason,
    legacy: item.legacy === true,
  };
}

/**
 * @param {string} tableName
 * @param {string} pk
 * @param {string} sk
 * @param {number} nextGeneration
 * @param {string} now
 * @param {string} actor
 */
function revokeBindingUpdate(tableName, pk, sk, nextGeneration, now, actor) {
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
        ":reason": "city_admin_revocation",
        ":actor": actor,
        ":now": now,
        ":next": nextGeneration,
      },
    },
  };
}

/** @param {string} tableName @param {Record<string, unknown>} item */
function transactionPut(tableName, item) {
  return {
    Put: {
      TableName: tableName,
      Item: item,
      ConditionExpression:
        "attribute_not_exists(pk) AND attribute_not_exists(sk)",
    },
  };
}

/**
 * @param {string} providerId
 * @param {string} name
 * @param {string} now
 * @returns {Promise<unknown>}
 */
function putProviderSearch(providerId, name, now) {
  return ddb.send(
    new PutCommand({
      TableName: getDynamoTableName(),
      Item: providerSearchItem(providerId, name, now),
    }),
  );
}

/**
 * @param {Omit<import("@aws-sdk/lib-dynamodb").QueryCommandInput, "TableName">} input
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function queryAll(input) {
  /** @type {Record<string, unknown>[]} */
  const items = [];
  /** @type {Record<string, unknown> | undefined} */
  let exclusiveStartKey;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: getDynamoTableName(),
        ...input,
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    items.push(...(res.Items ?? []));
    exclusiveStartKey = res.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return items;
}

/** @param {string} providerId @param {string} name @param {string} now */
function providerSearchItem(providerId, name, now) {
  return {
    pk: "PROVIDER_SEARCH#ACTIVE",
    sk: providerId,
    type: "providerSearch",
    providerId,
    name,
    searchText: name.toLowerCase(),
    status: "active",
    updatedAt: now,
  };
}

/** Only the first transaction item is the entity uniqueness guard.
 * @param {unknown} error
 */
function creationConflict(error) {
  const failure =
    /** @type {{name?:string, CancellationReasons?: {Code?:string}[]}} */ (
      error
    );
  return (
    failure?.name === "TransactionCanceledException" &&
    failure.CancellationReasons?.[0]?.Code === "ConditionalCheckFailed"
  );
}
