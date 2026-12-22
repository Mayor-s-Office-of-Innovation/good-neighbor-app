// Admin users and My profile actions, keyed by event type and control selector.
// <admin-users-page> listens once per event type, so a redraw can't drop or double a handler.
import { updateListFilters } from "../../filter-memory.js";
import { asForm } from "../../dom.js";
import { showFormSaveError, syncDirtyForm } from "../../form-state.js";
import { addExtension, removeExtension } from "../../phone-extension.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { withSaveFeedback } from "../../save-feedback.js";
import {
  adminInvitationError,
  adminUserResults,
} from "./admin-user.templates.js";

/**
 * @typedef {import("./admin-users-page.js").AdminUsersPageElement} AdminUsersPageElement
 * @typedef {(page: AdminUsersPageElement, control: HTMLElement, event: Event) => void} AdminUserAction
 */

/** Keep controls mounted so typing and selecting filters retain focus.
 * @param {AdminUsersPageElement} page @param {boolean} [typing] */
function filterUsers(page, typing = false) {
  const state = page.state;
  const results = page.querySelector("#admin-user-results");
  const clear = page.querySelector("#clear-admin-user-search");
  if (results) results.innerHTML = adminUserResults(state.adminUsers, state);
  if (page.pendingUserActions.size) page.syncPendingUserActions();
  if (clear instanceof HTMLElement) clear.hidden = !state.adminUserSearch;
  page.searchDebounce.cancel();
  if (typing) page.searchDebounce.schedule();
  else saveUserFilters(page);
}

/** @param {AdminUsersPageElement} page */
export function saveUserFilters(page) {
  const state = page.state;
  updateListFilters(page, {
    q: state.adminUserSearch.trim() || null,
    userRole:
      state.adminUserRoleFilter === "all" ? null : state.adminUserRoleFilter,
    userStatus:
      state.adminUserStatusFilter === "all"
        ? null
        : state.adminUserStatusFilter,
  });
}

/** @type {Record<string, Record<string, AdminUserAction>>} */
export const adminUserEvents = {
  click: {
    "#clear-admin-user-search": (page) => {
      const input = /** @type {any} */ (
        page.querySelector("#admin-user-search")
      );
      input.value = page.state.adminUserSearch = "";
      input.focus();
      filterUsers(page);
    },
    "#show-admin-role-help": (page) =>
      page.querySelector("#admin-role-help-dialog")?.showModal(),
    "[data-admin-user-action]": (page, button) =>
      page.runAdminUserAction(/** @type {HTMLButtonElement} */ (button)),
    "[data-add-extension]": (page, button) => addExtension(button),
    "[data-remove-extension]": (page, button) => removeExtension(button),
  },
  submit: {
    "#admin-user-form": (page, control, event) => {
      event.preventDefault();
      const form = asForm(control);
      if (!form.querySelector('[name="email"]').reportValidity()) return;
      const ensureLookup = page.ensureInvitationLookup;
      void withSaveFeedback(
        form,
        async () => {
          await ensureLookup?.();
          if (!form.isConnected || !form.reportValidity()) return;
          return page.inviteAdministrator(form);
        },
        {
          savingLabel: t("admin.users.sending"),
          onError: (error) =>
            showFormSaveError(form, adminInvitationError(error)),
        },
      );
    },
    "#my-profile-form": (page, form, event) => {
      event.preventDefault();
      void page.saveMyProfile(asForm(form));
    },
  },
  input: {
    "#admin-user-search": (page, input) => {
      page.state.adminUserSearch = /** @type {any} */ (input).value;
      filterUsers(page, true);
    },
    "[data-dirty-form]": (page, form) => syncDirtyForm(asForm(form)),
  },
  change: {
    "#admin-user-status-filter": (page, select) => {
      page.state.adminUserStatusFilter = String(
        /** @type {any} */ (select).value || "all",
      );
      filterUsers(page);
    },
    "#admin-user-role-filter": (page, select) => {
      page.state.adminUserRoleFilter =
        /** @type {any} */ (select).value || "all";
      filterUsers(page);
    },
    "[data-admin-role]": (page, select) =>
      page.changeAdminRole(/** @type {any} */ (select)),
    "[data-dirty-form]": (page, form) => syncDirtyForm(asForm(form)),
  },
};
