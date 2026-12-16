import { randomUUID } from "node:crypto";
import {
  BatchGetCommand,
  GetCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  adminOnly,
  adminPrincipal,
  authorizeSiteChanges,
  supervisorOnly,
} from "../lib/admin-auth.js";
import { queryAllItems } from "../lib/query-all-items.js";
import {
  getPerson,
  personCreateRequest,
  personEmailChange,
  personPut,
  personRecord,
  updatePersonRecord,
  validPersonContact,
} from "../lib/people.js";
import { getDynamoTableName } from "../config.js";
import { ddb } from "../db.js";
import { assignedSiteIds } from "../lib/assignment-pointers.js";
import { staffRemovalContactGuard } from "../lib/staff-contact-guard.js";
import { jsonResponse } from "../http.js";

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const listPeople = (event) =>
  adminOnly(event, async () => {
    const { Items = [] } = await queryAllItems({
      TableName: getDynamoTableName(),
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": "PEOPLE" },
      ConsistentRead: true,
    });
    const people = Items.filter((row) => row.status !== "inactive");
    return jsonResponse(200, {
      people,
      providerManagerAssignments: await providerManagerAssignments(people),
    });
  });
/** @param {Record<string, any>[]} people */
async function providerManagerAssignments(people) {
  const table = getDynamoTableName();
  /** @param {{pk: string, sk: string}} source */
  const sourceKey = ({ pk, sk }) => JSON.stringify([pk, sk]);
  const keys = [
    ...new Map(
      people.flatMap((person) =>
        (person.sources ?? []).flatMap(
          (/** @type {{pk: string, sk: string}} */ source) =>
            source.pk.startsWith("PROVIDER#") &&
            source.sk.startsWith("PROVIDER_MANAGER#")
              ? [[sourceKey(source), { pk: source.pk, sk: source.sk }]]
              : [],
        ),
      ),
    ).values(),
  ];
  const memberships = new Map();
  for (let offset = 0; offset < keys.length; offset += 100) {
    let pending = keys.slice(offset, offset + 100);
    for (let attempt = 0; pending.length; attempt++) {
      const result = await ddb.send(
        new BatchGetCommand({
          RequestItems: {
            [table]: {
              Keys: pending,
              ConsistentRead: true,
              ProjectionExpression: "pk, sk, personId, #status",
              ExpressionAttributeNames: { "#status": "status" },
            },
          },
        }),
      );
      for (const row of result.Responses?.[table] ?? [])
        memberships.set(sourceKey({ pk: row.pk, sk: row.sk }), row);
      pending = /** @type {typeof pending} */ (
        result.UnprocessedKeys?.[table]?.Keys ?? []
      );
      if (!pending.length) break;
      if (attempt === 2)
        throw new Error("provider_manager_assignments_unavailable");
      await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
    }
  }
  return people.flatMap((person) => {
    const byProvider = new Map();
    for (const source of person.sources ?? []) {
      const record = memberships.get(sourceKey(source));
      if (
        !record ||
        (record.personId && record.personId !== person.personId) ||
        !["active", "inactive"].includes(record.status)
      )
        continue;
      const providerId = record.pk.slice("PROVIDER#".length);
      if (byProvider.get(providerId) !== "active")
        byProvider.set(providerId, record.status);
    }
    return [...byProvider].map(([providerId, status]) => ({
      personId: person.personId,
      firstName: person.firstName,
      lastName: person.lastName,
      email: person.email,
      providerId,
      status,
    }));
  });
}

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const createPerson = (event) =>
  adminOnly(event, async (body) => {
    const principal = adminPrincipal(event);
    const supervisor = principal.role === "compliance-supervisor";
    if (!supervisor) {
      const denied = await authorizeSiteChanges(event, [
        String(body.siteId || ""),
      ]);
      if (denied) return denied;
      if (body.primaryProviderId || body.primaryProgramId)
        return jsonResponse(403, { error: "supervisor_required" });
    }
    const person = personRecord({ ...body, siteManager: true });
    if (!validPersonContact(person))
      return jsonResponse(400, { error: "invalid_person_contact" });
    const requestId = String(body.requestId ?? "");
    if (
      body.requestId !== undefined &&
      !/^[a-zA-Z0-9_-]{16,128}$/.test(requestId)
    )
      return jsonResponse(400, { error: "invalid_request_id" });
    const request = requestId
      ? await personCreateRequest(
          principal.subject,
          `people:${body.siteId ?? ""}`,
          requestId,
          person,
          supervisor && body.allowSharedEmail === true,
        )
      : null;
    const replay = async () => {
      const prior = await request?.read();
      if (!prior) return null;
      if (prior.fingerprint !== request?.fingerprint)
        return jsonResponse(409, { error: "idempotency_key_conflict" });
      const existing = await getPerson(prior.personId);
      return existing?.status === "active"
        ? jsonResponse(200, { person: existing })
        : jsonResponse(409, { error: "person_update_conflict" });
    };
    const prior = request ? await replay() : null;
    if (prior) return prior;
    const emailChange = await personEmailChange(person.email);
    if (
      emailChange.matches.length &&
      !(supervisor && body.allowSharedEmail === true)
    )
      return (
        (await replay()) || jsonResponse(409, { error: "person_email_in_use" })
      );
    const affiliationChecks = [];
    for (const [id, prefix] of [
      [person.primaryProviderId, "PROVIDER"],
      [person.primaryProgramId, "PROGRAM"],
    ]) {
      if (!id) continue;
      const Key = { pk: `${prefix}#${id}`, sk: "#META" };
      const { Item } = await ddb.send(
        new GetCommand({
          TableName: getDynamoTableName(),
          Key,
          ConsistentRead: true,
        }),
      );
      if (!Item || Item.status !== "active")
        return jsonResponse(400, { error: "affiliation_not_found" });
      affiliationChecks.push({
        ConditionCheck: {
          TableName: getDynamoTableName(),
          Key,
          ConditionExpression: "#status = :active",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":active": "active" },
        },
      });
    }
    // Creation has no assignments and grants no app access.
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            personPut(person),
            emailChange.write,
            ...affiliationChecks,
            ...(request ? [request.write(person.personId)] : []),
          ],
        }),
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "TransactionCanceledException"
      )
        throw error;
      return (
        (await replay()) ||
        jsonResponse(409, { error: "person_create_conflict" })
      );
    }
    return jsonResponse(201, { person });
  });
/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const updatePerson = (event) =>
  adminOnly(event, async (body) => {
    const person = await getPerson(event.pathParameters?.personId);
    if (!person || person.status !== "active")
      return jsonResponse(404, { error: "person_not_found" });
    if (
      body.expectedRevision !== undefined &&
      body.expectedRevision !== person.revision
    )
      return jsonResponse(409, { error: "person_update_conflict" });
    const principal = adminPrincipal(event);
    const denied = await authorizePersonUpdate(event, person, body);
    if (denied) return denied;
    try {
      return jsonResponse(200, {
        person: await updatePersonRecord(person, body, principal.subject),
      });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (error.name === "TransactionCanceledException")
        return jsonResponse(409, { error: "person_update_conflict" });
      if (
        [
          "invalid_person_contact",
          "person_email_in_use",
          "affiliation_not_found",
          "person_source_conflict",
          "person_update_limit_exceeded",
        ].includes(error.message)
      )
        return jsonResponse(409, { error: error.message });
      throw error;
    }
  });

/** @param {import("aws-lambda").APIGatewayProxyEventV2} event @param {Record<string, any>} person @param {Record<string, unknown>} body */
export async function authorizePersonUpdate(event, person, body) {
  const principal = adminPrincipal(event);
  if (principal.role !== "compliance-supervisor") {
    if (
      body.email !== person.email ||
      (body.primaryProviderId !== undefined &&
        body.primaryProviderId !== person.primaryProviderId) ||
      (body.primaryProgramId !== undefined &&
        body.primaryProgramId !== person.primaryProgramId) ||
      person.sources.some((/** @type {{pk:string,sk:string}} */ source) =>
        source.sk.startsWith("PROVIDER_MANAGER#"),
      )
    )
      return jsonResponse(403, { error: "supervisor_required" });
    const sites = [
      ...new Set(
        person.sources
          .filter((/** @type {{pk:string,sk:string}} */ source) =>
            source.pk.startsWith("SITE#"),
          )
          .map((/** @type {{pk:string,sk:string}} */ source) =>
            source.pk.slice(5),
          ),
      ),
    ];
    const denied = await authorizeSiteChanges(event, sites);
    if (denied) return denied;
    const programSources = person.sources.filter(
      (/** @type {{pk:string,sk:string}} */ source) =>
        source.pk.startsWith("PROGRAM#") && source.sk.startsWith("USER#"),
    );
    if (programSources.length) {
      const tableName = getDynamoTableName();
      const authorizedSiteMetas = await Promise.all(
        sites.map((siteId) =>
          ddb.send(
            new GetCommand({
              TableName: tableName,
              Key: { pk: `SITE#${siteId}`, sk: "#META" },
              ConsistentRead: true,
            }),
          ),
        ),
      );
      const authorizedLeadPrograms = new Set(
        authorizedSiteMetas
          .map((res) => String(res.Item?.leadProgramId || ""))
          .filter(Boolean),
      );
      // A program staff record may only be edited from a Site that program
      // leads, and only by a manager of every Site that shows this person:
      // other Sites read the shared person record, not their own copy. The
      // assignment pointers list those Sites (`sources` doesn't track later
      // assignments); if they disagree with the record's own count, the
      // index can't be trusted for this person and a supervisor edits.
      const assignedSites = new Set();
      for (const source of programSources) {
        const programId = source.pk.slice(8);
        if (!authorizedLeadPrograms.has(programId)) {
          return jsonResponse(403, { error: "site_assignment_required" });
        }
        const userId = source.sk.slice(5);
        const [userResult, pointedSites] = await Promise.all([
          ddb.send(
            new GetCommand({
              TableName: tableName,
              Key: { pk: source.pk, sk: source.sk },
              ConsistentRead: true,
            }),
          ),
          assignedSiteIds(tableName, programId, userId),
        ]);
        if (
          pointedSites.length !==
          Number(userResult.Item?.siteAssignmentCount ?? 0)
        ) {
          return jsonResponse(403, { error: "supervisor_required" });
        }
        for (const siteId of pointedSites) assignedSites.add(siteId);
      }
      const others = [...assignedSites].filter((id) => !sites.includes(id));
      if (others.length) {
        const otherDenied = await authorizeSiteChanges(event, others);
        if (otherDenied) return otherDenied;
      }
    }
  }
  return null;
}

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const archivePerson = (event) =>
  supervisorOnly(event, async (body) => {
    const person = await getPerson(event.pathParameters?.personId);
    if (!person) return jsonResponse(404, { error: "person_not_found" });
    if (person.status === "inactive")
      return jsonResponse(200, { archived: true });
    if (body.expectedRevision !== person.revision || !person.revision)
      return jsonResponse(409, { error: "person_update_conflict" });

    const table = getDynamoTableName();
    const now = new Date().toISOString();
    const actor = adminPrincipal(event).subject;
    const sources = /** @type {{pk: string, sk: string}[]} */ (
      person.sources ?? []
    );
    if (sources.length > 98)
      return jsonResponse(409, { error: "person_archive_source_limit" });

    const programChanges = new Map();
    const guards = await Promise.all(
      sources.map(async (Key) => {
        const { Item } = await ddb.send(
          new GetCommand({
            TableName: table,
            Key,
            ConsistentRead: true,
          }),
        );
        if (Item?.personId !== undefined && Item.personId !== person.personId)
          return null;
        const names = { "#status": "status" };
        const values = {
          ":personId": person.personId,
          ":inactive": "inactive",
        };
        if (Key.sk.startsWith("USER#") && Item && Item.status !== "inactive") {
          if (
            Item.status !== "active" ||
            Number(Item.siteAssignmentCount || 0) !== 0
          )
            return null;
          const programId = Key.pk.slice("PROGRAM#".length);
          const { change } = await staffRemovalContactGuard(
            table,
            programId,
            { ...Item, userId: Key.sk.slice("USER#".length) },
            false,
          );
          if (!change) return null;
          const previousChange = programChanges.get(programId);
          if (previousChange) {
            const observed = change.Update.ExpressionAttributeValues;
            const previous = previousChange.Update.ExpressionAttributeValues;
            if (
              observed[":previous"] !== previous[":previous"] ||
              observed[":version"] !== previous[":version"]
            )
              return null;
          } else {
            programChanges.set(programId, change);
          }
          return {
            Update: {
              TableName: table,
              Key,
              UpdateExpression: "SET #status = :inactive, updatedAt = :now",
              ConditionExpression:
                "personId = :personId AND #status = :active AND (attribute_not_exists(siteAssignmentCount) OR siteAssignmentCount = :zero)",
              ExpressionAttributeNames: names,
              ExpressionAttributeValues: {
                ...values,
                ":active": "active",
                ":zero": 0,
                ":now": now,
              },
            },
          };
        }
        if (Item && Item.status !== "inactive") return null;
        return {
          ConditionCheck: {
            TableName: table,
            Key,
            ConditionExpression:
              "attribute_not_exists(pk) OR (#status = :inactive AND (attribute_not_exists(personId) OR personId = :personId))",
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
          },
        };
      }),
    );
    if (guards.some((guard) => guard === null))
      return jsonResponse(409, { error: "person_has_active_assignments" });
    if (sources.length + programChanges.size > 98)
      return jsonResponse(409, { error: "person_archive_source_limit" });
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            personPut(
              {
                ...person,
                status: "inactive",
                revision: randomUUID(),
                archivedAt: now,
                archivedBy: actor,
                updatedAt: now,
                updatedBy: actor,
              },
              person.revision,
            ),
            {
              Put: {
                TableName: table,
                Item: {
                  pk: `PERSON#${person.personId}`,
                  sk: `AUDIT#${now}#${randomUUID()}`,
                  type: "personAudit",
                  eventType: "person_archived",
                  actor,
                },
              },
            },
            ...programChanges.values(),
            ...guards.filter((guard) => guard !== null),
          ],
        }),
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      )
        return jsonResponse(409, { error: "person_update_conflict" });
      throw error;
    }
    return jsonResponse(200, { archived: true });
  });
