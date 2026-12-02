import { t } from "../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "./dom.js";
import { adminSettingsMenu } from "./pages/admin-user/admin-user.templates.js";

/** @param {string} routeName */
function activeNavSection(routeName) {
  if (routeName === "provider-managers" || routeName === "provider-manager")
    return "provider-managers";
  if (routeName.startsWith("manager")) return "managers";
  if (routeName.startsWith("provider") || routeName.startsWith("program"))
    return "providers";
  if (routeName.startsWith("site")) return "sites";
  return "";
}

/** @param {import("./admin-session.js").AdminSession} state @param {string} routeName */
export function shellNav(state, routeName) {
  const active = activeNavSection(routeName);
  const item = (kind, label, icon) =>
    `<a class="admin-nav__link" href="/${kind}" data-route ${kind === active ? 'aria-current="page"' : ""}><wa-icon name="${icon}" aria-hidden="true"></wa-icon><span>${escapeHtml(label)}</span></a>`;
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
    <nav class="admin-nav__links" aria-label="${escapeHtml(t("admin.directory.sections"))}">
      ${item("sites", t("admin.directory.sites"), "house")}
      ${item("managers", t("admin.directory.managers"), "user")}
      ${state.capabilities?.manageProviderManagers ? item("provider-managers", t("admin.providerManagers.title"), "users") : ""}
      ${item("providers", t("admin.directory.providersPrograms"), "building")}
    </nav>
    <div class="admin-nav__footer">${adminSettingsMenu(
      state.capabilities.manageAdminUsers,
      state.capabilities.createEntities,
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
      state.capabilities.managePolicies,
    )}</div>
  </aside>`;
}
