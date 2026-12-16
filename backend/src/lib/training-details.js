import { isUsPhoneValid } from "./us-phone.js";

export const trainingRoles = [
  "Site manager",
  "Program manager",
  "Provider manager",
  "Team member",
];

export const trainingCheckInRoles = trainingRoles.filter(
  (role) => role !== "Program manager",
);

/** @param {string} role */
export function requiresTrainingSite(role) {
  return role === "Site manager" || role === "Team member";
}

export const trainingFields = [
  "firstName",
  "lastName",
  "email",
  "phone",
  "phoneExtension",
  "provider",
  "program",
  "siteName",
  "site",
  "role",
];

/** @param {unknown} value */
export function cleanTrainingValue(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

/** @param {unknown} value */
export function normalizeTrainingValue(value) {
  return cleanTrainingValue(value)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
}

const streetTypes = new Map([
  ["street", "st"],
  ["st", "st"],
  ["avenue", "ave"],
  ["ave", "ave"],
  ["road", "rd"],
  ["rd", "rd"],
  ["boulevard", "blvd"],
  ["blvd", "blvd"],
  ["drive", "dr"],
  ["dr", "dr"],
  ["way", "way"],
  ["lane", "ln"],
  ["ln", "ln"],
]);

/** @param {unknown} value */
function siteStreet(value) {
  const line = normalizeTrainingValue(value)
    .split(",")[0]
    .replace(/\./g, "")
    .trim();
  if (!/^\d+\s/.test(line)) return null;
  const words = line.split(" ");
  const type = streetTypes.get(words.at(-1) ?? "");
  return { base: type ? words.slice(0, -1).join(" ") : line, type };
}

/** @param {unknown} left @param {unknown} right */
export function sameTrainingProvider(left, right) {
  const [first, second] = [left, right].map(normalizeTrainingValue);
  if (!first || !second) return false;
  if (first === second) return true;
  const acronym = (/** @type {string} */ name) =>
    name
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .map((word) => word[0])
      .join("");
  return (
    (first.length >= 3 && first === acronym(second)) ||
    (second.length >= 3 && second === acronym(first))
  );
}

/**
 * Prefill only a single active Site in the attendee's Provider.
 * @template {{siteId?: string, name?: string, siteName?: string, providerName?: string}} T
 * @param {T[]} sites
 * @param {{siteId?: string, siteName?: string, site?: string, provider?: string}} details
 */
export function findTrainingSite(sites, details) {
  if (details.siteId)
    return sites.find((site) => site.siteId === details.siteId);
  const name = normalizeTrainingValue(details.siteName);
  const street = siteStreet(details.site || details.siteName);
  const matches = sites.filter((site) => {
    const siteName = site.name ?? site.siteName;
    if (
      !site.siteId ||
      !sameTrainingProvider(details.provider, site.providerName)
    )
      return false;
    const candidate = siteStreet(siteName);
    if (street && candidate) {
      return (
        street.base === candidate.base &&
        (!street.type || !candidate.type || street.type === candidate.type)
      );
    }
    return name && normalizeTrainingValue(siteName) === name;
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/** @param {Record<string, string>} original @param {Record<string, string>} person */
export function matchesTrainingPerson(original, person) {
  if (original.email) return original.email.toLowerCase() === person.email;
  const first = normalizeTrainingValue(original.firstName);
  const last = normalizeTrainingValue(original.lastName);
  return Boolean(
    first &&
      last &&
      first === normalizeTrainingValue(person.firstName) &&
      last === normalizeTrainingValue(person.lastName),
  );
}

/** @param {Record<string,string>} original @param {Record<string,string>} details @param {boolean} linked */
export function trainingAssignmentChanged(original, details, linked) {
  if (original.role !== details.role) return true;
  if (linked && original.siteId) return original.siteId !== details.siteId;
  if (
    linked &&
    !Object.hasOwn(original, "site") &&
    !Object.hasOwn(original, "siteName")
  )
    return false;
  return (
    original.site !== details.site || original.siteName !== details.siteName
  );
}

/** @param {string} email */
export function isTrainingEmailValid(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/** @param {unknown} input */
export function trainingDetails(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const values = /** @type {Record<string, unknown>} */ (input);
  const result = Object.fromEntries(
    trainingFields.map((field) => [field, cleanTrainingValue(values[field])]),
  );
  result.email = result.email.toLowerCase();
  for (const key of ["providerId", "programId", "siteId"]) {
    const id = values[key];
    if (typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,989}$/i.test(id))
      result[key] = id;
  }
  if (
    Object.values(result).some((value) => value.length > 320) ||
    !result.firstName ||
    !result.lastName ||
    !isTrainingEmailValid(result.email) ||
    !isUsPhoneValid(result.phone) ||
    !trainingRoles.includes(result.role)
  )
    return null;
  return result;
}

/** @param {Record<string, string>} details */
export function trainingIdentity(details) {
  return JSON.stringify([
    normalizeTrainingValue(details.firstName),
    normalizeTrainingValue(details.lastName),
    cleanTrainingValue(details.email).toLowerCase(),
  ]);
}

/** @param {{group: number, details: Record<string, string>[] }[]} attendees @param {string} provider @param {number} count @param {number} capacity */
export function trainingGroup(attendees, provider, count, capacity) {
  const groups = Array.from({ length: count }, (_, index) => ({
    number: index + 1,
    size: 0,
    sameProvider: 0,
  }));
  for (const attendee of attendees) {
    const group = groups[attendee.group - 1];
    if (!group) continue;
    group.size++;
    if (
      normalizeTrainingValue(attendee.details[0]?.provider) ===
      normalizeTrainingValue(provider)
    )
      group.sameProvider++;
  }
  return groups
    .filter((group) => group.size < capacity)
    .sort(
      (a, b) =>
        b.sameProvider - a.sameProvider ||
        a.size - b.size ||
        a.number - b.number,
    )[0]?.number;
}
