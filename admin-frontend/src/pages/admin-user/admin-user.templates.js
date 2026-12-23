import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "../../dom.js";
import {
  discardChangesDialog,
  uniqueNamedOptions,
} from "../shared.templates.js";
import { phoneInput, formInput } from "../../form-fields.js";

/**
 * @typedef {import("../../admin-types.js").AdminState} AdminState
 */

/** @param {AdminState} state */
export function myProfileView(state) {
  const profile = state.profile;
  if (!profile) return "";
  const sites = state.sites.filter(
    (site) =>
      site.status !== "inactive" &&
      (site.complianceManagerIds || []).includes(profile.directoryUserId),
  );
  return `<section class="site-page" aria-labelledby="profile-title">
    <a class="site-back-link" href="/sites" data-route><wa-icon name="chevron-left" aria-hidden="true"></wa-icon> ${escapeHtml(t("admin.profile.back"))}</a>
    <h1 id="profile-title" tabindex="-1">${escapeHtml(t("admin.profile.title"))}</h1>
    <p>${escapeHtml(t(profile.role === "compliance-supervisor" ? "admin.profile.supervisor" : "admin.profile.manager"))}</p>
    <form id="my-profile-form" class="site-details-form" data-dirty-form>
      ${formInput("firstName", t("siteAdmin.field.firstName"), profile.firstName, { required: true, maxlength: 100, autocomplete: "given-name" })}
      ${formInput("lastName", t("siteAdmin.field.lastName"), profile.lastName, { required: true, maxlength: 100, autocomplete: "family-name" })}
      ${phoneInput("phone", t("siteAdmin.field.phone"), profile.phone, { extension: profile.phoneExtension, required: Boolean(profile.phone) || Boolean(state.complianceProfileDraft), type: "tel", autocomplete: "tel" })}
      <dl class="profile-email">
        <dt>${escapeHtml(t("siteAdmin.field.email"))}</dt>
        <dd>${escapeHtml(profile.email)}</dd>
      </dl>
      <button class="btn-primary" type="submit" data-save-button disabled>${escapeHtml(t("common.save"))}</button>
    </form>
    ${state.profileMessage ? `<p id="profile-message" class="success" role="status" tabindex="-1">${escapeHtml(state.profileMessage)}</p>` : ""}
    ${profile.role === "compliance-manager" ? `<section class="subsection"><h2>${escapeHtml(t("admin.profile.sites"))}</h2>${sites.length ? `<ul class="site-directory-list">${sites.map((site) => `<li><a class="site-directory-row" href="/sites/${encodeURIComponent(site.siteId)}" data-route>${escapeHtml(site.name || site.siteName || site.siteId)}</a></li>`).join("")}</ul>` : `<p class="empty-state">${escapeHtml(t("admin.profile.noSites"))}</p>`}</section>` : ""}
    ${discardChangesDialog()}
  </section>`;
}

/** @param {boolean} profileActive @param {{ name: string, role: string, initials: string } | null} [account] */
export function adminSettingsMenu(profileActive, account = null) {
  return `<div class="admin-settings-wrap${account ? " admin-settings-wrap--account" : ""}">
    <button class="btn-icon admin-settings${account ? " admin-nav__avatar" : ""}" type="button" popovertarget="admin-settings-menu" aria-label="${escapeHtml(t("admin.nav.account"))}">
      ${
        account
          ? `<span aria-hidden="true">${escapeHtml(account.initials)}</span>`
          : '<wa-icon name="gear" aria-hidden="true"></wa-icon>'
      }
    </button>
    ${account ? `<span class="admin-nav__account-text"><strong>${escapeHtml(account.name)}</strong><span>${escapeHtml(account.role)}</span></span>` : ""}
    <div class="admin-settings-menu" id="admin-settings-menu" popover aria-label="${escapeHtml(t("admin.nav.account"))}">
      <a href="/profile" data-route ${profileActive ? 'aria-current="page"' : ""}><wa-icon name="user" aria-hidden="true"></wa-icon><span>${escapeHtml(t("admin.profile.title"))}</span></a>
      <a href="/notifications" data-route ${location.pathname === "/notifications" ? 'aria-current="page"' : ""}><wa-icon name="bell" aria-hidden="true"></wa-icon><span>${escapeHtml(t("admin.notifications.title"))}</span></a>
      <button id="clear-token" type="button"><wa-icon name="arrow-right-from-bracket" aria-hidden="true"></wa-icon><span>${escapeHtml(t("connection.accessDenied.signOut"))}</span></button>
    </div>
  </div>`;
}

export function administratorView(users, state) {
  const statusFilter = state.adminUserStatusFilter || "all";
  const message = state.adminUserMessage || "";
  const directoryMode = state.adminUserDirectoryMode || "cognito";
  const roleFilter = state.adminUserRoleFilter || "all";
  const search = state.adminUserSearch || "";
  const label = escapeHtml(t("admin.users.search"));
  return `<section class="panel admin-accounts" aria-labelledby="administrators-title">
    <a class="site-back-link" href="/sites" data-route><wa-icon name="chevron-left" aria-hidden="true"></wa-icon> ${escapeHtml(t("admin.breadcrumb.admin"))}</a>
    <div class="panel__head"><div><h1 id="administrators-title" tabindex="-1">Manage users</h1><p class="muted">Invite, suspend, reinstate, or manage user access.</p></div><button class="btn-primary" type="button" data-navigate="/administrators/new">${escapeHtml(t("admin.users.add"))}</button></div>
    ${directoryMode === "local" ? '<p class="admin-local-directory" role="note"><strong>Local test directory.</strong> Changes reset when the backend restarts, and no emails are sent.</p>' : ""}
    ${message ? `<p class="success admin-user-toast" role="status">${escapeHtml(message)}</p>` : ""}
    <div class="admin-user-filter">
      <div class="directory-search" role="search">
        <div class="directory-search__controls">
          <wa-input id="admin-user-search" type="search" maxlength="200" value="${escapeHtml(search)}" placeholder="${label}" pill with-clear><span slot="label" class="visually-hidden">${label}</span><wa-icon name="magnifying-glass" slot="start" aria-hidden="true"></wa-icon></wa-input>
          <button class="btn-link" id="clear-admin-user-search" type="button" ${search ? "" : "hidden"}>${escapeHtml(t("admin.users.clear"))}</button>
        </div>
      </div>
      <div class="directory-filters">
        <wa-select id="admin-user-role-filter" data-filter="userRole" label="${escapeHtml(t("admin.users.role"))}" placeholder="${escapeHtml(t("admin.users.allRoles"))}" size="s" pill value="${escapeHtml(roleFilter)}">
          <wa-option value="all">${escapeHtml(t("admin.users.allRoles"))}</wa-option>
          <wa-option value="compliance-manager">${escapeHtml(t("admin.users.managerRole"))}</wa-option>
          <wa-option value="compliance-supervisor">${escapeHtml(t("admin.users.supervisorRole"))}</wa-option>
        </wa-select>
        <wa-select id="admin-user-status-filter" data-filter="userStatus" label="${escapeHtml(t("admin.users.columnStatus"))}" placeholder="${escapeHtml(t("admin.users.allStatuses"))}" size="s" pill value="${escapeHtml(statusFilter)}">
          <wa-option value="all">${escapeHtml(t("admin.users.allStatuses"))}</wa-option>
          <wa-option value="active">${escapeHtml(t("admin.users.statusActive"))}</wa-option>
          <wa-option value="invited">${escapeHtml(t("admin.users.statusInvited"))}</wa-option>
          <wa-option value="suspended">${escapeHtml(t("admin.users.statusSuspended"))}</wa-option>
        </wa-select>
      </div>
    </div>
    <div id="admin-user-results">${adminUserResults(users, state)}</div>
    ${adminRoleHelpDialog()}
  </section>`;
}

function userName(user) {
  return user.name || [user.firstName, user.lastName].filter(Boolean).join(" ");
}

// Older accounts may have only a display name, or only an email address.
function surname(user) {
  return user.lastName?.trim() || user.name?.trim().split(/\s+/).at(-1) || "";
}

export function adminUserResults(users, state) {
  const query = state.adminUserSearch?.trim().toLocaleLowerCase() || "";
  const filteredUsers = users
    .filter(
      (user) =>
        (state.adminUserStatusFilter === "all" ||
          adminUserLifecycleStatus(user) === state.adminUserStatusFilter) &&
        (state.adminUserRoleFilter === "all" ||
          user.role === state.adminUserRoleFilter) &&
        [userName(user), user.email || user.username].some((value) =>
          value?.toLocaleLowerCase().includes(query),
        ),
    )
    .sort((a, b) => {
      const left = surname(a),
        right = surname(b);
      return (
        Number(!left) - Number(!right) ||
        left.localeCompare(right) ||
        userName(a).localeCompare(userName(b)) ||
        (a.email || a.username).localeCompare(b.email || b.username)
      );
    });
  return `<div class="table-wrap"><table class="admin-accounts__table" role="table"><thead><tr>${accountColumns.map((key) => `<th scope="col">${escapeHtml(t(key))}</th>`).join("")}</tr></thead><tbody>
      ${filteredUsers.map(adminUserRow).join("")}
    </tbody></table></div>
    ${filteredUsers.length ? "" : `<p class="empty-state" role="status">${escapeHtml(t("admin.users.noMatches"))}</p>`}`;
}

export function newAdministratorView(state) {
  const departments = uniqueNamedOptions(state.oversightOptions.departments);
  return `<section class="creation-page" aria-labelledby="new-admin-user-title">
    <a class="site-back-link btn-icon" href="/administrators" data-route aria-label="${escapeHtml(t("common.back"))}"><wa-icon name="chevron-left" aria-hidden="true"></wa-icon></a>
    <h1 id="new-admin-user-title" tabindex="-1">${escapeHtml(t("admin.users.add"))}</h1>
    <p class="muted">${escapeHtml(t("admin.users.help"))}</p>
    <form id="admin-user-form" class="site-details-form" data-dirty-form novalidate>
      <fieldset><legend>${escapeHtml(t("admin.users.invite"))}</legend>
        <div class="form-grid">
          <wa-input name="email" type="email" label="${escapeHtml(t("admin.users.email"))}" autocomplete="email" required aria-describedby="invitation-lookup-status"></wa-input>
          <p id="invitation-lookup-status" data-invitation-lookup-status role="status" aria-live="polite"></p>
          <wa-input name="firstName" label="${escapeHtml(t("admin.programs.firstName"))}" required></wa-input>
          <wa-input name="lastName" label="${escapeHtml(t("admin.programs.lastName"))}" required></wa-input>
          ${phoneInput("phone", t("siteAdmin.field.phone"), "", { required: true, type: "tel", autocomplete: "tel" })}
          <wa-select name="departmentId" label="${escapeHtml(t("admin.users.department"))}" placeholder="${escapeHtml(t("admin.users.chooseDepartment"))}">
            ${departments.map((item) => `<wa-option value="${escapeHtml(item.departmentId || item.name)}">${escapeHtml(item.name)}</wa-option>`).join("")}
          </wa-select>
          <div class="admin-role-label">
            <wa-select name="role" label="${escapeHtml(t("admin.users.role"))}" value="compliance-manager">
              <wa-option value="compliance-manager">${escapeHtml(t("admin.profile.manager"))}</wa-option>
              <wa-option value="compliance-supervisor">${escapeHtml(t("admin.profile.supervisor"))}</wa-option>
            </wa-select>
            <button class="btn-icon" id="show-admin-role-help" type="button" aria-label="${escapeHtml(t("admin.users.roleHelp"))}"><wa-icon name="circle-info" aria-hidden="true"></wa-icon></button>
          </div>
        </div>
        <div class="admin-invite-actions">
          <button class="btn-primary" type="submit">${escapeHtml(t("admin.users.send"))}</button>
          <button class="btn-secondary" type="button" data-save-cancel data-navigate="/administrators">${escapeHtml(t("common.cancel"))}</button>
        </div>
      </fieldset>
    </form>
    ${adminRoleHelpDialog()}
    ${discardChangesDialog()}
  </section>`;
}

export function adminInvitationError(error) {
  const key = {
    valid_email_required: "admin.users.invalidEmail",
    name_required: "admin.users.nameRequired",
    valid_phone_required: "admin.profile.invalidPhone",
    invalid_role: "admin.users.invalidRole",
    admin_user_exists: "admin.users.exists",
    compliance_profile_conflict: "admin.users.profileConflict",
  }[error?.message];
  return t(key || "admin.users.failed");
}

const accountColumns = [
  "admin.users.columnName",
  "admin.users.columnEmail",
  "admin.users.role",
  "admin.users.columnStatus",
  "admin.users.columnAction",
];

function adminUserRow(user) {
  const status = adminUserLifecycleStatus(user);
  const statusKey = {
    active: "admin.users.statusActive",
    invited: "admin.users.statusInvited",
    suspended: "admin.users.statusSuspended",
  }[status];
  const username = escapeHtml(user.username);
  const account = user.email || user.username;
  const action = (id, key) => {
    const label = t(key);
    return `<button class="${id === "suspend" ? "btn-danger" : "btn-secondary"}" type="button" data-admin-user-action="${id}" data-username="${username}" aria-label="${escapeHtml(t("admin.users.actionFor", { action: label, account }))}">${escapeHtml(label)}</button>`;
  };
  const actions =
    status === "suspended"
      ? action("reinstate", "admin.users.reinstate")
      : (status === "invited"
          ? action("reinvite", "admin.users.reinvite")
          : user.canResetPassword
            ? action("reset", "admin.users.resetPassword")
            : "") + action("suspend", "admin.users.suspend");
  return `<tr>
    <td>${escapeHtml(userName(user) || "—")}</td>
    <td>${escapeHtml(account)}</td>
    <td class="admin-user-role" data-label="${escapeHtml(t("admin.users.role"))}"><wa-select label="${escapeHtml(t("admin.users.roleFor", { account }))}" data-admin-role data-username="${username}" value="${escapeHtml(user.role)}"><wa-option value="compliance-manager">${escapeHtml(t("admin.users.managerRole"))}</wa-option><wa-option value="compliance-supervisor">${escapeHtml(t("admin.users.supervisorRole"))}</wa-option></wa-select></td>
    <td data-label="${escapeHtml(t("admin.users.columnStatus"))}">${escapeHtml(statusKey ? t(statusKey) : status)}</td>
    <td><div class="admin-user-actions">${actions}</div></td>
  </tr>`;
}

function adminRoleHelpDialog() {
  return `<dialog id="admin-role-help-dialog" class="places-modal" aria-labelledby="admin-role-help-title">
    <form class="places-modal__card" method="dialog">
      <div class="places-modal__copy">
        <h2 class="places-modal__title" id="admin-role-help-title">User roles</h2>
        <div class="admin-role-help-copy">
          <section>
            <h3>Manager</h3>
            <p>Managers can update existing providers, programs, sites, contacts, setup codes, and device access. They can generate compliance letters, enroll devices, and revoke device access.</p>
          </section>
          <section>
            <h3>Supervisor</h3>
            <p>Supervisors can do everything a Manager can. They can also manage users, create and deactivate records, run bulk imports, and change a site's Site manager or lead program.</p>
          </section>
        </div>
      </div>
      <div class="places-modal__actions">
        <button class="btn-primary" value="close">Close</button>
      </div>
    </form>
  </dialog>`;
}

function adminUserLifecycleStatus(user) {
  if (user.lifecycleStatus) return user.lifecycleStatus;
  if (user.enabled === false || user.status === "suspended") return "suspended";
  return ["FORCE_CHANGE_PASSWORD", "UNCONFIRMED", "invited"].includes(
    user.status,
  )
    ? "invited"
    : "active";
}
