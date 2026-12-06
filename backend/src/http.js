/**
 * @param {number} statusCode
 * @param {unknown} body
 * @returns {import("aws-lambda").APIGatewayProxyResult}
 */
export function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
    body: JSON.stringify(body),
  };
}

/**
 * Parse a proxy event's JSON body, transparently decoding base64. Returns
 * `undefined` for an empty body and throws `SyntaxError` on malformed JSON
 * (callers map that to a 400).
 * @param {{ body?: string | null, isBase64Encoded?: boolean }} event
 * @returns {unknown}
 */
export function readJsonBody(event) {
  if (!event.body) return undefined;
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, "base64").toString("utf8")
    : event.body;
  return JSON.parse(raw);
}

/**
 * A positive integer page size from a query-string value, or `undefined` when
 * absent or unusable (callers then apply their own default or no limit).
 * @param {string | undefined} raw
 * @returns {number | undefined}
 */
export function parseLimit(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/**
 * Send each policy translation map once. Large batches can share one rule's
 * copy across dozens of rows, including copies inside question objects.
 * @param {number} statusCode
 * @param {Record<string, unknown>} body
 */
export function policyJsonResponse(statusCode, body) {
  const texts = new Map();
  /** @type {unknown[]} */
  const translations = [];
  const records = JSON.stringify(body, (key, value) => {
    if (key !== "policyTranslations" || !value) return value;
    const identity = JSON.stringify(value);
    if (!texts.has(identity)) {
      texts.set(identity, translations.length);
      translations.push(value);
    }
    return texts.get(identity);
  });
  const response = jsonResponse(statusCode, null);
  response.body = translations.length
    ? `${records.slice(0, -1)},"policyTextDictionary":${JSON.stringify(translations)}}`
    : records;
  return response;
}
