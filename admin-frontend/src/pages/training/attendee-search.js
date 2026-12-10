import { normalizeTrainingValue } from "../../../../backend/src/lib/training-details.js";

const words = (name) =>
  normalizeTrainingValue(name)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
const nameOf = (details) =>
  [details.firstName, details.lastName].filter(Boolean).join(" ");
const emailOf = (details) =>
  String(details.email ?? "")
    .trim()
    .toLowerCase();

function distance(left, right) {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const next = [i];
    for (let j = 1; j <= right.length; j++) {
      next.push(
        Math.min(
          next[j - 1] + 1,
          previous[j] + 1,
          previous[j - 1] + Number(left[i - 1] !== right[j - 1]),
        ),
      );
    }
    previous = next;
  }
  return previous[right.length];
}

export function possibleRecordMatches(records, name) {
  const normalize = (value) => words(value).join(" ");
  const query = normalize(name);
  if (!query) return [];
  const exact = [];
  const similar = [];
  for (const record of records) {
    const candidate = normalize(record.name);
    if (candidate === query) exact.push(record);
    else if (
      Math.min(query.length, candidate.length) >= 4 &&
      Math.abs(query.length - candidate.length) <= 2 &&
      distance(query, candidate) <= (query.length >= 8 ? 2 : 1)
    )
      similar.push(record);
  }
  return [...exact, ...similar].slice(0, 8);
}

function closeWord(left, right) {
  if (left === right) return true;
  if (
    Math.min(left.length, right.length) < 3 ||
    Math.abs(left.length - right.length) > 1
  )
    return false;
  return distance(left, right) <= 1;
}

function closeName(left, right) {
  const first = words(left);
  const second = words(right);
  return (
    first.length >= 2 &&
    first.length === second.length &&
    first.some((word) => second.includes(word)) &&
    first.every((word, index) => closeWord(word, second[index]))
  );
}

export function attendeeSearch(records, query) {
  const terms = words(query);
  if (!terms.length) return [];
  return records.filter((record) =>
    record.details.some((details) => {
      const fullName = nameOf(details);
      const parts = words(fullName);
      return (
        terms.every((term) => parts.some((part) => part.startsWith(term))) ||
        closeName(query, fullName)
      );
    }),
  );
}

export function possibleAttendeeMatches(records, input) {
  const email = emailOf(input);
  return records
    .map((record) => {
      const emailMatch =
        email && record.details.some((details) => emailOf(details) === email);
      const nameMatch = record.details.some((details) =>
        closeName(nameOf(input), nameOf(details)),
      );
      return { record, rank: emailMatch ? 2 : nameMatch ? 1 : 0 };
    })
    .filter(({ rank }) => rank)
    .sort((left, right) => right.rank - left.rank)
    .slice(0, 5)
    .map(({ record }) => record);
}
