import { createHash } from "node:crypto";
import { parseHubDate, parseSentHubDate } from "./sf311-dates.js";
import { parseInstant } from "../lib/instants.js";
/** @type {Record<string, string>} */
// Display text in this module is also exported for the frontend's translation
// catalog generator (frontend/scripts/i18n-rulebook.mjs); the API keeps sending
// the English, and the UI looks it up by text.
export const STATUS_NAMES = {
  1: "New",
  2: "Accepted",
  3: "Prioritized",
  4: "Closed",
  5: "In progress",
  6: "On hold",
  7: "Scheduled",
  8: "Deferred",
  9: "Open",
  10: "Sent",
};

/** @type {Record<string, string>} */
export const PRIORITY_NAMES = {
  0: "Very High",
  1: "High",
  2: "Medium/High",
  3: "Medium",
  4: "Low",
  5: "Very Low",
};

/** @type {Record<string, string>} */
export const CLOSED_REASONS = {
  1: "Resolved",
  2: "Duplicate",
  3: "Cancelled",
  4: "Transferred",
  5: "Resolved - Multiagency",
  6: "Unable to Locate",
  7: "Insufficient Information",
  8: "Field Work Completed",
  9: "No Merit",
};

/**
 * Timeline event titles, keyed by event kind. "{value}" is filled with the
 * agency / priority / status / ticket number named by the update. Events carry
 * `kind` and `value` next to the filled-in English `title` so the frontend
 * can render the sentence in another language.
 */
export const EVENT_TITLES = Object.freeze({
  submitted: "Ticket submitted",
  agencyAssigned: "Ticket assigned to a new agency: {value}",
  priorityUpdated: "Priority on this ticket was updated to {value}",
  statusChanged: "Ticket status changed to {value}",
  agencyUpdate: "Agency update",
  workCompleted: "Work has been completed on this ticket",
  detailsUpdated: "Problem details have been updated",
  accepted: "The ticket was accepted for action",
  resolved: "The ticket was resolved",
  linked: "Another ticket was linked to this, #{value}",
  agencyReviewing: "{value} has received this ticket and is reviewing",
});
export const EVENT_DESCRIPTIONS = Object.freeze({
  agencySaid: "Agency said: {value}",
});
export const STATUS_DETAILS = { responseOverdue: "response overdue" };
/**
 * Function replacer so a literal "$&" or "$'" in feed text is inserted as-is.
 * @param {string} template @param {string} value
 */
const fill = (template, value) => template.replace("{value}", () => value);

/** @type {Record<string, string>} */
export const AGENCY_NAMES = {
  1: "Department of Public Works (DPW)",
  2: "Department of Public Works (DPW)",
  3: "Department of Public Works (DPW)",
  4: "San Francisco Public Utilities Commission (SFPUC)",
  5: "San Francisco Public Utilities Commission (SFPUC)",
  6: "San Francisco Public Utilities Commission (SFPUC)",
  7: "San Francisco Public Utilities Commission (SFPUC)",
  8: "San Francisco Public Utilities Commission (SFPUC)",
  9: "San Francisco Public Utilities Commission (SFPUC)",
  10: "San Francisco Municipal Transportation Agency (SFMTA)",
  11: "San Francisco Municipal Transportation Agency (SFMTA)",
  12: "San Francisco Municipal Transportation Agency (SFMTA)",
  13: "San Francisco Municipal Transportation Agency (SFMTA)",
  14: "Department of Public Works (DPW)",
  15: "SF311 Customer Service Center",
  16: "Department of Public Works (DPW)",
  17: "San Francisco Public Utilities Commission (SFPUC)",
  18: "San Francisco Municipal Transportation Agency (SFMTA)",
  19: "Department of Public Works (DPW)",
  20: "Department of Public Works (DPW)",
  21: "Recology San Francisco",
  22: "Recology San Francisco",
  23: "Recology San Francisco",
  24: "Recology San Francisco",
  25: "Department of Technology (DT)",
  26: "SF311 Customer Service Center",
  27: "Pacific Gas & Electric (PG&E)",
  28: "San Francisco Public Utilities Commission (SFPUC)",
  29: "San Francisco Public Utilities Commission (SFPUC)",
  30: "Department of Public Health (DPH)",
  31: "San Francisco Police Department (SFPD)",
  32: "United States Postal Service (USPS)",
  33: "Mayor's Office of Neighborhood Services (MONS)",
  34: "Office of the City Administrator",
  35: "Department of Public Works (DPW)",
  36: "AT&T",
  37: "San Francisco Municipal Transportation Agency (SFMTA)",
  38: "San Francisco Municipal Transportation Agency (SFMTA)",
  39: "San Francisco Municipal Transportation Agency (SFMTA)",
  40: "San Francisco Municipal Transportation Agency (SFMTA)",
  41: "San Francisco Municipal Transportation Agency (SFMTA)",
  42: "SF311 Customer Service Center",
  43: "Recreation and Park Department (RPD)",
  44: "Recreation and Park Department (RPD)",
  45: "Office of the City Administrator",
  46: "Department of Public Works (DPW)",
  47: "Department of Public Works (DPW)",
  48: "Department of Public Works (DPW)",
  49: "Department of Public Works (DPW)",
  50: "Department of Emergency Management (DEM)",
  51: "Department of Public Health (DPH)",
  52: "Mayor's Office on Disability (MOD)",
  53: "San Francisco Planning Department",
  54: "San Francisco Fire Department (SFFD)",
  55: "San Francisco Municipal Transportation Agency (SFMTA)",
  56: "Human Services Agency (HSA)",
  57: "Shared Spaces Program",
  58: "Department of Public Health (DPH)",
  59: "Department of Public Works (DPW)",
  60: "Unknown agency",
  61: "Tenderloin Community Benefit District",
  62: "Department of Emergency Management (DEM)",
  63: "SoMa West Community Benefit District",
  64: "Downtown SF Partnership",
  65: "The East Cut Community Benefit District",
  66: "Fisherman's Wharf Community Benefit District",
  67: "Japantown Community Benefit District",
  68: "Yerba Buena Community Benefit District",
  69: "Unknown agency",
  70: "Unknown agency",
  71: "Department of Public Works (DPW)",
  72: "Department of Public Works (DPW)",
  73: "San Francisco Public Utilities Commission (SFPUC)",
  74: "San Francisco Public Utilities Commission (SFPUC)",
  76: "Department of Homelessness and Supportive Housing (HSH)",
};

/** @param {unknown} value */
const clean = (value) => (value == null ? "" : String(value).trim());
/** @param {Record<string, unknown>} record @param {...string} keys */
const first = (record, ...keys) =>
  keys.map((key) => clean(record[key])).find(Boolean) || "";
/** @param {unknown} code */
const agencyName = (code) => AGENCY_NAMES[clean(code)] || "";

/**
 * @param {Record<string, unknown>} row
 * @returns {string}
 */
function requestNumber(row) {
  return first(
    row,
    "SRNum",
    "SRnum",
    "ServiceRequestNumber",
    "service_request_id",
  );
}

/**
 * @param {unknown} body
 * @param {string} wanted
 * @param {{nested: boolean}} options Whether to also search inside identified requests.
 * @returns {Record<string, unknown>[]}
 */
function matchingRequests(body, wanted, { nested }) {
  const stack = [body];
  /** @type {Record<string, unknown>[]} */
  const matches = [];
  while (stack.length) {
    const value = stack.pop();
    if (Array.isArray(value)) {
      stack.push(...value);
      continue;
    }
    if (!value || typeof value !== "object") continue;
    const record = /** @type {Record<string, unknown>} */ (value);
    const candidate = requestNumber(record);
    if (candidate === wanted) matches.push(record);
    if (!candidate || nested) stack.push(...Object.values(record));
  }
  return matches;
}

/**
 * Locate service-request-shaped records without exposing the upstream schema.
 * @param {unknown} body
 * @param {string} srNum
 * @returns {Record<string, unknown> | null}
 */
export function findServiceRequest(body, srNum) {
  const matches = matchingRequests(body, clean(srNum), { nested: true });
  if (!matches.length) return null;
  const base =
    matches.find((record) => requestUpdates(record).length) ?? matches[0];
  if (requestUpdates(base).length || matches.length === 1) return base;
  return { ...base, Updates: matches };
}

/**
 * A feed can split one ticket's updates across rows or return flat updates.
 * An update inherits its containing request's number and cannot contradict it.
 * @param {unknown} body
 * @param {string} srNum
 * @returns {Generator<Record<string, unknown>>}
 * @yields {Record<string, unknown>} An update for this ticket.
 */
export function* updatesForRequest(body, srNum) {
  const wanted = clean(srNum);
  if (!wanted) return;
  for (const row of matchingRequests(body, wanted, { nested: false })) {
    for (const item of requestUpdates(row, [row])) {
      if (!item || typeof item !== "object") continue;
      const update = /** @type {Record<string, unknown>} */ (item);
      const number = requestNumber(update);
      if (!number || number === wanted) yield update;
    }
  }
}

/** @param {...unknown} values */
function validDate(...values) {
  for (const value of values) {
    const instant = parseHubDate(value);
    if (instant) return instant;
  }
  return "";
}

/** @param {Record<string, unknown>} update */
function updateEvent(update) {
  const type = first(update, "UpdateType", "update_type");
  const numeric = first(update, "NumericSubType", "numeric_sub_type");
  const text = first(update, "TextSubType", "text_sub_type");
  const notes = first(update, "Notes", "notes");
  const agency =
    agencyName(numeric) || agencyName(first(update, "SendingAgency"));
  /** @type {keyof typeof EVENT_TITLES | ""} */
  let kind = "";
  let value = "";
  let description = "";
  /** @type {Record<string, string>} */
  const extra = {};
  if (type === "1" && agency) {
    kind = "agencyAssigned";
    value = agency;
  } else if (type === "2" && PRIORITY_NAMES[numeric]) {
    kind = "priorityUpdated";
    value = PRIORITY_NAMES[numeric];
  } else if (type === "3" && STATUS_NAMES[numeric]) {
    kind = "statusChanged";
    value = STATUS_NAMES[numeric];
  } else if (type === "5") {
    kind = "agencyUpdate";
    description = notes || text;
  } else if (type === "6") kind = "workCompleted";
  else if (type === "9") {
    kind = "detailsUpdated";
    description = notes;
  } else if (type === "10") kind = "accepted";
  else if (type === "11") {
    kind = "resolved";
    if (CLOSED_REASONS[numeric]) extra.closureReason = CLOSED_REASONS[numeric];
    if (notes) extra.notes = notes;
    description = [
      CLOSED_REASONS[numeric]
        ? fill(EVENT_DESCRIPTIONS.agencySaid, CLOSED_REASONS[numeric])
        : "",
      notes,
    ]
      .filter(Boolean)
      .join("\n");
  } else if (type === "12" && text) {
    kind = "linked";
    value = text;
  } else if (type === "14" && agency) {
    kind = "agencyReviewing";
    value = agency;
  }
  if (!kind) return null;
  const title = fill(EVENT_TITLES[kind], value);
  const occurredAt = validDate(
    update.EffectiveDate,
    update.ToHubDate,
    update.ToAgencyDate,
  );
  if (!occurredAt && kind !== "resolved") return null;
  return {
    kind: /** @type {keyof typeof EVENT_TITLES} */ (kind),
    ...(value ? { value } : {}),
    title,
    occurredAt,
    ...(description ? { description } : {}),
    ...extra,
  };
}

/**
 * @param {Record<string, unknown>} record
 * @param {unknown[]} [fallback] Used only for rows without an updates array.
 * @returns {unknown[]}
 */
function requestUpdates(record, fallback = []) {
  const candidates = [
    record.Updates,
    record.updates,
    record.Update,
    record.StatusUpdates,
  ];
  for (const value of candidates) if (Array.isArray(value)) return value;
  return fallback;
}

/** @param {Record<string, unknown>} update */
function updateDate(update) {
  return validDate(update.EffectiveDate, update.ToHubDate, update.ToAgencyDate);
}

/**
 * Resolve the latest HUB status-affecting update. A ClosedReason update closes
 * the request even when the upstream summary record still carries a stale
 * active status.
 * @param {Record<string, unknown>} record
 */
function latestStatusCode(record) {
  const candidates = requestUpdates(record)
    .flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const update = /** @type {Record<string, unknown>} */ (item);
      const type = first(update, "UpdateType", "update_type");
      const numeric = first(update, "NumericSubType", "numeric_sub_type");
      const code = type === "11" ? "4" : type === "3" ? numeric : "";
      const occurredAt = updateDate(update);
      return code && STATUS_NAMES[code] && occurredAt
        ? [{ code, occurredAt }]
        : [];
    })
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  return candidates[0]?.code || "";
}

/**
 * Return a conservative closure state for retry reconciliation. Unknown is
 * intentionally distinct from open: a missing or unfamiliar HUB record must
 * not trigger a potentially duplicate non-idempotent close request.
 * @param {unknown} body
 * @param {string} srNum
 * @returns {"closed" | "open" | "unknown"}
 */
export function serviceRequestClosureState(body, srNum) {
  const record = findServiceRequest(body, srNum);
  if (!record) return "unknown";
  const statusCode = latestStatusCode(record);
  if (statusCode === "4") return "closed";
  if (statusCode && STATUS_NAMES[statusCode]) return "open";
  const closedReason = first(
    record,
    "ClosedReason",
    "ClosedReasonCode",
    "closed_reason",
  );
  if (closedReason) return "closed";
  const summaryStatus = first(record, "Status", "StatusCode", "status");
  if (summaryStatus === "4") return "closed";
  return summaryStatus && STATUS_NAMES[summaryStatus] ? "open" : "unknown";
}

/**
 * Read the observed HUB closure reason, preferring the latest closure update
 * over a potentially stale summary. An absent reason stays unspecified.
 * @param {unknown} body
 * @param {string} srNum
 * @returns {string}
 */
export function serviceRequestClosureReason(body, srNum) {
  const record = findServiceRequest(body, srNum);
  if (!record) return "";
  const updates = requestUpdates(record)
    .filter((item) => item && typeof item === "object")
    .map((item) => /** @type {Record<string, unknown>} */ (item))
    .filter((update) => first(update, "UpdateType", "update_type") === "11")
    .sort((a, b) => updateDate(b).localeCompare(updateDate(a)));
  if (updates.length) {
    return first(updates[0], "NumericSubType", "numeric_sub_type");
  }
  return first(record, "ClosedReason", "ClosedReasonCode", "closed_reason");
}

/** Normalize a HUB record into the app's stable, PII-free ticket-detail contract. */
/** @param {{record: Record<string, unknown>, task: Record<string, any>, srNum: string, now?: Date}} params */
export function normalizeSf311Detail({
  record,
  task,
  srNum,
  now = new Date(),
}) {
  const closedReasonUpdate = requestUpdates(record)
    .filter(
      (item) =>
        item &&
        typeof item === "object" &&
        first(
          /** @type {Record<string, unknown>} */ (item),
          "UpdateType",
          "update_type",
        ) === "11",
    )
    .sort((a, b) =>
      updateDate(/** @type {Record<string, unknown>} */ (b)).localeCompare(
        updateDate(/** @type {Record<string, unknown>} */ (a)),
      ),
    )[0];
  const closedReasonCode =
    first(record, "ClosedReason", "ClosedReasonCode", "closed_reason") ||
    (closedReasonUpdate && typeof closedReasonUpdate === "object"
      ? first(
          /** @type {Record<string, unknown>} */ (closedReasonUpdate),
          "NumericSubType",
          "numeric_sub_type",
        )
      : "");
  const recordStatusCode = first(record, "Status", "StatusCode", "status");
  const eventStatusCode = latestStatusCode(record);
  const statusCode =
    eventStatusCode ||
    (closedReasonCode ? "4" : "") ||
    (STATUS_NAMES[recordStatusCode] ? recordStatusCode : "9");
  const status = STATUS_NAMES[statusCode] || "Open";
  const submittedAt =
    parseSentHubDate(record.SourceAgencyReceiveDate, [
      task.createdAt,
      task.deliberate311AcceptedAt,
      ...(Array.isArray(task.appActionResults)
        ? task.appActionResults
        : []
      ).map((result) => result?.recordedAt),
    ]) ||
    validDate(record.ToHubDate) ||
    parseInstant(task.createdAt);
  const maxHours = Number(task.maxAcceptableResponseHours);
  const expectedResponseAt =
    maxHours > 0 && submittedAt
      ? new Date(Date.parse(submittedAt) + maxHours * 3_600_000).toISOString()
      : "";
  const overdue =
    status !== "Closed" &&
    expectedResponseAt &&
    now.getTime() > Date.parse(expectedResponseAt);
  const events = requestUpdates(record)
    .map((item) =>
      item && typeof item === "object"
        ? updateEvent(/** @type {Record<string, unknown>} */ (item))
        : null,
    )
    .filter((item) => item !== null);
  // A summary-only closure has no trustworthy occurrence time. Keep it undated.
  if (
    status === "Closed" &&
    !events.some(
      (event) =>
        event.kind === "resolved" ||
        (event.kind === "statusChanged" && event.value === "Closed"),
    )
  ) {
    events.push({
      kind: "resolved",
      title: EVENT_TITLES.resolved,
      occurredAt: "",
    });
  }
  if (submittedAt)
    events.push({
      kind: "submitted",
      title: EVENT_TITLES.submitted,
      occurredAt: submittedAt,
    });
  events.sort((a, b) =>
    String(b.occurredAt).localeCompare(String(a.occurredAt)),
  );
  const agencyCode = first(
    record,
    "ResponsibleAgency",
    "AssignedAgency",
    "responsible_agency",
  );
  const location =
    first(record, "LocationDescription", "Address", "address") ||
    task.georeferencedAddress ||
    task.address ||
    task.evidence?.placeName ||
    "";
  const relevantDate = events[0]?.occurredAt || submittedAt;
  const closureReason = CLOSED_REASONS[closedReasonCode] || "";
  const statusDetail =
    status === "Closed" && closureReason
      ? closureReason.toLocaleLowerCase()
      : overdue
        ? STATUS_DETAILS.responseOverdue
        : "";
  return {
    requestNumber: clean(srNum),
    status,
    responseOverdue: Boolean(overdue),
    ...(statusDetail ? { statusDetail } : {}),
    ...(closedReasonCode ? { closedReason: closedReasonCode } : {}),
    ...(closureReason ? { closureReason } : {}),
    ...(location ? { location } : {}),
    problemType:
      task.userFriendlyLabel || task.category || task.analyzerCategory || "",
    ...(task.guidance ? { guidance: task.guidance } : {}),
    ...(agencyName(agencyCode)
      ? { assignedAgency: agencyName(agencyCode) }
      : {}),
    ...(submittedAt
      ? {
          submittedAt,
          ageHours: Math.max(
            0,
            Math.floor((now.getTime() - Date.parse(submittedAt)) / 3_600_000),
          ),
        }
      : {}),
    ...(relevantDate ? { relevantDate } : {}),
    ...(expectedResponseAt ? { expectedResponseAt } : {}),
    events,
    refreshedAt: now.toISOString(),
  };
}

/** Match only positive City evidence for the exact media URL sent previously.
 * Missing updates are not proof that an attachment was rejected.
 * @param {unknown} body @param {string} srNum @param {string} urlHash
 */
export function hasServiceRequestAttachment(body, srNum, urlHash) {
  const record = findServiceRequest(body, srNum);
  return (
    !!record &&
    requestUpdates(record).some((value) => {
      if (!value || typeof value !== "object") return false;
      const update = /** @type {Record<string, unknown>} */ (value);
      const url = first(update, "TextSubType", "text_sub_type");
      return (
        first(update, "UpdateType", "update_type") === "8" &&
        !!url &&
        createHash("sha256").update(url).digest("hex") === urlHash
      );
    })
  );
}
