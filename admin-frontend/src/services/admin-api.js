import { connectionFetch } from "../../../frontend/src/services/backend-health.js";
import { parseRetryAfter } from "../../../frontend/src/lib/retry-after.js";
import { createReadRequests } from "./read-requests.js";
import { localRoleHeaders } from "../local-role.js";
import { getFreshAdminToken, startAdminLogin } from "./admin-auth.js";
import { signInReturnPath } from "../pages/insights/insights-routes.js";
import { getAdminConfig } from "../config.js";
import { appMessageError } from "../admin-error-messages.js";

const reads = createReadRequests();
let loginRedirect = null;

function redirectToLogin() {
  if (!loginRedirect) {
    // An expired session is the usual way back to sign-in, so it returns to the Insights page too.
    loginRedirect = startAdminLogin(
      signInReturnPath(location.pathname + location.search),
    )
      // Navigation replaces this page. Keep its operations pending so their
      // success/error handlers cannot render a banner or toast during redirect.
      .then(() => new Promise(() => {}))
      .catch((error) => {
        loginRedirect = null;
        throw error;
      });
  }
  return loginRedirect;
}

/**
 * @param {string} path
 * @param {RequestInit} [init]
 */
async function authenticatedFetch(path, init = {}) {
  const config = getAdminConfig();
  if (loginRedirect) return loginRedirect;
  const token = await getFreshAdminToken();
  if (!config.localDebugAdmin && !token) return redirectToLogin();
  const timeout = AbortSignal.timeout(
    init.method && init.method !== "GET" ? 120000 : 60000,
  );
  const signal = init.signal
    ? AbortSignal.any([init.signal, timeout])
    : timeout;
  const res = await connectionFetch(
    `${config.apiBase}${path}`,
    {
      ...init,
      signal,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...localRoleHeaders(config),
        ...(init.headers || {}),
      },
    },
    { httpRejectionsAreReachable: true },
  );
  if (!config.localDebugAdmin && res.status === 401) return redirectToLogin();
  return res;
}

/** @param {string} path @param {RequestInit} [init] */
function adminFetch(path, init = {}) {
  const read = !init.method || init.method === "GET";
  if (!read) reads.invalidate();
  const request = () =>
    parseAdminResponse(path, init).catch(async (error) => {
      if (error.name === "TimeoutError") {
        const { t } = await import("../../../frontend/src/i18n/i18n.js");
        const timeout = appMessageError(t("admin.errors.requestTimeout"));
        // The message is a sentence; pages that word their own read the code.
        /** @type {any} */ (timeout).code = "request_timeout";
        throw timeout;
      }
      throw error;
    });
  if (!read) return request().finally(() => reads.invalidate());
  if (init.signal || init.cache === "no-store") return request();
  const config = getAdminConfig();
  const identity =
    localStorage.getItem("good-neighbor-admin-session") ||
    JSON.stringify(localRoleHeaders(config));
  return reads.run(`${config.apiBase}:${identity}:${path}`, request);
}

async function parseAdminResponse(path, init) {
  const res = await authenticatedFetch(path, init);
  const body = await res.json().catch((error) => {
    if (["AbortError", "TimeoutError"].includes(error.name)) throw error;
    return {};
  });
  if (!res.ok) {
    const fallback =
      res.status === 413
        ? "request_too_large"
        : res.status === 403
          ? "request_blocked"
          : "admin_request_failed";
    const err = new Error(body?.error || fallback);
    /** @type {any} */ (err).status = res.status;
    /** @type {any} */ (err).retryAfterMs = parseRetryAfter(
      res.headers?.get?.("retry-after"),
    );
    // Some routes (analytics) explain the failure; surface it for the UI.
    if (typeof body?.message === "string") {
      /** @type {any} */ (err).detail = body.message;
    }
    if (body?.report) /** @type {any} */ (err).report = body.report;
    if (
      body?.error === "training_roster_person_ambiguous" &&
      Array.isArray(body.candidates)
    )
      /** @type {any} */ (err).candidates = body.candidates;
    throw err;
  }
  return body;
}

export const adminApi = {
  /** @param {string} question @param {string} locale @param {AbortSignal} signal */
  askDashboardHelp: (question, locale, signal) =>
    parseAdminResponse("/admin/v1/support", {
      method: "POST",
      body: JSON.stringify({ question, locale }),
      signal,
    }),
  getSystemControls: () => adminFetch("/admin/v1/system-controls"),
  updateSystemControls: (body) =>
    adminFetch("/admin/v1/system-controls", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  getPolicyDraft: () =>
    adminFetch("/admin/v1/policy/draft", { cache: "no-store" }),
  deletePolicyDraft: (revision) =>
    adminFetch("/admin/v1/policy/draft", {
      method: "DELETE",
      body: JSON.stringify({ revision }),
    }),
  startPolicyDraft: () =>
    adminFetch("/admin/v1/policy/draft/start", { method: "POST" }),
  reviewPolicyTranslations: (revision) =>
    adminFetch("/admin/v1/policy/draft/review-translations", {
      method: "POST",
      body: JSON.stringify({ revision }),
    }),
  validateSavedPolicy: (revision) =>
    adminFetch("/admin/v1/policy/validate", {
      method: "POST",
      body: JSON.stringify({ revision }),
    }),
  savePolicyDraft: (document, revision) =>
    adminFetch("/admin/v1/policy/draft", {
      method: "PUT",
      body: JSON.stringify({ document, revision }),
    }),
  validatePolicy: (document, translations = false) =>
    adminFetch("/admin/v1/policy/validate", {
      method: "POST",
      body: JSON.stringify({ document, translations }),
    }),
  suggestPolicyTranslations: (locale, texts) =>
    adminFetch("/admin/v1/policy/translations", {
      method: "POST",
      body: JSON.stringify({ locale, texts }),
    }),
  previewPolicy: (document, scenario) =>
    adminFetch("/admin/v1/policy/preview", {
      method: "POST",
      body: JSON.stringify({ document, scenario }),
    }),
  importPolicy: (categoriesCsv, rulesCsv) =>
    adminFetch("/admin/v1/policy/import", {
      method: "POST",
      body: JSON.stringify({ categoriesCsv, rulesCsv }),
    }),
  createPolicyRelease: (revision, reason) =>
    adminFetch("/admin/v1/policy/releases", {
      method: "POST",
      body: JSON.stringify({ revision, reason }),
    }),
  listPolicyReleases: (cursor = "") =>
    adminFetch(
      `/admin/v1/policy/releases${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
      { cache: "no-store" },
    ),
  resetPolicyDraft: (revision, activeRevision) =>
    adminFetch("/admin/v1/policy/draft/reset", {
      method: "POST",
      body: JSON.stringify({ revision, activeRevision }),
    }),
  changeActivePolicy: (action, releaseId, revision) =>
    adminFetch(`/admin/v1/policy/${action}`, {
      method: "POST",
      body: JSON.stringify({ releaseId, revision }),
    }),
  getPolicyRelease: (id) =>
    adminFetch(`/admin/v1/policy/releases/${encodeURIComponent(id)}`, {
      cache: "no-store",
    }),
  getSystemStatus: (signal) =>
    adminFetch("/admin/v1/system-status", { signal }),
  recover311: (body, signal) =>
    adminFetch("/admin/v1/system-status/recovery", {
      signal,
      method: "POST",
      body: JSON.stringify(body),
    }),
  get311RecoveryCase: (siteId, taskId, signal) =>
    adminFetch(
      `/admin/v1/system-status/recovery?${new URLSearchParams({ siteId, taskId })}`,
      { cache: "no-store", signal },
    ),
  get311Recovery: (cursor, signal) =>
    adminFetch(
      `/admin/v1/system-status/recovery${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
      { cache: "no-store", signal },
    ),
  getStatusEntries: (site, kind, cursor) =>
    adminFetch(
      `/admin/v1/system-status/${encodeURIComponent(site)}/${kind}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
      { cache: "no-store" },
    ),
  getStatusMedia: (site, check, artifact, thumbnail = false) =>
    adminFetch(
      `/admin/v1/system-status/${encodeURIComponent(site)}/media/${encodeURIComponent(check)}/${encodeURIComponent(artifact)}${thumbnail ? "?thumbnail=true" : ""}`,
    ),
  getStatusDuplicate: (site, task, entry) =>
    adminFetch(
      `/admin/v1/system-status/${encodeURIComponent(site)}/duplicates/${encodeURIComponent(task)}?entry=${encodeURIComponent(entry)}`,
    ),
  revokeManagerDevices: (programId, userId, confirmation) =>
    adminFetch(
      `/admin/v1/programs/${encodeURIComponent(programId)}/users/${encodeURIComponent(userId)}/devices:revoke`,
      { method: "POST", body: JSON.stringify({ confirmation }) },
    ),
  getNotifications: () => adminFetch("/admin/v1/notifications"),
  saveNotifications: (expiryReminders) =>
    adminFetch("/admin/v1/notifications", {
      method: "PUT",
      body: JSON.stringify({ expiryReminders }),
    }),
  getMyProfile: () => adminFetch("/admin/v1/profile"),
  updateMyProfile: (values) =>
    adminFetch("/admin/v1/profile", {
      method: "PUT",
      body: JSON.stringify(values),
    }),
  saveFilters: (values) =>
    adminFetch("/admin/v1/filters", {
      method: "PUT",
      keepalive: true,
      body: JSON.stringify(values),
    }),
  getSession: () => adminFetch("/admin/v1/session"),
  listAdminUsers: () => adminFetch("/admin/v1/admin-users"),
  lookupAdminInvitation: (email) =>
    adminFetch("/admin/v1/admin-users/lookup", {
      method: "POST",
      body: JSON.stringify({ email }),
    }),
  inviteAdminUser: (values) =>
    adminFetch("/admin/v1/admin-users", {
      method: "POST",
      body: JSON.stringify(values),
    }),
  updateAdminUserRole: (username, role) =>
    adminFetch(`/admin/v1/admin-users/${encodeURIComponent(username)}/role`, {
      method: "PUT",
      body: JSON.stringify({ role }),
    }),
  suspendAdminUser: (username) =>
    adminFetch(
      `/admin/v1/admin-users/${encodeURIComponent(username)}/suspend`,
      {
        method: "POST",
      },
    ),
  reinstateAdminUser: (username) =>
    adminFetch(
      `/admin/v1/admin-users/${encodeURIComponent(username)}/reinstate`,
      {
        method: "POST",
      },
    ),
  reinviteAdminUser: (username) =>
    adminFetch(
      `/admin/v1/admin-users/${encodeURIComponent(username)}/reinvite`,
      { method: "POST" },
    ),
  resetAdminUserPassword: (username) =>
    adminFetch(
      `/admin/v1/admin-users/${encodeURIComponent(username)}/reset-password`,
      { method: "POST" },
    ),
  suggestAddresses: (query, signal) =>
    adminFetch("/admin/v1/address-suggestions", {
      method: "POST",
      body: JSON.stringify({ query }),
      signal,
    }),
  listProviders: (directory = false) =>
    adminFetch(`/admin/v1/providers${directory ? "?directory=1" : ""}`),
  trainingSessions: () =>
    adminFetch("/admin/v1/training", { cache: "no-store" }),
  trainingAttendance: (personId) =>
    adminFetch(
      `/admin/v1/training?attendance=${encodeURIComponent(personId)}`,
      { cache: "no-store" },
    ),
  trainingProgress: (providerId) =>
    adminFetch(
      `/admin/v1/training?progress=1${providerId ? `&provider=${encodeURIComponent(providerId)}` : ""}`,
      { cache: "no-store" },
    ),
  createTraining: (values) =>
    adminFetch("/admin/v1/training", {
      method: "POST",
      body: JSON.stringify(values),
    }),
  trainingRoster: (id) =>
    adminFetch(`/admin/v1/training/${encodeURIComponent(id)}?roster=1`, {
      cache: "no-store",
    }),
  trainingSession: async (id, revision, watchInvitations = []) => {
    const path = `/admin/v1/training/${encodeURIComponent(id)}`;
    const options = { cache: /** @type {RequestCache} */ ("no-store") };
    const params = new URLSearchParams();
    if (revision !== undefined && watchInvitations.length <= 32) {
      params.set("revision", revision);
      if (watchInvitations.length)
        params.set("watchInvitations", watchInvitations.join(","));
    }
    const data = await adminFetch(
      params.size ? `${path}?${params}` : path,
      options,
    );
    let cursor = data.cursor;
    while (cursor) {
      const page = await adminFetch(
        `${path}?cursor=${encodeURIComponent(cursor)}`,
        options,
      );
      data.attendees.push(...page.attendees);
      data.notes.push(...page.notes);
      cursor = page.cursor;
    }
    return data;
  },
  trainingManagers: (id) =>
    adminFetch(`/admin/v1/training/${encodeURIComponent(id)}?managers=1`),
  trainingTargets: (id) =>
    adminFetch(`/admin/v1/training/${encodeURIComponent(id)}?targets=1`),
  saveTraining: (id, values) =>
    adminFetch("/admin/v1/training", {
      method: "POST",
      body: JSON.stringify({ ...values, sessionId: id }),
    }),
  listPeople: () => adminFetch("/admin/v1/people"),
  createPerson: (values) =>
    adminFetch("/admin/v1/people", {
      method: "POST",
      body: JSON.stringify(values),
    }),
  updatePerson: (id, values) =>
    adminFetch(`/admin/v1/people/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(values),
    }),
  archivePerson: (id, expectedRevision) =>
    adminFetch(`/admin/v1/people/${encodeURIComponent(id)}/archive`, {
      method: "POST",
      body: JSON.stringify({ expectedRevision }),
    }),
  revokePersonDevices: (id, confirmation) =>
    adminFetch(`/admin/v1/people/${encodeURIComponent(id)}/devices:revoke`, {
      method: "POST",
      body: JSON.stringify({ confirmation }),
    }),
  transferProviderManager: (providerId, membershipId, targetId) =>
    adminFetch(
      `/admin/v1/providers/${encodeURIComponent(providerId)}/manager-memberships/${encodeURIComponent(membershipId)}/transfer`,
      { method: "POST", body: JSON.stringify({ providerId: targetId }) },
    ),
  assignPersonToSite: (siteId, person) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/manager-memberships`,
      {
        method: "POST",
        body: JSON.stringify({
          personId: person.personId,
          name: person.name,
          email: person.email,
        }),
      },
    ),
  createPersonAtSite: (siteId, newPerson, requestId) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/manager-memberships`,
      { method: "POST", body: JSON.stringify({ newPerson, requestId }) },
    ),
  listPrograms: () => adminFetch("/admin/v1/programs"),
  listCityProgramManagers: () => adminFetch("/admin/v1/program-managers"),
  createCityProgramManager: (values) =>
    adminFetch("/admin/v1/program-managers", {
      method: "POST",
      body: JSON.stringify(values),
    }),
  updateCityProgramManager: (userId, values) =>
    adminFetch(`/admin/v1/program-managers/${encodeURIComponent(userId)}`, {
      method: "PATCH",
      body: JSON.stringify(values),
    }),
  listOversightOptions: () => adminFetch("/admin/v1/oversight-options"),
  createOversightOption: (values) =>
    adminFetch("/admin/v1/oversight-options", {
      method: "POST",
      body: JSON.stringify(values),
    }),
  createProgram: (values) =>
    adminFetch("/admin/v1/programs", {
      method: "POST",
      body: JSON.stringify(values),
    }),
  getProgram: (programId) =>
    adminFetch(`/admin/v1/programs/${encodeURIComponent(programId)}`),
  updateProgram: (programId, values) =>
    adminFetch(`/admin/v1/programs/${encodeURIComponent(programId)}`, {
      method: "PATCH",
      body: JSON.stringify(values),
    }),
  deactivateProgram: (programId) =>
    adminFetch(`/admin/v1/programs/${encodeURIComponent(programId)}`, {
      method: "DELETE",
    }),
  createProgramUser: (programId, values) =>
    adminFetch(`/admin/v1/programs/${encodeURIComponent(programId)}/users`, {
      method: "POST",
      body: JSON.stringify(values),
    }),
  updateProgramUser: (programId, userId, values) =>
    adminFetch(
      `/admin/v1/programs/${encodeURIComponent(programId)}/users/${encodeURIComponent(userId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(values),
      },
    ),
  deactivateProgramUser: (programId, userId) =>
    adminFetch(
      `/admin/v1/programs/${encodeURIComponent(programId)}/users/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    ),
  removeSiteManager: (programId, userId) =>
    adminFetch(
      `/admin/v1/programs/${encodeURIComponent(programId)}/users/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    ),
  createProvider: (name) =>
    adminFetch("/admin/v1/providers", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  deactivateProvider: (providerId) =>
    adminFetch(`/admin/v1/providers/${encodeURIComponent(providerId)}`, {
      method: "DELETE",
    }),
  getProvider: (providerId) =>
    adminFetch(`/admin/v1/providers/${encodeURIComponent(providerId)}`),
  listProviderManagers: (providerId) =>
    adminFetch(
      `/admin/v1/providers/${encodeURIComponent(providerId)}/manager-memberships`,
    ),
  createProviderManager: (providerId, values) =>
    adminFetch(
      `/admin/v1/providers/${encodeURIComponent(providerId)}/manager-memberships`,
      { method: "POST", body: JSON.stringify(values) },
    ),
  updateProviderManager: (providerId, membershipId, values) =>
    adminFetch(
      `/admin/v1/providers/${encodeURIComponent(providerId)}/manager-memberships/${encodeURIComponent(membershipId)}`,
      { method: "PATCH", body: JSON.stringify(values) },
    ),
  deactivateProviderManager: (providerId, membershipId) =>
    adminFetch(
      `/admin/v1/providers/${encodeURIComponent(providerId)}/manager-memberships/${encodeURIComponent(membershipId)}`,
      { method: "DELETE" },
    ),
  reinstateProviderManager: (providerId, membershipId) =>
    adminFetch(
      `/admin/v1/providers/${encodeURIComponent(providerId)}/manager-memberships/${encodeURIComponent(membershipId)}/reinstate`,
      { method: "POST" },
    ),
  listProviderManagerGrants: (providerId) =>
    adminFetch(`/admin/v1/providers/${encodeURIComponent(providerId)}/grants`),
  createProviderManagerGrant: (
    providerId,
    membershipId,
    deliveryMode = "link",
  ) =>
    adminFetch(
      `/admin/v1/providers/${encodeURIComponent(providerId)}/manager-grants`,
      {
        method: "POST",
        body: JSON.stringify({
          membershipId,
          deliveryMode: deliveryMode === "screen" ? "code" : deliveryMode,
          ...(deliveryMode === "screen" ? { deliveryChannel: "screen" } : {}),
        }),
      },
    ),
  cancelProviderManagerGrant: (providerId, grantId) =>
    adminFetch(
      `/admin/v1/providers/${encodeURIComponent(providerId)}/grants/${encodeURIComponent(grantId)}`,
      { method: "DELETE" },
    ),
  revokeProviderManagerEnrollment: (providerId, enrollmentId) =>
    adminFetch(
      `/admin/v1/providers/${encodeURIComponent(providerId)}/manager-enrollments/${encodeURIComponent(enrollmentId)}/revoke`,
      { method: "POST" },
    ),
  updateProvider: (providerId, values) =>
    adminFetch(`/admin/v1/providers/${encodeURIComponent(providerId)}`, {
      method: "PATCH",
      body: JSON.stringify(values),
    }),
  assignProgramToProvider: (providerId, programId) =>
    adminFetch(
      `/admin/v1/providers/${encodeURIComponent(providerId)}/programs`,
      {
        method: "POST",
        body: JSON.stringify({ programId }),
      },
    ),
  createSite: (providerId, values) =>
    adminFetch(`/admin/v1/providers/${encodeURIComponent(providerId)}/sites`, {
      method: "POST",
      body: JSON.stringify(values),
    }),
  getSite: (siteId, rosterOnly = false, view = "", signal = undefined) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}${rosterOnly ? "?roster=1" : view ? `?view=${encodeURIComponent(view)}` : ""}`,
      { signal },
    ),
  getSiteLetters: (siteId, cursor = "") =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}?view=letters${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      { cache: "no-store" },
    ),
  updateSite: (siteId, values) =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}`, {
      method: "PATCH",
      body: JSON.stringify(values),
    }),
  updateSiteDeliberate311: (siteId, values) =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}/deliberate-311`, {
      method: "PUT",
      body: JSON.stringify(values),
    }),
  reassignSite: (siteId, providerId, leadProgramId, options = {}) =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}/reassign`, {
      method: "POST",
      body: JSON.stringify({ providerId, leadProgramId, ...options }),
    }),
  assignSiteUser: (siteId, userId, primary = false) =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}/users`, {
      method: "POST",
      body: JSON.stringify({ userId, primary }),
    }),
  unassignSiteUser: (siteId, userId) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/users/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    ),
  resendSiteLetter: (siteId, requestId, termsVersionId = undefined) =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}/letter:resend`, {
      method: "POST",
      body: JSON.stringify({ requestId, termsVersionId }),
    }),
  listSiteTerms: (siteId) =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}/terms`),
  createSiteTerms: (siteId, values) =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}/terms`, {
      method: "POST",
      body: JSON.stringify(values),
    }),
  cancelPendingSiteChange: (siteId, expectedLatestVersionId) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/terms:cancel-change`,
      { method: "POST", body: JSON.stringify({ expectedLatestVersionId }) },
    ),
  endSiteTerms: (siteId, expectedLatestVersionId, activeVersionId) =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}/terms:close`, {
      body: JSON.stringify({ expectedLatestVersionId, activeVersionId }),
      method: "POST",
    }),
  replaceSiteComplianceManagers: (siteId, managerIds) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/compliance-managers`,
      {
        method: "PUT",
        body: JSON.stringify({ managerIds }),
      },
    ),
  getSitePerimeter: (siteId) =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}/perimeter`),
  updateSitePerimeter: (siteId, perimeter, expectedUpdatedAt) =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}/perimeter`, {
      method: "PUT",
      body: JSON.stringify({ perimeter, expectedUpdatedAt }),
    }),
  listManagerMemberships: (siteId) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/manager-memberships`,
    ),
  createManagerMembership: (siteId, name, email, programId = "", userId = "") =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/manager-memberships`,
      {
        method: "POST",
        body: JSON.stringify({ name, email, programId, userId }),
      },
    ),
  updateManagerMembership: (siteId, membershipId, name, email) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/manager-memberships/${encodeURIComponent(membershipId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ name, email }),
      },
    ),
  deactivateManagerMembership: (siteId, membershipId) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/manager-memberships/${encodeURIComponent(membershipId)}`,
      { method: "DELETE" },
    ),
  listManagerGrants: (siteId) =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}/grants`),
  createManagerGrant: (siteId, membershipId, deliveryMode = "link") =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}/manager-grants`, {
      method: "POST",
      body: JSON.stringify({
        membershipId,
        deliveryMode: deliveryMode === "screen" ? "code" : deliveryMode,
        ...(deliveryMode === "screen" ? { deliveryChannel: "screen" } : {}),
      }),
    }),
  cancelManagerGrant: (siteId, grantId) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/grants/${encodeURIComponent(grantId)}`,
      { method: "DELETE" },
    ),
  previewSiteImport: (fileName, csv) =>
    adminFetch("/admin/v1/site-imports/preview", {
      method: "POST",
      body: JSON.stringify({ fileName, csv }),
    }),
  listSiteImports: () => adminFetch("/admin/v1/site-imports"),
  applySiteImport: (importId, previewVersion, idempotencyKey) =>
    adminFetch(`/admin/v1/site-imports/${encodeURIComponent(importId)}/apply`, {
      method: "POST",
      body: JSON.stringify({ previewVersion, idempotencyKey }),
    }),
  getSiteImport: (importId) =>
    adminFetch(`/admin/v1/site-imports/${encodeURIComponent(importId)}`),
  downloadSiteImportConflicts: async (importId) => {
    const response = await authenticatedFetch(
      `/admin/v1/site-imports/${encodeURIComponent(importId)}/conflicts.csv`,
    );
    if (!response.ok) throw new Error("conflict_report_failed");
    return response.blob();
  },
  presignComplianceLetter: (siteId, file) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/compliance-letters:presign`,
      {
        method: "POST",
        body: JSON.stringify({
          contentType: "application/pdf",
          size: file.size,
          fileName: file.name,
        }),
      },
    ),
  uploadComplianceLetter: async (uploadUrl, file) => {
    const response = await connectionFetch(uploadUrl, {
      method: "PUT",
      headers: { "content-type": "application/pdf" },
      body: file,
    });
    if (!response.ok) throw new Error("compliance_letter_upload_failed");
  },
  deactivateSite: (siteId) =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}`, {
      method: "DELETE",
    }),
  issueSetupCode: (siteId, email, accessLevel = "general") =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}/setup-codes`, {
      method: "POST",
      body: JSON.stringify({ email, accessLevel }),
    }),
  listDevices: (siteId) =>
    adminFetch(`/admin/v1/sites/${encodeURIComponent(siteId)}/devices`),
  revokeDevice: (siteId, deviceId) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/devices/${encodeURIComponent(deviceId)}`,
      { method: "DELETE" },
    ),
  revokeSelectedDeviceBindings: (siteId, bindingIds) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/device-bindings:revoke`,
      {
        method: "POST",
        body: JSON.stringify({ bindingIds }),
      },
    ),
  revokeAllSiteDeviceBindings: (siteId, confirmation) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/device-bindings:revoke-all`,
      {
        method: "POST",
        body: JSON.stringify({ confirmation }),
      },
    ),
  suspendDeviceBinding: (siteId, bindingId, reason) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/device-bindings/${encodeURIComponent(bindingId)}/suspend`,
      {
        method: "POST",
        body: JSON.stringify({ reason }),
      },
    ),
  getPhysicalDevice: (physicalDeviceId) =>
    adminFetch(
      `/admin/v1/physical-devices/${encodeURIComponent(physicalDeviceId)}`,
    ),
  revokePhysicalDeviceEverywhere: (physicalDeviceId, confirmation) =>
    adminFetch(
      `/admin/v1/physical-devices/${encodeURIComponent(physicalDeviceId)}/revoke`,
      {
        method: "POST",
        body: JSON.stringify({ confirmation }),
      },
    ),
  listEmergencyRevocationSites: () =>
    adminFetch("/admin/v1/emergency-site-revocations/sites"),
  previewEmergencySiteRevocation: (siteIds) =>
    adminFetch("/admin/v1/emergency-site-revocations:preview", {
      method: "POST",
      body: JSON.stringify({ siteIds }),
    }),
  startEmergencySiteRevocation: (siteIds, confirmation) =>
    adminFetch("/admin/v1/emergency-site-revocations", {
      method: "POST",
      body: JSON.stringify({ siteIds, confirmation }),
    }),
  // Insights: fixed reporting endpoints on the analytics Lambda.
  /** @param {Record<string, string>} params @param {AbortSignal} [signal] */
  reportingOverview: (params, signal) =>
    adminFetch(`/admin/v1/reporting/overview${queryOf(params)}`, { signal }),
  /** @param {string} siteId @param {Record<string, string>} params @param {AbortSignal} [signal] */
  reportingSite: (siteId, params, signal) =>
    adminFetch(
      `/admin/v1/reporting/sites/${encodeURIComponent(siteId)}${queryOf(params)}`,
      { signal },
    ),
  /** @param {Record<string, string>} params @param {AbortSignal} [signal] */
  reportingIssues: (params, signal) =>
    adminFetch(`/admin/v1/reporting/issues${queryOf(params)}`, { signal }),
  /** @param {string} issueId @param {Record<string, string>} params @param {AbortSignal} [signal] */
  reportingIssue: (issueId, params, signal) =>
    adminFetch(
      `/admin/v1/reporting/issues/${encodeURIComponent(issueId)}${queryOf(params)}`,
      { signal },
    ),
  /** @param {string} siteId @param {string} complaintId @param {AbortSignal} signal */
  adminComplaint: (siteId, complaintId, signal) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/complaints/${encodeURIComponent(complaintId)}`,
      { signal },
    ),
  /** @param {Record<string, string>} params @param {AbortSignal} [signal] */
  reportingActivity: (params, signal) =>
    adminFetch(`/admin/v1/reporting/activity${queryOf(params)}`, { signal }),
  /** @param {Record<string, string>} params @param {AbortSignal} [signal] */
  reportingChecks: (params, signal) =>
    adminFetch(`/admin/v1/reporting/checks${queryOf(params)}`, { signal }),
  /** @param {string} checkId @param {Record<string, string>} params @param {AbortSignal} [signal] */
  reportingCheck: (checkId, params, signal) =>
    adminFetch(
      `/admin/v1/reporting/checks/${encodeURIComponent(checkId)}${queryOf(params)}`,
      { signal },
    ),
  /** @param {string} siteId @param {{ checkId: string } | { issueId: string }} params @param {AbortSignal} [signal] */
  recordPhotos: (siteId, params, signal) =>
    adminFetch(
      `/admin/v1/sites/${encodeURIComponent(siteId)}/record-photos${queryOf(params)}`,
      { signal },
    ),
  /** @param {Record<string, string>} [params] @param {AbortSignal} [signal] */
  reportingScopeOptions: (params = {}, signal) =>
    adminFetch(`/admin/v1/reporting/scope-options${queryOf(params)}`, {
      signal,
    }),
  /** @param {Record<string, unknown>} body @param {AbortSignal} signal */
  reportingTrends: (body, signal) =>
    adminFetch("/admin/v1/reporting/trends", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    }),
  /** @param {Record<string, unknown>} body from exportBody @param {string} idempotencyKey the server makes one export per key */
  createReportingExport: (body, idempotencyKey) =>
    adminFetch("/admin/v1/reporting/exports", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "idempotency-key": idempotencyKey },
    }),
  /** @param {Record<string, unknown>} body @param {string} idempotencyKey the server makes one report per key */
  createInsightsReport: (body, idempotencyKey) =>
    adminFetch("/admin/v1/reports/insights", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "idempotency-key": idempotencyKey },
    }),
  /** @param {AbortSignal} [signal] */
  listInsightsReports: (signal) =>
    adminFetch("/admin/v1/reports/insights", { signal, cache: "no-store" }),
  /** @param {string} jobId */
  getReportJob: (jobId) =>
    adminFetch(`/admin/v1/reports/${encodeURIComponent(jobId)}`, {
      cache: "no-store",
    }),
};

/** @param {Record<string, string>} params @returns {string} "" or "?…" */
function queryOf(params) {
  const query = new URLSearchParams(params).toString();
  return query ? `?${query}` : "";
}
