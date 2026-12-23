export const ADMIN_GROUPS = Object.freeze({
  manager: "compliance-manager",
  supervisor: "compliance-supervisor",
  legacyManager: "central-admin",
});

const SUPERVISOR_CAPABILITIES = Object.freeze({
  manageAdminUsers: true,
  createEntities: true,
  deactivateEntities: true,
  changeLeadProgram: true,
  manageSiteManagers: true,
  manageProviderManagers: true,
  runImports: true,
  viewInsights: true,
});
const NO_CAPABILITIES = Object.freeze({
  manageAdminUsers: false,
  createEntities: false,
  deactivateEntities: false,
  changeLeadProgram: false,
  manageSiteManagers: false,
  manageProviderManagers: false,
  runImports: false,
  viewInsights: false,
});
// Provider Manager administration spans the Provider’s active Sites.
const MANAGER_CAPABILITIES = Object.freeze({
  ...NO_CAPABILITIES,
  manageProviderManagers: true,
  viewInsights: true,
});

/** @param {import("aws-lambda").APIGatewayProxyEventV2} event */
export function adminPrincipal(event) {
  const claims = /** @type {Record<string, any>} */ (
    /** @type {any} */ (event.requestContext)?.authorizer?.jwt?.claims ??
      /** @type {any} */ (event.requestContext)?.authorizer ??
      {}
  );
  const groups = parseGroups(
    claims["cognito:groups"] ?? claims["claims.cognito:groups"] ?? "",
  );
  const supervisor = groups.includes(ADMIN_GROUPS.supervisor);
  const manager =
    supervisor ||
    groups.includes(ADMIN_GROUPS.manager) ||
    groups.includes(ADMIN_GROUPS.legacyManager);
  return {
    authenticated: manager,
    role: supervisor
      ? ADMIN_GROUPS.supervisor
      : manager
        ? ADMIN_GROUPS.manager
        : "",
    groups,
    subject: String(claims.sub ?? ""),
    username: String(claims["cognito:username"] ?? claims.username ?? ""),
    email: String(claims.email ?? "")
      .trim()
      .toLocaleLowerCase("en-US"),
    emailVerified:
      claims.email_verified === undefined
        ? undefined
        : claims.email_verified === true || claims.email_verified === "true",
    firstName: String(claims.given_name ?? "").trim(),
    lastName: String(claims.family_name ?? "").trim(),
    phone: String(claims.phone_number ?? "").trim(),
    department: String(claims["custom:department"] ?? "").trim(),
    capabilities: supervisor
      ? SUPERVISOR_CAPABILITIES
      : manager
        ? MANAGER_CAPABILITIES
        : NO_CAPABILITIES,
  };
}

/** @param {unknown} raw */
function parseGroups(raw) {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== "string") return [];
  const value = raw.trim();
  if (!value) return [];
  if (value.startsWith("[") && value.endsWith("]")) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // HTTP API JWT authorizers can stringify arrays as [group1 group2].
      // Accept that representation as well as comma-delimited lists, while
      // keeping malformed quoted JSON from becoming recognized membership.
      if (/["'[\]]/.test(value.slice(1, -1))) return [];
      return value
        .slice(1, -1)
        .split(/[,\s]+/)
        .map((group) => group.trim())
        .filter(Boolean);
    }
  }
  return value
    .split(",")
    .map((group) => group.trim())
    .filter(Boolean);
}

/**
 * @param {import("aws-lambda").APIGatewayProxyEventV2} event
 * @returns {boolean}
 */
export function isCentralAdmin(event) {
  return adminPrincipal(event).authenticated;
}

/** @param {import("aws-lambda").APIGatewayProxyEventV2} event */
export function isComplianceSupervisor(event) {
  return adminPrincipal(event).role === ADMIN_GROUPS.supervisor;
}
