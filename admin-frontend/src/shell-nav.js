import { t } from "../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "./dom.js";
import { adminSettingsMenu } from "./pages/admin-user/admin-user.templates.js";
import { MODE_HOME, carriedQuery } from "./pages/insights/insights-routes.js";

/** @param {string} routeName */
function activeNavSection(routeName) {
  if (routeName === "training") return "training";
  if (routeName === "provider-managers" || routeName === "provider-manager")
    return "provider-managers";
  if (routeName === "site-import") return "sites/import";
  if (routeName === "system-status" || routeName === "policies")
    return routeName;
  if (routeName.startsWith("administrator")) return "administrators";
  if (/^insights-(raw|activity|(issue|check)s?)$/.test(routeName))
    return "insights/raw/issues";
  if (routeName === "insights-reports") return "insights/reports";
  if (routeName === "insights-trends") return "insights/trends";
  if (routeName.startsWith("insights")) return "insights";
  if (routeName.startsWith("manager")) return "managers";
  if (routeName.startsWith("provider") || routeName.startsWith("program"))
    return "providers";
  if (routeName.startsWith("site")) return "sites";
  return "";
}

/** @param {import("./admin-session.js").AdminSession} state @param {string} routeName @param {string | null} overviewSearch */
export function shellNav(state, routeName, overviewSearch) {
  const active = activeNavSection(routeName);
  const current =
    active === "insights/raw/issues" || routeName === "insights-site"
      ? "true"
      : "page";
  const reportingPeriod = carriedQuery(overviewSearch ?? "");
  const item = (kind, label, icon, href = `/${kind}`) =>
    `<a class="admin-nav__link" href="${escapeHtml(href)}" data-route ${kind === active ? `aria-current="${current}"` : ""}><wa-icon name="${icon}" aria-hidden="true"></wa-icon><span>${escapeHtml(label)}</span></a>`;
  const {
    manageAdminUsers,
    createEntities,
    managePolicies,
    manageProviderManagers,
  } = state.capabilities;
  const profile = state.profile;
  const name = profile
    ? [profile.firstName, profile.lastName].filter(Boolean).join(" ") ||
      profile.email
    : "";
  return `<aside class="admin-nav">
    <a class="admin-nav__brand" href="/sites" data-route data-shell-home aria-label="${escapeHtml(t("admin.brand"))}">
      <img class="admin-nav__logo" src="${import.meta.env.BASE_URL}img/gn-logo.png" alt="" width="36" height="36" />
      <span class="admin-nav__brand-text"><strong>${escapeHtml(t("app.name"))}</strong><span>${escapeHtml(t("admin.breadcrumb.admin"))}</span></span>
    </a>
    <button class="btn-secondary admin-nav__toggle" id="admin-nav-toggle" type="button" aria-label="${escapeHtml(t("admin.nav.menu"))}" aria-expanded="false" aria-controls="admin-nav-links">
      <wa-icon name="bars" aria-hidden="true"></wa-icon>
    </button>
    <nav class="admin-nav__links" id="admin-nav-links" aria-label="${escapeHtml(t("admin.modes.label"))}">
      <div class="admin-nav__group" role="group" aria-labelledby="admin-nav-manage">
        <span class="admin-nav__label" id="admin-nav-manage">${escapeHtml(t("admin.modes.manage"))}</span>
        ${item("training", t("training.title"), "file-lines")}
        ${item("sites", t("admin.directory.sites"), "house")}
        ${item("managers", t("admin.directory.managers"), "user")}
        ${manageProviderManagers ? item("provider-managers", t("admin.providerManagers.title"), "users") : ""}
        ${item("providers", t("admin.directory.providersPrograms"), "building")}
      </div>
      ${
        overviewSearch !== null
          ? `<div class="admin-nav__group" id="admin-nav-analyze" role="group" aria-labelledby="admin-nav-analyze-label">
        <span class="admin-nav__label" id="admin-nav-analyze-label">${escapeHtml(t("admin.nav.analyze"))}</span>
        ${item("insights", t("admin.insights.overview"), "chart-pie", `${MODE_HOME.insights}${overviewSearch}`)}
        ${item("insights/raw/issues", t("admin.insights.raw"), "table", `/insights/raw/issues${reportingPeriod}`)}
        ${item("insights/trends", t("admin.insights.trends"), "chart-line", `/insights/trends${reportingPeriod}`)}
        ${item("insights/reports", t("admin.insights.report.history.title"), "file-lines", `/insights/reports${reportingPeriod}`)}
      </div>`
          : ""
      }
      ${
        manageAdminUsers || createEntities || managePolicies
          ? `<div class="admin-nav__group" role="group" aria-labelledby="admin-nav-system">
        <span class="admin-nav__label" id="admin-nav-system">${escapeHtml(t("admin.nav.system"))}</span>
        ${manageAdminUsers ? item("administrators", t("admin.nav.users"), "people-group") : ""}
        ${createEntities ? item("sites/import", t("admin.nav.import"), "file-import") : ""}
        ${managePolicies ? item("policies", t("admin.policy.title"), "pen-to-square") : ""}
        ${manageAdminUsers ? item("system-status", t("admin.status.menu"), "heart-pulse") : ""}
      </div>`
          : ""
      }
    </nav>
    <div class="admin-nav__footer">${adminSettingsMenu(
      routeName === "profile",
      name
        ? {
            name,
            role: t(
              state.role === "compliance-supervisor"
                ? "admin.profile.supervisor"
                : "admin.profile.manager",
            ),
            initials: name
              .split(/\s+/)
              .slice(0, 2)
              .map((part) => part[0].toUpperCase())
              .join(""),
          }
        : null,
    )}</div>
  </aside>`;
}
