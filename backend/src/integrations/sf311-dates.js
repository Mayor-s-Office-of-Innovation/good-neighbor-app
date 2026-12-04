import { PACIFIC_TIME_ZONE } from "../lib/pacific-dates.js";
import { parseInstant } from "../lib/instants.js";

const parts = new Intl.DateTimeFormat("en-CA", {
  timeZone: PACIFIC_TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** HUB wall-clock fields use Pacific time, without an offset or milliseconds.
 * @param {Date} date
 */
export function hubDateTime(date) {
  const p = Object.fromEntries(
    parts.formatToParts(date).map(({ type, value }) => [type, value]),
  );
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/**
 * HUB dates can be Pacific wall time or an explicitly offset ISO instant.
 * A skipped or repeated local hour has no unique instant; leave it undated so
 * callers can use another dated field rather than invent an occurrence time.
 * @param {unknown} value
 * @returns {string}
 */
export function parseHubDate(value) {
  if (typeof value !== "string") return "";
  const text = value.trim().replace(" ", "T");
  const explicit = parseInstant(text);
  if (explicit) return explicit;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/.test(text))
    return "";
  const wall = parseInstant(`${text}Z`);
  if (!wall) return "";
  // Current HUB dates are PST or PDT. Validate each candidate against IANA
  // timezone data; don't silently pick one occurrence of a repeated hour.
  const candidates = [7, 8]
    .map((offset) => new Date(Date.parse(wall) + offset * 3_600_000))
    .filter(
      (date) => hubDateTime(date) === text.slice(0, 19).replace("T", " "),
    );
  return candidates.length === 1 ? candidates[0].toISOString() : "";
}

/** Match the exact saved HUB wall time, including legacy UTC-shaped payloads.
 * Explicitly offset feed timestamps are converted to their Pacific clock.
 * @param {unknown} value
 * @param {string} saved
 */
export function matchesHubDate(value, saved) {
  if (typeof value !== "string") return false;
  const text = value.trim().replace(" ", "T");
  const instant = parseInstant(text);
  if (instant) return hubDateTime(new Date(instant)) === saved;
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/.test(text) &&
    Boolean(parseInstant(`${text}Z`)) &&
    text.slice(0, 19).replace("T", " ") === saved
  );
}
