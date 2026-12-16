import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "../../dom.js";
import { managerRoles } from "../person-roles.js";

export function managerAssignmentSearch(
  people,
  providerManagers,
  label,
  action,
) {
  return `<div class="manager-assignment-search">
    <wa-input data-manager-search type="search" label="${escapeHtml(label)}" placeholder="${escapeHtml(t("admin.siteManagers.searchPlaceholder"))}" autocomplete="off" with-clear></wa-input>
    <input type="hidden" name="manager-user-id" value="">
    <p class="muted" role="status" data-manager-search-status></p>
    <ul class="manager-search-results" data-manager-search-results hidden>
      ${people
        .map((person) => {
          const name =
            [person.firstName, person.lastName].filter(Boolean).join(" ") ||
            person.name ||
            person.email;
          const option = [
            name,
            ...managerRoles(person, providerManagers),
            person.email,
          ]
            .filter(Boolean)
            .join(" · ");
          return `<li hidden><button class="btn-outline" type="button" data-manager-option="${escapeHtml(person.userId)}" data-manager-search-text="${escapeHtml(option.toLocaleLowerCase())}">${escapeHtml(option)}</button></li>`;
        })
        .join("")}
    </ul>
  </div>
  <div class="manager-membership-actions" data-manager-membership-actions hidden>
    <button class="btn-primary" type="submit">${escapeHtml(action)}</button>
    <button class="btn-outline" type="button" data-cancel-manager-assignment>${escapeHtml(t("common.cancel"))}</button>
  </div>`;
}
