/** An empty list enables every site. Use exact, authenticated site IDs.
 * @param {string} siteId
 */
export function exceptionSiteAllowed(siteId) {
  const ids = (process.env.EXCEPTION_SITE_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return Boolean(siteId) && (!ids.length || ids.includes(siteId));
}

/** @param {string} siteId */
export function exceptionMode(siteId) {
  return exceptionSiteAllowed(siteId)
    ? (process.env.EXCEPTION_MODE ?? "off")
    : "off";
}
