import {
  cleanTrainingValue,
  normalizeTrainingValue,
  isTrainingEmailValid,
  trainingRoles,
} from "../../../../backend/src/lib/training-details.js";

const siteHeaders = [
  "provider",
  "program",
  "site name",
  "site address",
  "site type",
  "department",
];
const contactFields = {
  firstName: "first name",
  lastName: "last name",
  phone: "phone",
  phoneExtension: "extension",
  email: "email",
};

export function cleanImportRoster(rows) {
  const [header = [], ...records] = rows;
  const columns = header.map(normalizeTrainingValue);
  const roles = trainingRoles.slice(0, 3);
  const required = [
    ...siteHeaders,
    ...roles.flatMap((role) =>
      Object.values(contactFields).map(
        (field) => `${role.toLowerCase()} ${field}`,
      ),
    ),
    "program manager department",
  ];
  const missing = required.filter((field) => !columns.includes(field));
  if (missing.length)
    return { error: "training_missing_headers", fields: missing };
  if (
    required.some(
      (field) => columns.indexOf(field) !== columns.lastIndexOf(field),
    )
  )
    return { error: "training_duplicate_headers" };
  if (rows.length > 10_000 || columns.length > 256)
    return { error: "training_roster_limit" };

  const people = new Map();
  for (const row of records) {
    const get = (headerName) =>
      cleanTrainingValue(row[columns.indexOf(headerName)]);
    for (const role of roles) {
      if (role === "Program manager") continue;
      const contact = Object.fromEntries(
        Object.entries(contactFields).map(([key, field]) => [
          key,
          get(`${role.toLowerCase()} ${field}`),
        ]),
      );
      if (!contact.firstName && !contact.lastName && !contact.email) continue;
      const details = {
        ...contact,
        email: contact.email.toLowerCase(),
        role,
        provider: get("provider"),
        program: get("program"),
        siteName: get("site name"),
        site: get("site address"),
      };
      const key = JSON.stringify(
        [
          contact.firstName,
          contact.lastName,
          contact.email || details.provider,
        ].map(normalizeTrainingValue),
      );
      const entry = people.get(key) ?? { id: crypto.randomUUID(), details: [] };
      if (
        !entry.details.some(
          (existing) => JSON.stringify(existing) === JSON.stringify(details),
        )
      )
        entry.details.push(details);
      people.set(key, entry);
    }
  }
  if (!people.size) return { error: "training_empty_roster" };
  if (people.size > 3000) return { error: "training_roster_limit" };
  return { roster: [...people.values()] };
}

export function eventbriteAttendees(rows) {
  const [headers = [], ...records] = rows;
  const columns = headers.map(normalizeTrainingValue);
  const required = ["first name", "last name", "email"];
  const missing = required.filter((header) => !columns.includes(header));
  if (missing.length)
    return { error: "training_missing_headers", fields: missing };
  if (
    required.some(
      (header) => columns.indexOf(header) !== columns.lastIndexOf(header),
    )
  )
    return { error: "training_duplicate_headers" };

  const attendees = records
    .filter((row) => row.some(cleanTrainingValue))
    .map((row) => {
      const get = (header) => cleanTrainingValue(row[columns.indexOf(header)]);
      return {
        firstName: get("first name"),
        lastName: get("last name"),
        email: get("email"),
      };
    });
  if (!attendees.length) return { error: "training_empty_roster" };
  if (attendees.length > 3000) return { error: "training_roster_limit" };
  if (
    attendees.some(
      ({ firstName, lastName, email }) =>
        !firstName ||
        !lastName ||
        firstName.length > 100 ||
        lastName.length > 100 ||
        email.length > 320 ||
        !isTrainingEmailValid(email),
    )
  )
    return { error: "training_eventbrite_invalid_details" };
  return { attendees };
}
