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
 * Reduce a timezone-free HUB date to `YYYY-MM-DDTHH:mm:ss[.SSS]`. The live feed's
 * format is unconfirmed, so accept ISO-shaped values with any fraction and
 * the US `M/D/YYYY h:mm[:ss] AM` shape. Date-only values name no time.
 * @param {string} value
 * @returns {string}
 */
function wallText(value) {
  const text = value.trim();
  const iso = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(\.\d{1,9})?$/.exec(
    text,
  );
  if (iso) return `${iso[1]}T${iso[2]}${(iso[3] || "").slice(0, 4)}`;
  const us =
    /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2})(?::(\d{2}))? ?(AM|PM)?$/i.exec(
      text,
    );
  if (!us) return "";
  const hour = Number(us[4]);
  const half = us[7]?.toUpperCase();
  if (half ? hour < 1 || hour > 12 : hour > 23) return "";
  const hour24 = half ? (hour % 12) + (half === "PM" ? 12 : 0) : hour;
  const two = (/** @type {string | number} */ part) =>
    String(part).padStart(2, "0");
  return `${us[3]}-${two(us[1])}-${two(us[2])}T${two(hour24)}:${us[5]}:${us[6] || "00"}`;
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
  const explicit = parseInstant(value.trim().replace(" ", "T"));
  if (explicit) return explicit;
  const text = wallText(value);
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

/** How closely an echoed date must match the time the app recorded sending it. */
const SENT_TOLERANCE_MS = 2 * 60_000;

/**
 * Parse a date the app itself sent and HUB echoes back. Payloads sent by the
 * old formatter carry UTC wall time, which HUB echoes without an offset. Read
 * such a value as UTC only when that lands on a time the app recorded sending
 * and the Pacific reading does not; otherwise it is Pacific like any HUB date.
 * @param {unknown} value
 * @param {unknown[]} sentAt Instants the app recorded for its own sends.
 * @returns {string}
 */
export function parseSentHubDate(value, sentAt) {
  const pacific = parseHubDate(value);
  if (typeof value !== "string") return pacific;
  const utc = parseInstant(`${wallText(value)}Z`);
  if (!utc) return pacific;
  const times = sentAt
    .map((instant) => Date.parse(parseInstant(instant)))
    .filter(Number.isFinite);
  const sent = (/** @type {string} */ instant) =>
    Boolean(instant) &&
    times.some(
      (time) => Math.abs(time - Date.parse(instant)) <= SENT_TOLERANCE_MS,
    );
  return sent(utc) && !sent(pacific) ? utc : pacific;
}

/**
 * Match the exact saved HUB wall time. A saved payload holds Pacific time, or
 * UTC when the old formatter created it, so an explicitly offset feed value
 * matches when either clock reads the saved text.
 * @param {unknown} value
 * @param {string} saved
 */
export function matchesHubDate(value, saved) {
  if (typeof value !== "string") return false;
  const instant = parseInstant(value.trim().replace(" ", "T"));
  if (instant)
    return (
      hubDateTime(new Date(instant)) === saved ||
      instant.slice(0, 19).replace("T", " ") === saved
    );
  const text = wallText(value);
  return (
    Boolean(parseInstant(`${text}Z`)) &&
    text.slice(0, 19).replace("T", " ") === saved
  );
}

/**
 * HUBWEB's request lookup appends +00:00 to Pacific wall-clock fields,
 * including our own unchanged send times. Scope this fix to lookup display
 * data. Preserve real ISO instants from the simulator and raw note evidence.
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function lookupWallTime(value) {
  return typeof value === "string" ? value.replace(/\+00:00$/, "") : undefined;
}
