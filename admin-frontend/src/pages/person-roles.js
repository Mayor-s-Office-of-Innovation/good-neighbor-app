import { t } from "../../../frontend/src/i18n/i18n.js";

/** Use active provider memberships rather than primary provider affiliation. */
export function managerRoles(person, providerManagers = []) {
  const email = person.email?.trim().toLowerCase();
  const providerManager = providerManagers.some(
    (manager) =>
      manager.status === "active" &&
      (manager.personId
        ? manager.personId === person.personId
        : email && manager.email?.trim().toLowerCase() === email),
  );
  return [
    person.siteManager && t("admin.managers.roleSite"),
    providerManager && t("admin.managers.roleProvider"),
  ].filter(Boolean);
}
