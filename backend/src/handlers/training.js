import { createHash, randomUUID } from "node:crypto";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { getDynamoTableName } from "../config.js";
import { jsonResponse } from "../http.js";
import { trainingInvitationDelivery } from "./provisioning.js";
import { assignedSiteIds } from "../lib/assignment-pointers.js";
import { getPerson } from "../lib/people.js";
import { adminOnly, adminPrincipal } from "../lib/admin-auth.js";
import {
  trainingGet,
  trainingRows,
  trainingPut,
  trainingWrite,
  trainingBumpRevision,
  trainingAttendanceWrites,
  trainingPersonAttendance,
} from "../lib/training-store.js";
import {
  cleanTrainingValue,
  trainingDetails,
  trainingCheckInRoles,
  requiresTrainingSite,
  trainingFields,
  trainingGroup,
  trainingIdentity,
  isTrainingEmailValid,
  normalizeTrainingValue,
} from "../lib/training-details.js";
import {
  trainingAttendeeAction,
  trainingRosterNeedsInvite,
} from "./training-attendee.js";

/** @typedef {import("aws-lambda").APIGatewayProxyEventV2} Event */
/** @typedef {Record<string, any>} Row */
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const directory = "TRAINING_SESSIONS";
/** @param {string} id */
const partition = (id) => `TRAINING#${id}`;
/** @param {number} status @param {string} error */
const problem = (status, error) => jsonResponse(status, { error });

/** @param {Row} row */
const summary = ({
  id,
  name,
  date,
  revision,
  status,
  capacity,
  groupCount,
}) => ({ id, name, date, revision, status, capacity, groupCount });

/** @param {unknown} input */
function parseRoster(input) {
  if (!Array.isArray(input) || !input.length || input.length > 3000)
    return null;
  const ids = new Set();
  const chunks = [];
  let current = [];
  let size = 0;
  for (const person of input) {
    if (
      !uuid.test(person?.id) ||
      ids.has(person.id) ||
      !Array.isArray(person.details) ||
      !person.details.length ||
      person.details.length > 64
    )
      return null;
    ids.add(person.id);
    const details = person.details.map((/** @type {Row} */ detail) =>
      Object.fromEntries(
        trainingFields.map((key) => [key, cleanTrainingValue(detail?.[key])]),
      ),
    );
    const record = { id: person.id, details };
    if (
      details.some((/** @type {Row} */ detail) =>
        Object.values(detail).some((value) => value.length > 320),
      )
    )
      return null;
    const bytes = Buffer.byteLength(JSON.stringify(record)) + 1;
    if (bytes > 85_000) return null;
    if (size + bytes > 85_000) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(record);
    size += bytes;
  }
  chunks.push(current);
  return chunks.length <= 38 ? chunks : null;
}

/** @param {Row} person */
function managerDetails(person) {
  const sources = person.sources ?? [];
  const provider = sources.find((/** @type {Row} */ source) =>
    source.sk.startsWith("PROVIDER_MANAGER#"),
  );
  const site = sources.find((/** @type {Row} */ source) =>
    source.sk.startsWith("MANAGER_MEMBERSHIP#"),
  );
  if (person.status !== "active" || (!provider && !site && !person.siteManager))
    return null;
  const role =
    site || (person.siteManager && !provider)
      ? "Site manager"
      : "Provider manager";
  return {
    firstName: person.firstName,
    lastName: person.lastName,
    email: person.email,
    phone: person.phone,
    phoneExtension: person.phoneExtension,
    role,
    providerId: person.primaryProviderId || provider?.pk.slice(9),
    programId: person.primaryProgramId,
    ...(site ? { siteId: site.pk.slice(5) } : {}),
  };
}

/** @param {Row} person @param {Row} manager @param {string} selectedSite */
async function managerSnapshot(person, manager, selectedSite) {
  const sites = new Set();
  if (manager.role === "Site manager") {
    for (const { pk, sk } of person.sources ?? []) {
      if (pk.startsWith("SITE#") && sk.startsWith("MANAGER_MEMBERSHIP#"))
        sites.add(pk.slice(5));
      if (!pk.startsWith("PROGRAM#") || !sk.startsWith("USER#")) continue;
      for (const id of await assignedSiteIds(
        getDynamoTableName(),
        pk.slice(8),
        sk.slice(5),
      ))
        sites.add(id);
    }
  }
  const siteId = sites.has(selectedSite)
    ? selectedSite
    : sites.size === 1
      ? [...sites][0]
      : "";
  const contact = Object.fromEntries(
    trainingFields
      .filter(
        (key) => !["provider", "program", "siteName", "site"].includes(key),
      )
      .map((key) => [key, cleanTrainingValue(manager[key])]),
  );
  return { ...contact, ...(siteId ? { siteId } : {}) };
}

/**
 * @param {Row[]} sessions
 * @param {string} [personId]
 * @param {Map<string, Map<string, string>>} [siteAttendance]
 */
async function trainingAttendance(sessions, personId, siteAttendance) {
  /** @type {Map<string, {sessionId:string, name:string, checkedInAt:string}[]>} */
  const attendance = new Map();
  // Limit concurrent reads and request only fields used by attendance reporting.
  for (let index = 0; index < sessions.length; index += 8) {
    const records = await Promise.all(
      sessions.slice(index, index + 8).map(async (session) => ({
        session,
        attendees: await trainingRows(
          partition(session.id),
          "LIVE#ATTENDEE#",
          siteAttendance
            ? "personId, checkedInAt, corrections, details"
            : "personId, checkedInAt, corrections",
        ),
      })),
    );
    for (const { session, attendees } of records) {
      for (const row of attendees) {
        if (!row.checkedInAt) continue;
        if (siteAttendance) {
          for (const [index, detail] of (row.details ?? []).entries()) {
            const linked = row.corrections?.[index]?.personId ?? row.personId;
            if (!linked || !detail.siteId) continue;
            const people = siteAttendance.get(detail.siteId) ?? new Map();
            if (row.checkedInAt > (people.get(linked) ?? ""))
              people.set(linked, row.checkedInAt);
            siteAttendance.set(detail.siteId, people);
          }
        }
        const linkedPeople = new Set([
          row.personId,
          ...Object.values(row.corrections ?? {}).map(
            (/** @type {Row} */ correction) => correction.personId,
          ),
        ]);
        for (const linked of linkedPeople) {
          if (!linked || (personId && linked !== personId)) continue;
          const history = attendance.get(linked) ?? [];
          const prior = history.find((entry) => entry.sessionId === session.id);
          if (!prior)
            history.push({
              sessionId: session.id,
              name: session.name,
              checkedInAt: row.checkedInAt,
            });
          else if (prior.checkedInAt < row.checkedInAt)
            prior.checkedInAt = row.checkedInAt;
          attendance.set(linked, history);
        }
      }
    }
  }
  for (const history of attendance.values())
    history.sort((a, b) => b.checkedInAt.localeCompare(a.checkedInAt));
  return attendance;
}

/** @param {Row[]} sessions @param {string | undefined} providerId */
async function trainingProgress(sessions, providerId) {
  /** @type {Map<string, Map<string, string>>} */
  const siteAttendance = new Map();
  const [attendance, people, providers, sites] = await Promise.all([
    trainingAttendance(sessions, undefined, siteAttendance),
    trainingRows(
      "PEOPLE",
      "PERSON#",
      "personId, #name, primaryProviderId, #status",
      { "#name": "name", "#status": "status" },
    ),
    trainingRows("PROVIDER_SEARCH#ACTIVE"),
    trainingRows("SITE_SEARCH#ACTIVE"),
  ]);
  const byProvider = new Map();
  for (const person of people) {
    if (!person.primaryProviderId || person.status === "inactive") continue;
    const latest = attendance.get(person.personId)?.[0]?.checkedInAt;
    if (!latest) continue;
    const group = byProvider.get(person.primaryProviderId) ?? {
      count: 0,
      latest: "",
      people: [],
    };
    group.count++;
    if (latest > group.latest) group.latest = latest;
    if (providerId === person.primaryProviderId)
      group.people.push({
        personId: person.personId,
        name: person.name,
        latest,
      });
    byProvider.set(person.primaryProviderId, group);
  }
  const providerRows = providers
    .filter((provider) => !providerId || provider.providerId === providerId)
    .map(({ providerId, name }) => ({
      providerId,
      name,
      count: 0,
      latest: "",
      people: [],
      ...byProvider.get(providerId),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const activePeople = new Set(
    people
      .filter((person) => person.status !== "inactive")
      .map((person) => person.personId),
  );
  const siteRows = sites
    .filter((site) => !providerId || site.providerId === providerId)
    .map(({ siteId, siteName, providerName }) => {
      let latest = "";
      let count = 0;
      for (const [personId, checkedInAt] of siteAttendance.get(siteId) ?? []) {
        if (!activePeople.has(personId)) continue;
        count++;
        if (checkedInAt > latest) latest = checkedInAt;
      }
      return { siteId, name: siteName, providerName, count, latest };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return { providers: providerRows, sites: siteRows };
}

/** @param {Event} event */
export const trainingSessions = (event) =>
  adminOnly(event, async (body) => {
    if (event.requestContext.http.method === "GET") {
      const query = event.queryStringParameters;
      const personId = query?.attendance;
      if (personId) {
        if (!uuid.test(personId))
          return problem(400, "training_invalid_action");
        const attendance = await trainingPersonAttendance(
          personId,
          async () => {
            const sessions = (await trainingRows(directory)).map(summary);
            const history = await trainingAttendance(sessions, personId);
            return history.get(personId) ?? [];
          },
        );
        return jsonResponse(200, { attendance });
      }
      const sessions = (await trainingRows(directory)).map(summary);
      sessions.sort(
        (a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name),
      );
      if (query?.progress === "1")
        return jsonResponse(
          200,
          await trainingProgress(sessions, query.provider),
        );
      return jsonResponse(200, { sessions });
    }
    if (body.action !== undefined) {
      if (Buffer.byteLength(event.body ?? "") > 256_000)
        return problem(413, "training_invalid_details");
      return trainingSession({
        ...event,
        pathParameters: { sessionId: String(body.sessionId ?? "") },
      });
    }
    if (Buffer.byteLength(event.body ?? "") > 3_400_000)
      return problem(413, "training_roster_limit");
    const id = String(body.id ?? "");
    const name = cleanTrainingValue(body.name);
    const date = String(body.date ?? "");
    const groupCount = Number(body.groupCount);
    const capacity = Number(body.capacity);
    if (
      !uuid.test(id) ||
      !name ||
      name.length > 160 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date ||
      !Number.isInteger(groupCount) ||
      groupCount < 1 ||
      groupCount > 32 ||
      !Number.isInteger(capacity) ||
      capacity < 1 ||
      capacity > 500
    )
      return problem(400, "training_invalid_session");
    const roster = parseRoster(body.roster);
    if (!roster) return problem(400, "training_roster_limit");
    const contacts =
      body.eventbrite === undefined ? [] : eventbriteContacts(body.eventbrite);
    if (!contacts) return problem(400, "training_eventbrite_invalid_details");
    const additions = eventbriteAdditions(roster.flat(), contacts);
    if (
      Buffer.byteLength(JSON.stringify([...roster.flat(), ...additions])) >
      4_200_000
    )
      return problem(413, "training_roster_limit");
    const pk = partition(id);
    const meta = {
      pk,
      sk: "#META",
      id,
      name,
      date,
      groupCount,
      capacity,
      status: "open",
      revision: 1,
      createdBy: adminPrincipal(event).subject,
    };
    const digest = createHash("sha256")
      .update(
        JSON.stringify(
          contacts.length
            ? [summary(meta), roster, contacts]
            : [summary(meta), roster],
        ),
      )
      .digest("hex");
    const writes = [
      trainingPut({ ...meta, digest }),
      trainingPut({ ...summary(meta), pk: directory, sk: id }),
      ...roster.map((people, index) =>
        trainingPut({ pk, sk: `ROSTER#${index}`, people }),
      ),
    ];
    for (let offset = 0; offset < additions.length; offset += 100) {
      writes.push(
        trainingPut({
          pk,
          sk: `ROSTER#EVENTBRITE#0#${offset}`,
          people: additions.slice(offset, offset + 100),
        }),
      );
    }
    if (await trainingWrite(writes))
      return jsonResponse(201, { session: summary(meta) });
    const existing = await trainingGet(pk, "#META");
    return existing?.digest === digest
      ? jsonResponse(200, { session: summary(existing) })
      : problem(409, "training_conflict");
  });

/** @param {Event} event */
export const trainingSession = (event) =>
  adminOnly(event, async (body) => {
    const id = event.pathParameters?.sessionId ?? "";
    if (!uuid.test(id)) return problem(404, "training_not_found");
    const pk = partition(id);
    let meta = await trainingGet(pk, "#META");
    if (!meta) return problem(404, "training_not_found");
    if (event.requestContext.http.method === "GET") {
      if (event.queryStringParameters?.targets === "1") {
        const [sites, providers] = await Promise.all([
          trainingRows("SITE_SEARCH#ACTIVE"),
          trainingRows("PROVIDER_SEARCH#ACTIVE"),
        ]);
        return jsonResponse(200, {
          sites: sites.map(
            ({
              siteId,
              siteName,
              providerName,
              providerId,
              leadProgramId,
            }) => ({
              siteId,
              providerId,
              leadProgramId,
              name: siteName,
              providerName,
            }),
          ),
          providers: providers.map(({ providerId, name }) => ({
            providerId,
            name,
          })),
        });
      }
      if (event.queryStringParameters?.managers === "1") {
        const people = await trainingRows("PEOPLE", "PERSON#");
        const managers = people.flatMap((person) => {
          const details = managerDetails(person);
          return details ? [{ id: person.personId, details: [details] }] : [];
        });
        return jsonResponse(200, { managers });
      }
      if (event.queryStringParameters?.roster === "1") {
        return jsonResponse(200, {
          roster: (await trainingRows(pk, "ROSTER#")).flatMap((chunk) =>
            chunk.people
              .map(eligibleRosterPerson)
              .filter((/** @type {Row} */ person) => person.details.length),
          ),
        });
      }
      const { revision, cursor, watchInvitations } =
        event.queryStringParameters ?? {};
      if (!cursor && revision === String(meta.revision)) {
        if (!watchInvitations) return jsonResponse(200, { unchanged: true });
        const ids = [...new Set(watchInvitations.split(","))];
        if (ids.length > 32 || ids.some((attendeeId) => !uuid.test(attendeeId)))
          return problem(400, "training_invalid_action");
        const records = await Promise.all(
          ids.map((attendeeId) =>
            trainingGet(pk, `LIVE#ATTENDEE#${attendeeId}`),
          ),
        );
        const deliveryUpdates = await Promise.all(
          records
            .filter((record) => record !== undefined)
            .map(async (record) => ({
              id: record.id,
              ...(await readInvitationDelivery(id, record)),
            })),
        );
        return jsonResponse(200, { unchanged: true, deliveryUpdates });
      }
      if (cursor && !/^LIVE#(?:ATTENDEE|NOTE)#[0-9a-f-]{36}$/i.test(cursor))
        return problem(400, "training_invalid_action");
      /** @type {import("@aws-sdk/lib-dynamodb").QueryCommandOutput} */
      const { Items: records = [], LastEvaluatedKey } = await ddb.send(
        new QueryCommand({
          TableName: getDynamoTableName(),
          ConsistentRead: true,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
          ExpressionAttributeValues: { ":pk": pk, ":sk": "LIVE#" },
          ...(cursor ? { ExclusiveStartKey: { pk, sk: cursor } } : {}),
        }),
      );
      return jsonResponse(200, {
        session: summary(meta),
        attendees: await Promise.all(
          records
            .filter((record) => record.sk.startsWith("LIVE#ATTENDEE#"))
            .map(async (record) => ({
              ...publicRow(record),
              ...(await readInvitationDelivery(id, record)),
            })),
        ),
        notes: records
          .filter((record) => record.sk.startsWith("LIVE#NOTE#"))
          .map(publicRow),
        cursor: LastEvaluatedKey?.sk,
      });
    }
    if (
      body.action === "correct" ||
      body.action === "linkAttendance" ||
      body.action === "invite" ||
      body.action === "inviteStatus" ||
      body.action === "manualInvite"
    )
      return trainingAttendeeAction(event, meta, body);
    if (body.action === "checkIn") return checkIn(meta, body);
    if (body.action === "saveNote") return saveNote(meta, body);
    if (
      body.action !== "status" ||
      !["open", "closed"].includes(String(body.status))
    )
      return problem(400, "training_invalid_action");
    const expectedStatus = body.expectedStatus ?? meta.status;
    if (body.expectedStatus === undefined && meta.revision !== body.revision)
      return problem(409, "training_conflict");
    for (let attempt = 0; attempt < 4; attempt++) {
      if (meta.status !== expectedStatus)
        return problem(409, "training_conflict");
      if (meta.status === body.status)
        return jsonResponse(200, { session: summary(meta) });
      const revision = meta.revision + 1;
      const next = {
        ...meta,
        status: String(body.status),
        revision,
        listRevision: revision,
      };
      const saved = await trainingWrite([
        trainingPut(next, meta.revision),
        trainingPut(
          { ...summary(next), pk: directory, sk: meta.id },
          meta.listRevision ?? 1,
        ),
      ]);
      if (saved) return jsonResponse(200, { session: summary(next) });
      if (attempt < 3)
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
      const latest = await trainingGet(pk, "#META");
      if (!latest) return problem(404, "training_not_found");
      meta = latest;
    }
    return problem(409, "training_conflict");
  });

/** @param {unknown} input */
function eventbriteContacts(input) {
  if (!Array.isArray(input) || !input.length || input.length > 3000)
    return null;
  const contacts = input.map((row) => ({
    firstName: cleanTrainingValue(row?.firstName),
    lastName: cleanTrainingValue(row?.lastName),
    email: cleanTrainingValue(row?.email).toLowerCase(),
  }));
  if (
    contacts.some(
      ({ firstName, lastName, email }) =>
        !firstName ||
        !lastName ||
        firstName.length > 100 ||
        lastName.length > 100 ||
        email.length > 320 ||
        !isTrainingEmailValid(email),
    )
  )
    return null;

  return contacts;
}

/** @param {{details: Record<string,string>[]}[]} roster @param {{firstName:string,lastName:string,email:string}[]} contacts */
function eventbriteAdditions(roster, contacts) {
  const seen = new Set(
    roster.flatMap((record) => record.details.map(trainingIdentity)),
  );
  const additions = [];
  for (const contact of contacts) {
    const identity = trainingIdentity(contact);
    if (seen.has(identity)) continue;
    seen.add(identity);
    additions.push({ id: randomUUID(), eventbrite: true, details: [contact] });
  }
  return additions;
}

/** @param {string} sessionId @param {Row} record */
async function readInvitationDelivery(sessionId, record) {
  const saved = {
    invitationStatus: record.invitationStatus,
    invitedAt: record.invitedAt ?? record.invitation?.createdAt,
  };
  if (
    !record.invitation ||
    ["accepted", "manual", "existing"].includes(record.invitationStatus)
  )
    return saved;
  const delivery = await trainingInvitationDelivery(
    sessionId,
    record.invitation.id,
  );
  if (
    delivery.invitationStatus === "not_submitted" &&
    ["delivery_failed", "delivery_unknown"].includes(record.invitationStatus)
  )
    return saved;
  return { ...saved, ...delivery };
}

/** @param {Row} row */
function publicRow(row) {
  if (row.sk.startsWith("LIVE#NOTE#")) {
    const { id, text, revision, createdAt, updatedAt } = row;
    return { id, text, revision, createdAt, updatedAt };
  }
  const {
    id,
    group,
    details,
    revision,
    originals,
    needsInvite,
    checkedInAt,
    invitation,
    personId,
    invitationStatus,
    corrections,
  } = row;
  return {
    id,
    group,
    details,
    revision,
    originals,
    needsInvite,
    checkedInAt,
    invitation: Boolean(invitation),
    invitationNeedsPhone: Boolean(
      invitation?.resource === "provider-managers" && !invitation.payload.phone,
    ),
    personId,
    invitedAt: row.invitedAt ?? invitation?.createdAt,
    invitationStatus,
    corrections,
  };
}

/** @param {Row} person */
function eligibleRosterPerson(person) {
  if (person.eventbrite) return person;
  return {
    ...person,
    details: person.details.filter((/** @type {Row} */ detail) =>
      trainingCheckInRoles.includes(detail.role),
    ),
  };
}

/** @param {Row} meta @param {Record<string, unknown>} body */
async function checkIn(meta, body) {
  const id = String(body.attendeeId ?? "");
  if (
    !uuid.test(id) ||
    !Array.isArray(body.details) ||
    body.details.length > 64
  )
    return problem(400, "training_invalid_details");
  const details = body.details.map(trainingDetails);
  if (
    !details.length ||
    !details.every((detail) => detail !== null) ||
    !details.every((detail) => trainingCheckInRoles.includes(detail.role))
  )
    return problem(400, "training_invalid_details");
  const requestedPersonId = String(body.personId ?? "");
  if (requestedPersonId && !uuid.test(requestedPersonId))
    return problem(400, "training_invalid_details");
  let personId = requestedPersonId;
  const identity = trainingIdentity(details[0]);
  const keys = [
    `IDENTITY#${createHash("sha256").update(identity).digest("hex")}`,
  ];
  if (requestedPersonId) keys.push(`PERSON_ID#${requestedPersonId}`);
  /** @param {Row} attendee */
  const sameCheckIn = (attendee) =>
    (!requestedPersonId || attendee.personId === requestedPersonId) &&
    JSON.stringify(attendee.details.map(trainingDetails)) ===
      JSON.stringify(details);
  const prior = async () => {
    const existing = await trainingGet(meta.pk, `LIVE#ATTENDEE#${id}`);
    if (existing)
      return sameCheckIn(existing)
        ? jsonResponse(200, { attendee: publicRow(existing) })
        : problem(409, "training_already_checked_in");
    const claimed = await Promise.all(
      keys.map((key) => trainingGet(meta.pk, key)),
    );
    if (claimed.some(Boolean)) {
      // The first read may have preceded the winning transaction for this ID.
      const winner = await trainingGet(meta.pk, `LIVE#ATTENDEE#${id}`);
      if (winner && sameCheckIn(winner))
        return jsonResponse(200, { attendee: publicRow(winner) });
      return problem(409, "training_already_checked_in");
    }
    return null;
  };
  let roster;
  for (let attempt = 0; attempt < 4; attempt++) {
    const duplicate = await prior();
    if (duplicate) return duplicate;
    if (meta.status !== "open") return problem(409, "training_closed");
    if (!roster) {
      roster = (await trainingRows(meta.pk, "ROSTER#")).flatMap((chunk) =>
        chunk.people.map(eligibleRosterPerson),
      );
      if (roster.some((record) => record.id === id)) {
        const candidates = (
          await trainingRows(
            "PEOPLE",
            "PERSON#",
            "personId, firstName, lastName, email, primaryProviderId, primaryProgramId, #status",
            { "#status": "status" },
          )
        ).filter(
          (person) =>
            person.status === "active" &&
            String(person.email ?? "")
              .trim()
              .toLowerCase() === details[0].email,
        );
        if (requestedPersonId) {
          if (
            !candidates.some((person) => person.personId === requestedPersonId)
          )
            return problem(409, "training_person_mismatch");
        } else if (candidates.length > 1) {
          return jsonResponse(409, {
            error: "training_roster_person_ambiguous",
            candidates: candidates.map(
              ({
                personId,
                firstName,
                lastName,
                email,
                primaryProviderId,
                primaryProgramId,
              }) => ({
                personId,
                firstName,
                lastName,
                email,
                primaryProviderId,
                primaryProgramId,
              }),
            ),
          });
        } else if (candidates.length === 1) {
          personId = candidates[0].personId;
          keys.push(`PERSON_ID#${personId}`);
        }
      }
    }
    const result = await tryCheckIn(
      meta,
      id,
      details,
      personId,
      roster,
      identity,
      keys,
    );
    if (result) return result;
    if (attempt < 3)
      await new Promise((resolve) =>
        setTimeout(resolve, 20 * (attempt + 1) + Math.random() * 30),
      );
    const latest = await trainingGet(meta.pk, "#META");
    if (!latest) return problem(404, "training_not_found");
    meta = latest;
  }
  // A duplicate or close can win even on the final attempt.
  return (
    (await prior()) ??
    problem(
      409,
      meta.status === "open" ? "training_conflict" : "training_closed",
    )
  );
}

/** @param {Record<string,string>} details */
async function hasDirectoryAffiliations(details) {
  const records = [
    ["PROVIDER", details.providerId, details.provider],
    ["PROGRAM", details.programId, details.program],
    ["SITE", details.siteId, details.siteName],
  ];
  if (!requiresTrainingSite(details.role)) records.splice(1);
  if (records.some(([, id, name]) => !id || !name)) return false;
  const affiliations = await Promise.all(
    records.map(([prefix, id]) => trainingGet(`${prefix}#${id}`, "#META")),
  );
  const [, program, site] = affiliations;
  return (
    affiliations.every(
      (record, index) =>
        record &&
        record.status !== "inactive" &&
        normalizeTrainingValue(record.name) ===
          normalizeTrainingValue(records[index][2]),
    ) &&
    (!requiresTrainingSite(details.role) ||
      (program?.providerId === details.providerId &&
        site?.providerId === details.providerId &&
        site?.leadProgramId === details.programId))
  );
}

/** @param {Row} meta @param {string} id @param {Record<string,string>[]} details @param {string} personId @param {Row[]} roster @param {string} identity @param {string[]} keys */
async function tryCheckIn(meta, id, details, personId, roster, identity, keys) {
  const sk = `LIVE#ATTENDEE#${id}`;
  const baseline = roster.find((person) => person.id === id);
  if (details.length !== 1 && details.length !== baseline?.details.length)
    return problem(400, "training_invalid_details");
  if (
    !(await Promise.all(details.map(hasDirectoryAffiliations))).every(Boolean)
  )
    return problem(400, "training_affiliations_invalid");
  let managerOriginal;
  /** @type {import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]} */
  const personChecks = [];
  if (personId) {
    const person = await getPerson(personId);
    if (baseline) {
      if (
        person?.status !== "active" ||
        String(person.email ?? "")
          .trim()
          .toLowerCase() !== details[0].email
      )
        return problem(409, "training_person_mismatch");
      personChecks.push({
        ConditionCheck: {
          TableName: getDynamoTableName(),
          Key: { pk: person.pk, sk: person.sk },
          ConditionExpression: "#status = :active AND email = :email",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":active": "active",
            ":email": person.email,
          },
        },
      });
    } else {
      const manager = person && managerDetails(person);
      if (!manager) return problem(409, "training_person_mismatch");
      managerOriginal = await managerSnapshot(
        person,
        manager,
        details[0].siteId,
      );
    }
  }
  if (
    !baseline &&
    roster.some((person) =>
      person.details.some(
        (/** @type {Record<string,string>} */ original) =>
          trainingIdentity(original) === identity,
      ),
    )
  )
    return problem(409, "training_use_roster");
  const attendees = await trainingRows(meta.pk, "LIVE#ATTENDEE#");
  const group = trainingGroup(
    /** @type {Parameters<typeof trainingGroup>[0]} */ (attendees),
    details[0].provider,
    meta.groupCount,
    meta.capacity,
  );
  if (!group) return problem(409, "training_groups_full");
  const attendee = {
    pk: meta.pk,
    sk,
    id,
    group,
    details,
    revision: 1,
    originals:
      baseline && !baseline.eventbrite
        ? baseline.details.slice(0, details.length)
        : managerOriginal
          ? [managerOriginal]
          : [],
    needsInvite: baseline
      ? await trainingRosterNeedsInvite(details[0])
      : !personId,
    ...(personId ? { personId } : {}),
    checkedInAt: new Date().toISOString(),
  };
  if (Buffer.byteLength(JSON.stringify(attendee)) > 180_000)
    return problem(400, "training_invalid_details");
  const saved = await trainingWrite([
    trainingPut({ ...meta, revision: meta.revision + 1 }, meta.revision),
    trainingPut(attendee),
    ...keys.map((key) => trainingPut({ pk: meta.pk, sk: key })),
    ...personChecks,
    ...trainingAttendanceWrites(personId, meta, attendee),
  ]);
  return saved ? jsonResponse(201, { attendee: publicRow(attendee) }) : null;
}

/** @param {Row} meta @param {Record<string, unknown>} body */
async function saveNote(meta, body) {
  const id = String(body.noteId ?? "");
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!uuid.test(id) || !text || text.length > 10_000)
    return problem(400, "training_invalid_note");
  const sk = `LIVE#NOTE#${id}`;
  const current = await trainingGet(meta.pk, sk);
  if (current?.revision !== body.noteRevision)
    return problem(409, "training_conflict");
  const now = new Date().toISOString();
  const next = {
    pk: meta.pk,
    sk,
    id,
    text,
    createdAt: current?.createdAt ?? now,
    updatedAt: now,
    revision: (current?.revision ?? 0) + 1,
  };
  const saved = await trainingWrite([
    trainingPut(next, current?.revision),
    trainingBumpRevision(meta.pk),
  ]);
  return saved
    ? jsonResponse(200, { note: publicRow(next) })
    : problem(409, "training_conflict");
}
