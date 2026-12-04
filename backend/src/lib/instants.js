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
    /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/i.exec(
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
  const instant = new Date(value);
  if (
    !Number.isFinite(day.getTime()) ||
    day.toISOString().slice(0, 10) !== match[1] ||
    !Number.isFinite(instant.getTime())
  )
    return "";
  return instant.toISOString();
}

/**
 * Validate a client event time. Only an omitted field falls back to receipt
 * time. No age limit: offline queues can legitimately arrive much later.
 * @param {unknown} value
 * @param {Date} [now]
 * @returns {string}
 */
export function eventTimestamp(value, now = new Date()) {
  if (value === undefined) return now.toISOString();
  const instant = parseInstant(value);
  if (!instant || Date.parse(instant) > now.getTime() + FUTURE_CLOCK_SKEW_MS)
    throw new RangeError("invalid_event_timestamp");
  return instant;
}
