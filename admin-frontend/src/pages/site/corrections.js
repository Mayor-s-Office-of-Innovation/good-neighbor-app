import { actionRequired } from "../../action-required.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml as h } from "../../dom.js";
import { canEditSite } from "../../site-permissions.js";

/** @param {any} manager */
export function readyRecipient(manager) {
  return (
    manager.status !== "inactive" &&
    manager.firstName?.trim() &&
    manager.lastName?.trim() &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(manager.email ?? "")
  );
}

/** @param {import("../../admin-types.js").AdminState} state */
export function blockers(state) {
  const site = state.site;
  const path = "/sites/" + encodeURIComponent(site.siteId);
  const editable = canEditSite(state);
  const supervisor = state.capabilities.createEntities === true;
  /** @type {string[]} */
  const items = [];
  /** @param {string} key @param {string} path @param {boolean} [allowed] @param {string} [name] */
  function add(key, path, allowed = editable, name = "") {
    const label = h(t("admin.fix." + key, { name }));
    items.push(
      allowed
        ? `<a href="${h(path)}" data-route data-correction>${label}</a>`
        : `${label}. ${h(t("admin.fix.supervisor"))}`,
    );
  }
  if (!site.name?.trim()) add("name", path + "?section=details&fix=name");
  if (!site.address?.trim())
    add("address", path + "?section=details&fix=address");
  if (!site.oversight?.managingCityDepartment?.trim())
    add("department", path + "?section=oversight&fix=department");
  const managers = state.assignedUsers.filter((m) => m.status !== "inactive");
  if (!managers.length) add("manager", path + "?section=details&fix=manager");
  else if (!managers.some(readyRecipient)) {
    for (const m of managers) {
      const id = m.personId || m.userId;
      const name =
        m.name ||
        [m.firstName, m.lastName].filter(Boolean).join(" ") ||
        m.email ||
        t("admin.breadcrumb.manager");
      const target =
        "/managers/" +
        encodeURIComponent(id) +
        "?returnSite=" +
        encodeURIComponent(site.siteId) +
        "&fix=";
      if (!m.firstName?.trim())
        add("first", target + "first", editable && !!id, name);
      if (!m.lastName?.trim())
        add("last", target + "last", editable && !!id, name);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m.email ?? ""))
        add("email", target + "email", supervisor && !!id, name);
    }
  }
  const profile = state.profile;
  if (
    editable &&
    profile &&
    (!profile.firstName?.trim() ||
      !profile.lastName?.trim() ||
      profile.phone === "")
  ) {
    const field = !profile.firstName?.trim()
      ? "profile"
      : !profile.lastName?.trim()
        ? "surname"
        : "phone";
    add("profile", "/profile?fix=" + field);
  }
  if (
    !supervisor &&
    !state.assignedComplianceManagers.some(
      (m) =>
        m.status !== "inactive" && m.managerId === profile?.directoryUserId,
    ) &&
    !editable
  )
    add(
      "programManager",
      path + "?section=oversight&fix=programManager",
      false,
    );
  return items.length
    ? actionRequired(
        t("admin.fix.intro"),
        items,
        "perimeter-checks-prerequisite-error",
      )
    : "";
}
