/** Maximum tolerated device clock lead, also used by capture guidance. */
export const FUTURE_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Parse an ISO instant with an explicit offset. Reject calendar rollover and
 * local/date-only values rather than letting the host timezone interpret them.
 * @param {unknown} value
 * @returns {string} Canonical UTC ISO string, or "" for invalid input.
 */
export function parseInstant(value) {
  if (typeof value !== "string") return "";
  const match =
    /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/i.exec(
      value,
    );
  if (
    !match ||
    Number(match[2]) > 23 ||
    Number(match[3]) > 59 ||
    Number(match[4]) > 59
  )
    return "";
  const day = new Date(`${match[1]}T00:00:00Z`);
  // Analyzer and .NET clocks emit up to nanoseconds; keep milliseconds.
  const instant = new Date(
    `${match[1]}T${match[2]}:${match[3]}:${match[4]}${(match[5] || "").slice(0, 4)}${match[6]}`,
  );
  if (
    !Number.isFinite(day.getTime()) ||
    day.toISOString().slice(0, 10) !== match[1] ||
    !Number.isFinite(instant.getTime())
  )
    return "";
  const iso = instant.toISOString();
  // An offset can carry year 0000 or 9999 over the edge, where the ISO form
  // grows a sign and two digits and no longer sorts or parses as an instant.
  return iso.length === 24 ? iso : "";
}

/**
 * Validate a client event time. An omitted field falls back to receipt time.
 * No age limit: offline queues can legitimately arrive much later. A time
 * beyond the tolerated clock lead becomes receipt time: the device resends
 * its saved value on every retry, so a rejection would strand the work.
 * @param {unknown} value
 * @param {Date} [now]
 * @returns {string}
 */
export function eventTimestamp(value, now = new Date()) {
  if (value === undefined) return now.toISOString();
  const instant = parseInstant(value);
  if (!instant) throw new RangeError("invalid_event_timestamp");
  return Date.parse(instant) > now.getTime() + FUTURE_CLOCK_SKEW_MS
    ? now.toISOString()
    : instant;
}
