import { actionRequired, wrapPrerequisite } from "./action-required.js";
import { t } from "../../frontend/src/i18n/i18n.js";
import { matchRoute, navigate } from "./router.js";

const records = new Set([
  "site",
  "manager",
  "provider",
  "program",
  "provider-manager",
  "manager-new",
]);
const targets = new Map(
  Object.entries({
    name: '[name="site-name"]',
    address: "[data-edit-address], [data-address-editor] wa-input",
    manager:
      "#manager-membership-form [data-manager-search], #create-site-manager",
    contact: "#site-managers-title",
    public: '[name="public-contact-email"]',
    department: '[name="managing-city-department"]',
    programManager: "#add-compliance-manager",
    first: '[name="manager-first-name"]',
    last: '[name="manager-last-name"]',
    email: '[name="manager-email"]',
    surname: '[name="lastName"]',
    profile: '[name="firstName"]',
    phone: '[name="phone"]',
    terms: "#compliance-title",
    assignments: "[data-assigned-site-search]",
    sites: "#program-sites-title",
    history: "details.table-disclosure summary",
    primary: "[data-edit-program-staff]",
  }),
);
/** @param {Element} root @param {string} field */
export function focusCorrection(root, field) {
  const selector = targets.get(field);
  if (!selector) return;
  let target = /** @type {HTMLElement|null} */ (root.querySelector(selector));
  if (!target) return;
  if (target.matches("[data-edit-address]")) {
    target.click();
    target =
      /** @type {HTMLElement} */ (
        root.querySelector("[data-address-editor] wa-input")
      ) ?? target;
  }
  if (field === "history") target.parentElement?.setAttribute("open", "");
  const cue = document.createElement("span");
  cue.className = "correction-cue";
  cue.role = "status";
  cue.textContent = t(
    target.matches(":disabled,[disabled]") ||
      target.closest('[data-read-only="true"]')
      ? "admin.fix.readOnly"
      : "admin.fix.cue",
  );
  target.before(cue);
  if (!target.matches("button,input,summary,wa-input,wa-select"))
    target.tabIndex = -1;
  target.setAttribute("data-correction-focus", "");
  target.scrollIntoView?.({ block: "center" });
  target.focus({ preventScroll: true });
  window.setTimeout(() => {
    cue.remove();
    target?.removeAttribute("data-correction-focus");
  }, 5000);
}

/** Origins are captured from the live app only. Never follow an arbitrary return URL.
 * @param {HTMLElement} app */
export function managementReturn(app) {
  /** @type {Map<number,{path:string,label:string,scroll:number,parent?:number,to:string}>} */
  const origins = new Map();
  let id = 0;
  const current = () => {
    const o = origins.get(history.state?.managementOrigin);
    return o?.to === location.pathname ? o : undefined;
  };
  function back() {
    const origin = current();
    if (!origin) return false;
    navigate(origin.path, {
      state: {
        managementOrigin: origin.parent,
        returnScroll: origin.scroll,
        filtersApplied: true,
      },
    });
    return true;
  }
  return {
    clear() {
      origins.clear();
    },
    back,
    /** @param {string} path */
    backTo(path) {
      return current()?.path === path && back();
    },
    /** @param {Element} link @param {string} path */
    follow(link, path) {
      const origin = current();
      if (origin && path === origin.path) return back();
      if (
        !link.closest("main") ||
        link.closest(".entity-breadcrumb, .admin-nav") ||
        !path.startsWith("/") ||
        path.startsWith("//")
      )
        return false;
      const url = new URL(path, location.origin);
      const from = matchRoute(location.pathname),
        to = matchRoute(url.pathname);
      if (url.origin !== location.origin) return false;
      const correction = link.hasAttribute("data-correction");
      if (
        !correction &&
        (!records.has(to.name) ||
          (!records.has(from.name) &&
            ![
              "sites",
              "managers",
              "programs",
              "providers",
              "provider-managers",
            ].includes(from.name)))
      )
        return false;
      if (!correction && location.pathname === url.pathname) {
        if (!origin) return false;
        navigate(path, {
          state: { managementOrigin: history.state.managementOrigin },
        });
        return true;
      }
      const label =
        (location.pathname === url.pathname
          ? app.querySelector(".entity-tabs [aria-current=page]")?.textContent
          : null) || app.querySelector("main h1")?.textContent?.trim();
      if (!label) return false;
      if (origins.size >= 100)
        origins.delete(/** @type {number} */ (origins.keys().next().value));
      const pathHere = location.pathname + location.search;
      origins.set(++id, {
        path: pathHere,
        label,
        scroll: window.scrollY,
        parent: history.state?.managementOrigin,
        to: url.pathname,
      });
      navigate(path, { state: { managementOrigin: id } });
      return true;
    },
    /** @param {HTMLElement} page */
    render(page) {
      const origin = current();
      const trail = page.querySelector(".entity-breadcrumb");
      if (origin && trail) {
        const list = trail.querySelector("ol");
        const link = document.createElement("a");
        link.href = origin.path;
        link.dataset.route = "";
        link.textContent = origin.label;
        if (list) {
          for (const old of list.querySelectorAll(".entity-breadcrumb__parent"))
            old.remove();
          const parent = document.createElement("li");
          parent.className = "entity-breadcrumb__parent";
          const sep = document.createElement("span");
          sep.setAttribute("aria-hidden", "true");
          sep.textContent = "›";
          parent.append(sep, link);
          if (
            matchRoute(origin.path.split("?")[0]).id ||
            origin.path.startsWith("/insights")
          )
            list.lastElementChild?.before(parent);
          else list.firstElementChild?.replaceChildren(link);
        } else trail.replaceChildren(link);
      }
      if (origin) {
        const backLink = page.querySelector("a.site-back-link[data-route]");
        if (backLink) {
          backLink.setAttribute("href", origin.path);
          backLink.textContent = t("admin.fix.return", { name: origin.label });
        }
        const form = page.querySelector(
          "#new-site-record-form, #new-site-program-form, #site-manager-record-form, #site-details-form, #site-oversight-form, #provider-details-form, #program-details-form, #provider-manager-record-form, #my-profile-form",
        );
        const controls = form?.querySelector(
          "[data-save-button], [data-save-site-details], #new-site-program-form button[type=submit], #new-site-record-form button[type=submit]",
        );
        if (controls && !form?.querySelector("[data-return-cancel]")) {
          const cancel =
            form?.querySelector(".row a.btn-secondary[data-route]") ??
            document.createElement("a");
          cancel.setAttribute("href", origin.path);
          cancel.setAttribute("data-route", "");
          cancel.setAttribute("data-return-cancel", "");
          cancel.className = "btn-secondary";
          cancel.textContent = t("common.cancel");
          if (!cancel.isConnected) controls.after(cancel);
        }
      }
      const fix = new URLSearchParams(location.search).get("fix");
      if (fix)
        requestAnimationFrame(() => {
          if (
            page.isConnected &&
            new URLSearchParams(location.search).get("fix") === fix
          )
            focusCorrection(page, fix);
        });
      else if (typeof history.state?.returnScroll === "number") {
        const scroll = history.state.returnScroll;
        requestAnimationFrame(() => {
          if (page.isConnected && history.state?.returnScroll === scroll)
            window.scrollTo(0, scroll);
        });
      }
    },
  };
}
/** @param {Element} page */
export function returnAfterSave(page) {
  if (!page.isConnected) return false;
  const app = /** @type {any} */ (page.closest("admin-app"));
  if (!app?.returns) return false;
  return app.returns.back();
}

/** Add help to a failed action without replacing the user's form.
 * @param {Element | null} anchor
 * @param {"addSite"|"assignments"|"history"|"primary"|"sites"|"staff"} key
 * @param {string} path
 * @param {{label:string,path:string}[]} [related]
 */
export function correctionLink(anchor, key, path, related = []) {
  if (!anchor?.isConnected) return;
  const entries = path
    ? [{ label: t("admin.fix." + key), path }, ...related]
    : related;
  const links = entries.map((entry) => {
    const link = document.createElement("a");
    link.textContent = entry.label;
    link.href = entry.path;
    link.dataset.route = "";
    link.dataset.correction = "";
    return link;
  });
  if (anchor.matches("[data-form-save-error]")) {
    wrapPrerequisite(anchor, links);
    return;
  }
  const messages = {
    addSite: "admin.errors.providerNoSites",
    assignments: "admin.managers.archiveActiveAssignments",
    history: "admin.enrollment.alreadyActive",
    primary: "admin.programs.reassignPrimaryBeforeRemoval",
    sites: "admin.errors.programHasSites",
    staff: "admin.errors.staffContact",
  };
  const target = anchor.matches("li")
    ? (anchor.querySelector(".contact-list__actions") ??
      anchor.firstElementChild)
    : (anchor.closest(".panel__head") ?? anchor);
  if (!target) return;
  if (target.previousElementSibling?.matches(".action-required"))
    target.previousElementSibling.remove();
  target.insertAdjacentHTML(
    "beforebegin",
    actionRequired(
      t(messages[key]),
      links.map((link) => link.outerHTML),
    ),
  );
}
