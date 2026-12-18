import { t, hasKey } from "../../frontend/src/i18n/i18n.js";
import { escapeHtml as h } from "./dom.js";
import { adminApi } from "./services/admin-api.js";
import { navigate, currentRoute } from "./router.js";

import {
  filterPages as pages,
  filterFields as fields,
} from "../../frontend/src/domain/admin-filters.js";
const pageKey = () => {
  const { name, id } = currentRoute();
  if (name === "system-status" && id === "checks") return "status-checks";
  if (
    name === "training" &&
    !id &&
    new URLSearchParams(location.search).get("view") === "progress"
  )
    return "training-progress";
  return name === "insights-activity" ? id : pages.has(name) ? name : "";
};
/** Update a list in place without unloading an editor or losing focus.
 * @param {HTMLElement} page
 * @param {Record<string,string|null>} changes
 */
export function updateListFilters(page, changes) {
  const query = new URLSearchParams(location.search);
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) query.delete(key);
    else query.set(key, value);
  }
  history.replaceState(
    history.state,
    "",
    location.pathname + (query.size ? "?" + query : ""),
  );
  page.dispatchEvent(
    new CustomEvent("page-rendered", {
      bubbles: true,
      detail: location.pathname + location.search,
    }),
  );
}
function params() {
  const search = new URLSearchParams(location.search);
  for (const key of [...search.keys()])
    if (!fields.has(key)) search.delete(key);
  return search;
}
/** @param {HTMLElement} node */
export function savedTrend(node) {
  return /** @type {any} */ (node.closest("admin-app"))?.session.filters?.[
    "insights-trends"
  ]?.trend;
}

/** @param {HTMLElement} app @param {import("./admin-session.js").AdminSession} session */
export function filterMemory(app, session) {
  let pending = Promise.resolve();
  let restored = "";
  let remembered = new URLSearchParams();
  /** Drop revoked choices only after the corresponding list has loaded.
   * Never change a choice explicitly supplied in a link or edited since arrival.
   * @param {Record<string, {value:string}[]>} lists */
  function validate(lists) {
    const query = new URLSearchParams(location.search);
    let changed = false;
    for (const [key, options] of Object.entries(lists)) {
      const value = remembered.get(key);
      if (!value || query.get(key) !== value) continue;
      const allowed = new Set(options.map((o) => o.value));
      const next =
        key === "siteIds"
          ? value
              .split(",")
              .filter((id) => allowed.has(id))
              .join(",")
          : allowed.has(value)
            ? value
            : "";
      if (next === value) continue;
      if (next) query.set(key, next);
      else query.delete(key);
      changed = true;
    }
    if (!changed) {
      draw();
      return;
    }
    const path = location.pathname + (query.size ? "?" + query : "");
    history.replaceState({ ...history.state, filtersApplied: true }, "", path);
    save();
    navigate(path, { replace: true, state: history.state });
  }
  /** @param {any} [trend] */
  function save(trend) {
    const page = pageKey(),
      filters = session.filters;
    if (!filters || !page) return;
    const query = params().toString();
    const value = { query, ...(trend ? { trend } : {}) };
    const previous = filters[page];
    if (
      (previous?.query ?? "") === query &&
      JSON.stringify(
        previous?.trend,
        Object.keys(previous?.trend ?? {}).sort(),
      ) === JSON.stringify(trend, Object.keys(trend ?? {}).sort())
    )
      return;
    filters[page] = value;
    pending = pending.then(async () => {
      if (session.filters !== filters) return;
      try {
        await adminApi.saveFilters({ page, ...value });
        if (pageKey() === page && session.filters === filters)
          app.querySelector("[data-filter-warning]")?.remove();
      } catch {
        if (session.filters === filters && filters[page] === value) {
          if (pageKey() !== page || app.querySelector("[data-filter-warning]"))
            return;
          const warning = document.createElement("p");
          warning.dataset.filterWarning = "";
          warning.role = "alert";
          warning.textContent = t("admin.filters.failed");
          app.querySelector("[data-filter-memory]")?.after(warning);
        }
      }
    });
  }
  function draw() {
    const page = pageKey();
    if (!page) return;
    const host = app.querySelector(
      ".admin-user-filter, #policy-search, #insights-history-type, .status-filters, [data-progress-search], #directory-search, #insights-page .insights__controls, #insights-page .trends__scope, #insights-page [data-region=period]",
    );
    if (!host) return;
    let bar = app.querySelector("[data-filter-memory]");
    if (!bar) {
      bar = document.createElement("div");
      bar.setAttribute("data-filter-memory", "");
      bar.setAttribute("role", "group");
      bar.setAttribute("aria-label", t("admin.filters.active"));
      host.after(bar);
    }
    const search = params();
    const chips = [];
    for (const [key, value] of search) {
      if (["from", "to"].includes(key) || (key === "dir" && search.has("sort")))
        continue;
      if (
        page === "sites" &&
        key === "manager" &&
        !value &&
        session.role !== "compliance-manager"
      )
        continue;
      const option = Array.from(
        app.querySelectorAll(
          `[data-filter="${key}"] wa-option, [name="${key}"] wa-option, #activity-site wa-option, #activity-type wa-option`,
        ),
      ).find((o) => o.getAttribute("value") === value && value);
      const siteLabel =
        page === "insights-site" &&
        ["responseState", "severityBand", "concern"].includes(key)
          ? value
              .split(",")
              .map((v) => {
                const id =
                  "admin.insights." +
                  (key === "responseState"
                    ? "response"
                    : key === "severityBand"
                      ? "severity"
                      : "concern") +
                  "." +
                  v;
                return hasKey(id) ? t(id) : v;
              })
              .join(", ") ||
            t(
              key === "responseState"
                ? "admin.filters.noResponses"
                : "admin.filters.noSeverities",
            )
          : "";
      const name =
        siteLabel ||
        (page === "status-checks" && ["finished", "unfinished"].includes(value)
          ? app.querySelector("#status-filter-" + value)?.textContent || value
          : key === "period" && value === "custom"
            ? [search.get("from"), search.get("to")].join(" – ")
            : key === "show" && value === "all"
              ? t("admin.insights.show.all")
              : option?.textContent?.trim() ||
                value ||
                t("admin.filters.allManagers"));
      chips.push(
        `<button class="btn-secondary" type="button" data-drop-filter="${h(key)}" aria-label="${h(t("admin.filters.remove", { name }))}">${h(name)} <span aria-hidden="true">×</span></button>`,
      );
    }
    const trend = page === "insights-trends" && savedTrend(app);
    if (trend)
      for (const k of ["action", "resolutionAction", "careType"])
        if (trend[k]) {
          const select = app.querySelector(
            `[data-trend-filter="${k === "action" ? "actions" : k === "careType" ? "care" : "resolution"}"]`,
          );
          const name =
            Array.from(select?.querySelectorAll("option,wa-option") ?? []).find(
              (o) => o.getAttribute("value") === trend[k],
            )?.textContent || trend[k];
          chips.push(
            `<button type="button" class="btn-secondary" data-drop-filter="${k}" aria-label="${h(t("admin.filters.remove", { name }))}">${h(name)} ×</button>`,
          );
        }
    bar.innerHTML =
      chips.length || trend
        ? chips.join("") +
          `<button type="button" class="btn-text" data-drop-filter="*">${h(t("admin.filters.reset"))}</button>`
        : "";
  }
  return {
    restore() {
      restored = "";
      remembered = new URLSearchParams();
      const page = pageKey();
      const saved = session.filters?.[page]?.query;
      if (!page || !saved || history.state?.filtersApplied) return;
      const current = new URLSearchParams(location.search);
      if (
        [...current.keys()].some(
          (k) => fields.has(k) && !["period", "from", "to"].includes(k),
        )
      )
        return;
      const explicit = current.has("period");
      for (const [k, v] of new URLSearchParams(saved))
        if (
          fields.has(k) &&
          !(explicit && ["period", "from", "to"].includes(k))
        ) {
          current.set(k, v);
          remembered.set(k, v);
        }
      history.replaceState(
        { ...history.state, filtersApplied: true },
        "",
        location.pathname + "?" + current,
      );
      restored = location.pathname + location.search;
    },
    validate,
    draw() {
      const lists = Object.fromEntries(
        [...app.querySelectorAll(".directory-filters wa-select[name]")].map(
          (select) => [
            select.getAttribute("name"),
            [...select.querySelectorAll("wa-option")].map((o) => ({
              value: o.getAttribute("value"),
            })),
          ],
        ),
      );
      validate(lists);
    },
    changed() {
      if (!pageKey()) return;
      if (restored !== location.pathname + location.search)
        save(pageKey() === "insights-trends" ? savedTrend(app) : undefined);
      restored = "";
      draw();
    },
    /** @param {any} trend */
    trend(trend) {
      save(trend);
      draw();
    },
    /** @param {string} key */
    remove(key) {
      if (pageKey() === "policies") {
        const search = /** @type {any} */ (app.querySelector("#policy-search"));
        if (search) {
          search.value = "";
          search.dispatchEvent(new Event("input", { bubbles: true }));
          return;
        }
      }
      const query = new URLSearchParams(location.search);
      for (const k of fields)
        if (
          key === "*" ||
          key === k ||
          (key === "responseState" && k === "concern") ||
          (key === "period" && ["from", "to"].includes(k)) ||
          (key === "sort" && k === "dir")
        )
          query.delete(k);
      history.replaceState(
        { ...history.state, filtersApplied: true },
        "",
        location.pathname + (query.size ? "?" + query : ""),
      );
      const trend =
        pageKey() === "insights-trends" && key !== "*"
          ? { ...savedTrend(app) }
          : {};
      delete trend[key];
      save(Object.keys(trend).length ? trend : undefined);
      navigate(location.pathname + location.search, {
        replace: true,
        state: { filtersApplied: true },
      });
    },
  };
}
