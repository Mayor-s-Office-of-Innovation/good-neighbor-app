import { trendReportControl, trendReportButton } from "./trend-report.js";
import { ACTIONS } from "../../../../frontend/src/domain/trend-series.js";
import { savedTrend } from "../../filter-memory.js";
import { bindDataNotes } from "./data-notes.js";
import { severityGuide } from "./issue-explanation.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml as h } from "../../dom.js";
import { adminApi } from "../../services/admin-api.js";
import {
  periodApiParams,
  periodOf,
  periodSearch,
  readPeriod,
} from "./insights-query.js";
import { reportSignInError, sessionOf } from "./insights-session.js";
import {
  drawPeriodControl,
  failedView,
  failureText,
  focusSoon,
  formatCount,
  freshnessView,
  periodAlertRow,
  periodClicked,
  showLoaded,
  showLoading,
} from "./insights.templates.js";
import {
  CARE_KINDS,
  careOptions,
  activityWord,
} from "./logged-activity.templates.js";
import {
  chartData,
  loggedActivityCharts,
  trendCharts,
} from "./trends-charts.js";

const GROUPS = [
  "neighborhood",
  "managerId",
  "programId",
  "providerId",
  "department",
];
// The Trends API allows up to 50 individually chosen Sites and 50 values per group.
const LIMIT = 50;

/** @typedef {{ siteId: string, name: string | null, neighborhood: string | null } & Record<string, string | null>} Site */
/** @typedef {{value: string, sites: number}} GroupOption */
/** @typedef {{ sites: Site[], groups: Record<string, GroupOption[]> }} ScopeOptions */
/** @typedef {{ checked: boolean, value: string, disabled: boolean } & HTMLElement} Control */
/** @typedef {import("./insights-query.js").Period} Period */

/** @param {string} key @param {Record<string, string>} [params] */
const word = (key, params) => h(t(`admin.insights.trend.${key}`, params));
/** @param {string} key */
const groupLabel = (key) =>
  key === "neighborhood" ? word(key) : h(t(`admin.insights.field.${key}`));

export class InsightsTrends extends HTMLElement {
  /** @type {Record<string, any> | null} */
  reply = null;
  /** @type {ScopeOptions | null} */
  options = null;
  /** @type {Record<string, Map<string, string>>} */
  names = {};
  /** @type {Record<string, string[]>} */
  groups = {};
  /** @type {Set<string>} */
  siteIds = new Set();
  /** @type {AbortController | undefined} */
  request;
  /** @type {{groups:Record<string,string[]>,siteIds:Set<string>} | null} */
  draft = null;
  selectedOnly = false;
  get picks() {
    return this.draft ?? this;
  }
  get dialog() {
    return /** @type {HTMLDialogElement} */ (
      this.querySelector("#trend-editor")
    );
  }
  remember() {
    const trend = Object.fromEntries(
      Object.entries(this.groups).filter(([, v]) => v.length),
    );
    if (this.siteIds.size) trend.site = [...this.siteIds];
    const settings = {
      ...trend,
      ...(this.action ? { action: this.action } : {}),
      ...(this.resolutionAction
        ? { resolutionAction: this.resolutionAction }
        : {}),
      ...(this.careType ? { careType: this.careType } : {}),
    };
    /** @type {any} */ (this.closest("admin-app"))?.filters.trend(
      Object.keys(settings).length ? settings : undefined,
    );
  }
  group = GROUPS[0];
  scopeMode = "group";
  optionsLoading = false;
  search = "";
  action = "";
  resolutionAction = "";
  careType = "";

  connectedCallback() {
    this.period = readPeriod(location.search);
    this.periodKind = this.period?.kind ?? "month";
    this.periodError = "";
    this.innerHTML = `
      <div data-region="freshness">${freshnessView(null)}</div>
      ${periodAlertRow()}
      <section class="trends__scope" aria-label="${word("scope")}">
        <div class="insights__crow trends__scope-bar">
          <span class="insights__clabel">${word("scope")}</span>
          <div class="insights__cbody">
            <strong data-region="count" aria-live="polite"></strong>
            <div class="trends__pills" data-region="pills"></div>
            <button type="button" id="trend-edit" class="btn-secondary" aria-haspopup="dialog"
              aria-controls="trend-editor">${word("edit")}</button>
          </div>
        </div>
        <dialog id="trend-editor" class="trends__editor" aria-label="${word("scope")}">
          <div class="insights__ptabs" role="group" aria-label="${word("scope")}">
            <button type="button" class="btn-plain" data-scope-mode="group" aria-controls="trend-by-group" aria-pressed="${this.scopeMode === "group"}">${word("byGroup")}</button>
            <button type="button" class="btn-plain" data-scope-mode="site" aria-controls="trend-by-site" aria-pressed="${this.scopeMode === "site"}">${word("bySite")}</button>
          </div>
          <div data-region="scope-status"></div>
          <div id="trend-by-group" class="trends__scope-panel" hidden>
              <div class="insights__ptabs" role="group" aria-label="${word("byGroup")}">
                ${GROUPS.map(
                  (group) => `<button type="button" data-trend-group="${group}"
                  class="btn-plain" aria-pressed="${group === this.group}">${groupLabel(group)}</button>`,
                ).join("")}
              </div>
              <p class="trends__muted">${word("groupHelp")}</p>
              <div class="trends__options" data-region="group-list"></div>
          </div>
          <div id="trend-by-site" class="trends__scope-panel" hidden>
              <div class="trends__list-head">
              <div role="group" class="insights__ptabs" aria-label="${word("bySite")}">
              <button type="button" class="btn-plain" data-site-view="all" aria-pressed="true">${word("allSites")}</button>
              <button type="button" class="btn-plain" data-site-view="selected" aria-pressed="false">${word("selected")}</button></div>
              <span data-region="picked" role="status"></span></div>
              <wa-input type="search" id="trend-site-search" maxlength="100" label="${word("search")}" ></wa-input>
              <div class="trends__list-head">
                <span data-region="showing"></span>
                <button type="button" class="btn-text" id="trend-add-shown"></button>
                <button type="button" class="btn-text" id="trend-clear-sites">${word("clearSites")}</button>
              </div>
              <div class="trends__options" data-region="site-list" tabindex="0" role="region" aria-label="${word("bySite")}"></div>
          </div>
          <div class="trends__editor-actions">
            <button type="button" class="btn-primary" id="trend-done">${word("apply")}</button>
            <button type="button" id="trend-cancel" class="btn-secondary">${h(t("common.cancel"))}</button>
            <button type="button" class="btn-text" id="trend-clear">${word("clear")}</button>
          </div>
        </dialog>
      </section>
      ${trendReportButton()}
      <div data-region="results"></div>`;
    bindDataNotes(this);
    this.report = trendReportControl(this);
    this.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.finish(false);
    });
    this.addEventListener("click", this.clicked);
    this.addEventListener("change", this.changed);
    this.addEventListener("input", this.typed);
    this.addEventListener("keydown", this.chartKeydown);
    this.addEventListener("focusin", this.selectPoint);
    drawPeriodControl(this, this.region("period"));
    this.drawScope();
    if (savedTrend(this)) {
      showLoading(this.region("results"));
      void this.loadOptions();
    } else {
      void this.loadOptions();
      void this.load();
    }
  }

  disconnectedCallback() {
    this.request?.abort();
    this.report?.destroy();
    this.querySelector("#trend-report-preview")?.remove();
    this.removeEventListener("click", this.clicked);
    this.removeEventListener("change", this.changed);
    this.removeEventListener("input", this.typed);
    this.removeEventListener("keydown", this.chartKeydown);
    this.removeEventListener("focusin", this.selectPoint);
  }

  /** @param {string} name @returns {HTMLElement} */
  region(name) {
    return /** @type {HTMLElement} */ (
      this.querySelector(`[data-region="${name}"]`)
    );
  }

  async loadOptions() {
    if (this.optionsLoading) return;
    this.optionsLoading = true;
    this.dialog.querySelector("#trend-done")?.setAttribute("disabled", "");
    const status = this.region("scope-status");
    const restoreRetryFocus = status.contains(document.activeElement);
    showLoading(status);
    const session = sessionOf(this);
    const [scope, names, programs] = await Promise.allSettled([
      adminApi.reportingScopeOptions({ include: "trend" }),
      session.names(),
      session.programOptions(),
    ]);
    this.optionsLoading = false;
    if (!this.isConnected) return;
    if (scope.status === "fulfilled") {
      const { sites = [], groups = {} } = scope.value;
      this.options = {
        groups,
        sites: [...sites].sort((a, b) =>
          (a.name || a.siteId).localeCompare(b.name || b.siteId),
        ),
      };
      const saved = savedTrend(this);
      if (saved && !this.reply) {
        for (const group of GROUPS) {
          const allowed = new Set(
            (groups[group] ?? []).map(
              (/** @type {GroupOption} */ x) => x.value,
            ),
          );
          this.groups[group] = (saved[group] ?? []).filter(
            (/** @type {string} */ v) => allowed.has(v),
          );
        }
        this.siteIds = new Set(
          sites
            .filter((/** @type {Site} */ site) =>
              saved.site?.includes(site.siteId),
            )
            .map((/** @type {Site} */ site) => site.siteId),
        );
        this.action = ACTIONS.includes(saved.action) ? saved.action : "";
        this.resolutionAction = ACTIONS.includes(saved.resolutionAction)
          ? saved.resolutionAction
          : "";
        this.careType = CARE_KINDS.includes(saved.careType)
          ? saved.careType
          : "";
        this.remember();
        void this.load();
      }
      this.dialog.querySelector("#trend-done")?.removeAttribute("disabled");
      if (this.draft)
        this.draft = {
          groups: structuredClone(this.groups),
          siteIds: new Set(this.siteIds),
        };
      showLoaded(status, "");
    } else {
      reportSignInError(this, scope.reason);
      if (savedTrend(this) && !this.reply)
        showLoaded(
          this.region("results"),
          failedView(
            failureText(scope.reason, t("admin.insights.trend.scopeLoadError")),
            "trend-options-retry",
          ),
        );
      showLoaded(
        status,
        failedView(
          failureText(scope.reason, t("admin.insights.trend.scopeLoadError")),
          "trend-scope-retry",
        ),
      );
    }
    if (names.status === "fulfilled") Object.assign(this.names, names.value);
    if (programs.status === "fulfilled")
      this.names.programId = new Map(
        programs.value.map(({ value, label }) => [value, label]),
      );
    this.drawScope();
    this.drawLists();
    this.drawScopeMode();
    if (restoreRetryFocus && document.activeElement === document.body)
      focusSoon(
        this.querySelector('button[data-scope-mode][aria-pressed="true"]'),
      );
  }

  drawScopeMode() {
    for (const button of this.querySelectorAll("[data-site-view]"))
      button.setAttribute(
        "aria-pressed",
        String(
          (button.getAttribute("data-site-view") === "selected") ===
            this.selectedOnly,
        ),
      );
    for (const button of this.querySelectorAll("button[data-scope-mode]")) {
      const active = button.getAttribute("data-scope-mode") === this.scopeMode;
      button.setAttribute("aria-pressed", String(active));
      this.querySelector(
        `#${button.getAttribute("aria-controls")}`,
      )?.toggleAttribute("hidden", !active || !this.options);
    }
  }

  async load() {
    // A period change can arrive before the saved scope has been validated.
    // loadOptions starts the request with the latest period once it is ready.
    if (!this.options && savedTrend(this)) return;
    this.reply = null;
    this.report?.draw();
    this.request?.abort();
    const request = new AbortController();
    this.request = request;
    const region = this.region("results");
    showLoading(region);
    try {
      const reply = await adminApi.reportingTrends(
        {
          ...periodApiParams(this.period),
          daily: true,
          includeActivity: true,
          scope: {
            ...(this.siteIds.size ? { siteIds: [...this.siteIds] } : {}),
            groups: this.groups,
          },
        },
        request.signal,
      );
      if (request.signal.aborted || !this.isConnected) return;
      this.reply = reply;
      this.report?.draw();
      this.region("freshness").innerHTML = freshnessView(reply.meta, false);
      drawPeriodControl(this, this.region("period"));
      if (!this.options) this.drawScope();
      this.drawCharts();
    } catch (err) {
      if (request.signal.aborted || !this.isConnected) return;
      reportSignInError(this, err);
      this.reply = null;
      this.region("freshness").innerHTML = freshnessView(null);
      drawPeriodControl(this, this.region("period"));
      showLoaded(
        region,
        failedView(failureText(err, t("admin.insights.trend.loadError"))),
      );
    }
  }

  /** @param {Period} period */
  periodPicked(period) {
    this.period = period;
    this.periodKind = period.kind;
    this.periodError = "";
    const query = periodSearch(period).toString();
    history.replaceState(
      history.state,
      "",
      `${location.pathname}${query ? `?${query}` : ""}`,
    );
    this.dispatchEvent(new CustomEvent("insights-url", { bubbles: true }));
    drawPeriodControl(this, this.region("period"));
    void this.load();
  }

  /** @param {string} group @param {string} value */
  label(group, value) {
    if (group === "site")
      return (
        this.options?.sites.find((site) => site.siteId === value)?.name || value
      );
    return this.names[group]?.get(value) ?? value;
  }

  drawScope() {
    const groups = Object.entries(this.groups).filter(
      ([, values]) => values.length,
    );
    const sites = this.options?.sites;
    const count = sites?.filter(
      (site) =>
        this.siteIds.has(site.siteId) ||
        (!this.siteIds.size && !groups.length) ||
        (groups.length &&
          groups.every(([group, values]) =>
            values.some((value) => value === site[group]),
          )),
    ).length;
    this.region("count").innerHTML =
      sites && count !== undefined
        ? word("count", {
            count: formatCount(count),
            total: formatCount(sites.length),
          })
        : this.reply
          ? word("countOnly", {
              count: formatCount(this.reply.scope.siteCount),
            })
          : "";
    const pills = [
      ...groups.flatMap(([group, values]) =>
        values.map((value) => ({
          group,
          value,
          label: `${groupLabel(group)}: ${h(this.label(group, value))}`,
        })),
      ),
      ...[...this.siteIds].map((value) => ({
        group: "site",
        value,
        label: h(this.label("site", value)),
      })),
    ];
    this.region("pills").innerHTML = pills
      .map(
        ({ group, value, label }) =>
          `<button type="button" class="btn-secondary trends__pill" data-remove-group="${group}"
        data-remove-value="${h(value)}" aria-label="${word("remove", { name: this.label(group, value) })}">${label}
        <span aria-hidden="true">×</span></button>`,
      )
      .join("");
  }

  /** @returns {Site[]} */
  matchingSites() {
    return (this.options?.sites ?? []).filter(
      ({ siteId, name, neighborhood }) =>
        (!this.selectedOnly || this.picks.siteIds.has(siteId)) &&
        ((name || siteId).toLocaleLowerCase().includes(this.search) ||
          (neighborhood ?? "").toLocaleLowerCase().includes(this.search)),
    );
  }

  drawLists() {
    const groupList = this.region("group-list");
    const values = this.picks.groups[this.group] ?? [];
    const options = [...(this.options?.groups[this.group] ?? [])].sort((a, b) =>
      this.label(this.group, a.value).localeCompare(
        this.label(this.group, b.value),
      ),
    );
    groupList.innerHTML = options.length
      ? options
          .map(
            ({ value, sites }) =>
              `<div class="trends__option"><wa-checkbox data-scope-group="${this.group}" value="${h(value)}"
        ${values.includes(value) ? "checked" : values.length >= LIMIT ? "disabled" : ""}>
        ${h(this.label(this.group, value))}</wa-checkbox><span>${formatCount(sites)}</span></div>`,
          )
          .join("")
      : `<p class="empty-state">${word("noOptions")}</p>`;
    this.drawSites();
  }

  drawSites() {
    const shown = this.matchingSites();

    this.region("site-list").innerHTML = shown.length
      ? shown
          .map(
            ({ siteId, name, neighborhood }) =>
              `<div class="trends__option"><wa-checkbox data-scope-site value="${h(siteId)}"
        ${this.picks.siteIds.has(siteId) ? "checked" : this.picks.siteIds.size >= LIMIT ? "disabled" : ""}>
        ${h(name || siteId)}</wa-checkbox><span>${h(neighborhood ?? "")}</span></div>`,
          )
          .join("")
      : `<p class="empty-state">${word("noOptions")}</p>`;
    const list = this.region("site-list");
    if (shown.length)
      list.insertAdjacentHTML(
        "beforeend",
        `<p class="trends__muted">${word("end")}</p>`,
      );
    list.scrollTop = 0;
    this.drawSiteCounts();
  }

  drawSiteCounts() {
    const matches = this.matchingSites();

    this.region("showing").innerHTML = word("showing", {
      count: formatCount(matches.length),
      total: formatCount(
        this.selectedOnly
          ? this.picks.siteIds.size
          : (this.options?.sites.length ?? 0),
      ),
    });
    this.region("picked").innerHTML = word("available", {
      count: formatCount(this.options?.sites.length ?? 0),
      selected: formatCount(this.picks.siteIds.size),
    });
    const add = /** @type {HTMLButtonElement} */ (
      this.querySelector("#trend-add-shown")
    );
    add.innerHTML = word("selectMatching", {
      count: formatCount(matches.length),
    });
    const pending = matches.filter(
      ({ siteId }) => !this.picks.siteIds.has(siteId),
    ).length;
    add.hidden = this.selectedOnly;
    if (pending + this.picks.siteIds.size > LIMIT)
      this.region("showing").innerHTML = word("tooMany", {
        limit: formatCount(LIMIT),
      });
    this.region("showing").setAttribute("role", "status");
    add.disabled = !pending || pending + this.picks.siteIds.size > LIMIT;
  }

  /** @param {import("../../../../frontend/src/domain/trend-series.js").Chart} chart */
  chartView(chart) {
    const { metric, points } = chart;
    const plot = chartData(chart);
    if (!this.reply || chart.unavailable || !points.length) return plot;
    const method = ["actions", "resolution", "severity", "category"].includes(
      metric,
    )
      ? `<details class="insights__explanation"><summary>${word("method")}</summary><p>${word(metric + "Method")}</p>${freshnessView(this.reply.meta, false)}</details>`
      : "";
    if (metric === "actions" || metric === "resolution") return plot + method;
    const { siteIds, siteCount } = this.reply.scope ?? {};
    if (!siteCount) return plot + method;
    const scoped =
      this.siteIds.size ||
      Object.values(this.groups).some((values) => values.length);
    const query = periodSearch(
      this.period ?? periodOf(this.reply.meta.interval),
    );
    // A drilldown is temporary. Saved Raw filters must neither narrow it nor be overwritten.
    query.set("fromTrend", "1");
    if (scoped) {
      if (siteIds?.length !== siteCount || siteCount > 100)
        return plot + method + `<p>${word("narrow")}</p>`;
      query.set("siteIds", siteIds.join(","));
    }
    const list =
      metric === "checks"
        ? "checks"
        : metric === "care"
          ? "proactive-care"
          : metric.startsWith("complaints")
            ? "complaints"
            : "issues";
    if (list === "checks") query.set("state", "completed");
    if (list === "issues") query.set("group", "created");
    if (list === "proactive-care" && this.careType)
      query.set("activityType", this.careType);
    if (query.toString().length > 4000)
      return plot + method + `<p>${word("narrow")}</p>`;
    return (
      plot +
      method +
      `<div class="trends__records"><a data-route data-records href="/insights/raw/${list}?${h(query.toString())}">${word("records")}</a>
    ${plot.includes("trends__day-target") ? `<span class="trends__muted" data-point-hint>${word("recordsHint")}</span><a data-route data-point-records hidden></a>` : ""}</div>`
    );
  }

  /** @param {Event} event */
  selectPoint = (event) => {
    const point = event.target;
    if (!(point instanceof Element) || !point.matches(".trends__day-target"))
      return;
    const region = point.closest("[data-trend-chart]");
    const all = region?.querySelector("a[data-records]");
    const link = region?.querySelector("a[data-point-records]");
    if (
      !(all instanceof HTMLAnchorElement) ||
      !(link instanceof HTMLAnchorElement)
    )
      return;
    const url = new URL(all.href);
    url.searchParams.set("period", "custom");
    url.searchParams.set("from", point.getAttribute("data-day") || "");
    url.searchParams.set("to", point.getAttribute("data-through") || "");
    link.href = url.pathname + url.search;
    link.textContent = t("admin.insights.trend.recordsDate", {
      date: point.getAttribute("data-date") || "",
    });
    region?.querySelector("[data-point-hint]")?.setAttribute("hidden", "");
    link.hidden = false;
  };

  drawCharts() {
    if (!this.reply) return;
    const { days, actionsAvailable } = this.reply;
    const charts = trendCharts(
      days,
      this.action,
      this.resolutionAction,
      actionsAvailable,
    ).concat(
      loggedActivityCharts(
        days,
        this.careType,
        Boolean(this.reply.activityStart),
      ),
    );
    showLoaded(
      this.region("results"),
      `<div class="trends__charts">${charts
        .map((chart) => {
          const filter =
            chart.metric === "actions" || chart.metric === "resolution";
          return `<section class="trends__chart" aria-labelledby="trend-${chart.metric}">
        <h2 id="trend-${chart.metric}">${word(chart.metric)}</h2>
        <p class="trends__muted">${word(`${chart.metric}Help`)}</p>
          ${chart.metric === "severity" ? severityGuide() : ""}
          ${
            filter && actionsAvailable
              ? `<wa-select size="small" class="trends__chart-filter" data-trend-filter="${chart.metric}"
            label="${word("filter")}">
            <wa-option value="all">${word("allActions")}</wa-option>
            ${ACTIONS.map((item) => `<wa-option value="${item}">${word(item)}</wa-option>`).join("")}
          </wa-select>`
              : ""
          }
        ${
          chart.metric === "care" && !chart.unavailable
            ? `<wa-select size="s" class="trends__chart-filter" data-trend-filter="care" label="${activityWord("activity.workType")}">${careOptions()}</wa-select>`
            : ""
        }
        <div data-trend-chart="${chart.metric}">${this.chartView(chart)}</div>
        </section>`;
        })
        .join("")}</div>`,
    );
    for (const control of this.querySelectorAll("[data-trend-filter]")) {
      const metric = control.getAttribute("data-trend-filter");
      /** @type {Control} */ (control).value =
        metric === "care"
          ? this.careType || "all"
          : (metric === "actions" ? this.action : this.resolutionAction) ||
            "all";
    }
    const { trendReturn, ...rest } = history.state ?? {};
    if (trendReturn) {
      history.replaceState(rest, "");
      const chart = [...this.querySelectorAll("[data-trend-chart]")].find(
        (el) => el.getAttribute("data-trend-chart") === trendReturn.metric,
      );
      const point = [
        ...(chart?.querySelectorAll(".trends__day-target") ?? []),
      ].find((el) => el.getAttribute("data-day") === trendReturn.day);
      const target = point ?? chart?.querySelector("[data-records]");
      if (target instanceof SVGElement || target instanceof HTMLElement)
        target.focus();
    }
  }

  openEditor() {
    this.draft = {
      groups: structuredClone(this.groups),
      siteIds: new Set(this.siteIds),
    };
    this.search = "";
    /** @type {Control} */ (this.querySelector("#trend-site-search")).value =
      "";
    this.selectedOnly = false;
    this.drawLists();
    this.drawScopeMode();
    this.dialog.showModal();
    /** @type {HTMLElement|null} */ (
      this.dialog.querySelector('button[data-scope-mode][aria-pressed="true"]')
    )?.focus();
  }
  /** @param {boolean} apply */
  finish(apply) {
    if (apply && this.draft) {
      this.groups = this.draft.groups;
      this.siteIds = this.draft.siteIds;
      this.drawScope();
      this.remember();
      void this.load();
    }
    this.draft = null;
    this.dialog.close();
    /** @type {HTMLElement} */ (this.querySelector("#trend-edit")).focus();
  }

  /** @param {KeyboardEvent} event */
  chartKeydown = (event) => {
    const day = /** @type {SVGElement} */ (event.target);
    if (!day.matches(".trends__day-target")) return;
    const group = day.parentElement;
    const plot = day.closest("svg");
    const adjacent = {
      ArrowLeft: group?.previousElementSibling,
      ArrowRight: group?.nextElementSibling,
      Home: plot?.querySelector(".trends__day-hover"),
      End: plot?.lastElementChild,
    }[event.key];
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = /** @type {SVGElement | null | undefined} */ (
      adjacent?.querySelector(".trends__day-target")
    );
    if (!next) return;
    day.tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  };

  /** @param {Event} event */
  clicked = (event) => {
    this.selectPoint(event);
    const records = /** @type {Element} */ (event.target).closest(
      "[data-records],[data-point-records]",
    );
    if (records) {
      const metric = records
        .closest("[data-trend-chart]")
        ?.getAttribute("data-trend-chart");
      const day = records.hasAttribute("data-point-records")
        ? new URL(
            /** @type {HTMLAnchorElement} */ (records).href,
          ).searchParams.get("from")
        : null;
      history.replaceState(
        { ...history.state, trendReturn: { metric, day } },
        "",
      );
      return;
    }
    const button = /** @type {Element} */ (event.target).closest("button");
    if (!button) return;
    if (button.id === "trend-report") return this.report?.open();
    if (periodClicked(this, button, this.region("period"))) return;
    if (button.id === "insights-retry") {
      if (!this.options) void this.loadOptions();
      return void this.load();
    }
    if (
      button.id === "trend-scope-retry" ||
      button.id === "trend-options-retry"
    )
      return void this.loadOptions();
    if (button.dataset.scopeMode) {
      this.scopeMode = button.dataset.scopeMode;
      this.drawScopeMode();
      return;
    }
    if (button.id === "trend-edit") return this.openEditor();
    if (button.id === "trend-done" || button.id === "trend-cancel")
      return this.finish(button.id === "trend-done");
    if (button.dataset.siteView) {
      this.selectedOnly = button.dataset.siteView === "selected";
      this.drawScopeMode();
      this.drawSites();
      return;
    }
    if (button.id === "trend-clear" || button.id === "trend-clear-sites") {
      if (!this.draft) return;
      if (button.id === "trend-clear") this.draft.groups = {};
      this.draft.siteIds.clear();
    } else if (button.id === "trend-add-shown") {
      if (!this.draft) return;
      for (const { siteId } of this.matchingSites())
        this.draft.siteIds.add(siteId);
    } else if (button.dataset.trendGroup) {
      this.group = button.dataset.trendGroup;
      for (const tab of this.querySelectorAll("[data-trend-group]"))
        tab.setAttribute("aria-pressed", String(tab === button));
      this.drawLists();
      return;
    } else if (button.dataset.removeGroup && button.dataset.removeValue) {
      this.setPick(
        button.dataset.removeGroup,
        button.dataset.removeValue,
        false,
      );
      /** @type {HTMLElement | null} */ (
        this.querySelector("#trend-edit")
      )?.focus();
    } else return;
    this.drawLists();
    if (!this.draft) {
      this.drawScope();
      this.remember();
      void this.load();
    }
  };

  /** @param {string} group @param {string} value @param {boolean} checked */
  setPick(group, value, checked) {
    if (group === "site") {
      if (checked && this.picks.siteIds.size < LIMIT)
        this.picks.siteIds.add(value);
      else if (!checked) this.picks.siteIds.delete(value);
      return;
    }
    const values = new Set(this.picks.groups[group] ?? []);
    if (checked && values.size < LIMIT) values.add(value);
    else if (!checked) values.delete(value);
    this.picks.groups[group] = [...values];
  }

  /** @param {Event} event */
  typed = (event) => {
    const control = /** @type {Control} */ (event.target);
    if (control.id !== "trend-site-search") return;
    this.search = control.value.trim().toLocaleLowerCase();
    this.drawSites();
  };

  /** @param {Event} event */
  changed = (event) => {
    const control = /** @type {Control} */ (event.target);
    const metric = control.dataset.trendFilter;
    if (metric === "care" && this.reply) {
      if (control.value !== "all" && !CARE_KINDS.includes(control.value))
        return;
      this.careType = control.value === "all" ? "" : control.value;
      const [chart] = loggedActivityCharts(
        this.reply.days,
        this.careType,
        Boolean(this.reply.activityStart),
      );
      const region = this.querySelector('[data-trend-chart="care"]');
      this.remember();
      if (region) region.innerHTML = this.chartView(chart);
      return;
    }
    if ((metric === "actions" || metric === "resolution") && this.reply) {
      // Resolve a DOM value to a predefined action before rendering markup.
      const action = ACTIONS.find((option) => option === control.value);
      if (!action && control.value !== "all") return;
      if (metric === "actions") this.action = action ?? "";
      else this.resolutionAction = action ?? "";
      const chart = trendCharts(
        this.reply.days,
        this.action,
        this.resolutionAction,
        this.reply.actionsAvailable,
      ).find((item) => item.metric === metric);
      const region = this.querySelector(
        metric === "actions"
          ? '[data-trend-chart="actions"]'
          : '[data-trend-chart="resolution"]',
      );
      this.remember();
      if (region && chart) region.innerHTML = this.chartView(chart);
      return;
    }
    const group =
      control.dataset.scopeGroup ||
      (control.hasAttribute("data-scope-site") ? "site" : "");
    if (!group) return;
    this.setPick(group, control.value, control.checked);
    const controls = /** @type {NodeListOf<Control>} */ (
      this.querySelectorAll(
        group === "site" ? "[data-scope-site]" : "[data-scope-group]",
      )
    );
    const maxed =
      (group === "site"
        ? this.picks.siteIds.size
        : this.picks.groups[group].length) >= LIMIT;
    for (const item of controls) item.disabled = maxed && !item.checked;
    this.drawSiteCounts();
    if (group === "site" && this.selectedOnly && !control.checked) {
      const next =
        control.parentElement?.nextElementSibling?.querySelector(
          "wa-checkbox",
        ) ??
        control.parentElement?.previousElementSibling?.querySelector(
          "wa-checkbox",
        );
      control.parentElement?.remove();
      if (!this.matchingSites().length) this.drawSites();
      /** @type {HTMLElement|null} */ (
        next ?? this.querySelector("#trend-site-search")
      )?.focus();
    }
  };
}

customElements.define("insights-trends", InsightsTrends);
