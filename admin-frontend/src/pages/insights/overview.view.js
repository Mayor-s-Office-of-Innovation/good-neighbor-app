import { bindDataNotes } from "./data-notes.js";
import { bindFilterDrawer } from "./filter-drawer.js";
// <insights-overview> draws its own parts, so typing in search keeps focus
// while results update.
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { adminApi } from "../../services/admin-api.js";
import { debounce } from "../../debounce.js";
import {
  OVERVIEW_FILTERS,
  SHOW,
  SITE_SORTS,
  SITE_SORT_DIR,
  keptSelection,
  overviewApiParams,
  overviewSearch,
  periodApiParams,
  periodOf,
  readOverview,
  readPeriod,
  sortDir,
} from "./insights-query.js";
import { confirmFirst } from "./confirm-dialog.js";
import { carriedQuery } from "./insights-routes.js";
import { reportSignInError, sessionOf } from "./insights-session.js";
import { JobAction } from "./job-action.js";
import { LatestLoad, superseded } from "./latest-load.js";
import {
  drawPeriodControl,
  errorCode,
  failedView,
  failureText,
  freshnessView,
  monthOfToday,
  showLoaded,
  showLoading,
  periodClicked,
} from "./insights.templates.js";
import {
  SITES_PAGE,
  arrival,
  pickAll,
  pickOne,
  plainClick,
  rowsToShow,
  siteToFocus,
} from "./overview-rules.js";
import {
  countText,
  filtersView,
  overviewFiltersLabel,
  optionsView,
  overviewBarView,
  reportButtonText,
  reportDialogView,
  resultsView,
  selectAllState,
} from "./overview.templates.js";

/** @typedef {import("./insights-query.js").Period} Period */

const NO_OPTIONS = { managerId: [], providerId: [], department: [] };

class InsightsOverview extends HTMLElement {
  connectedCallback() {
    this.session = sessionOf(this);
    this.state = readOverview(location.search);
    /** @type {Period | null} */
    this.period = readPeriod(location.search);
    /** @type {Record<string, any> | null} */
    this.reply = null;
    /** @type {number | null} every Site, for "22 Sites (out of 500)" */
    this.allSites = null;
    /** Site rows drawn; Load more adds a page. */
    this.shown = SITES_PAGE;
    /** The sort key of the header last pressed, until the table redraws. */
    this.sortFocus = "";
    /** @type {Period | null} */
    this.fallback = null;
    this.periodKind = this.period?.kind ?? "month";
    this.periodError = "";
    /** Whether the filter options or names need reading again. */
    this.optionsStale = false;
    const back = this.session.overview;
    const { selected, returning } = arrival(back, this.currentPath());
    this.state.selected = selected;
    // A Site left by another way mustn't pull focus on a later load.
    if (!returning) back.siteId = "";
    this.loads = new LatestLoad();
    /** @type {import("./insights-session.js").Names} */
    this.names = { managerId: new Map(), providerId: new Map() };
    // <admin-app> gives <admin-insights-page> the signed-in admin's session.
    const admin = /** @type {any} */ (this.closest("admin-insights-page"))
      ?.session;
    // Only a manager linked to the directory can be a Site's manager.
    this.me =
      admin?.role === "compliance-manager"
        ? (admin.profile?.directoryUserId ?? "")
        : "";
    this.innerHTML = `
      <div data-region="freshness">${freshnessView(null)}</div>
      <div data-region="filters">${filtersView(this.state, NO_OPTIONS, this.me)}</div>
      <div data-region="bar">${overviewBarView()}</div>
      <div data-region="results"></div>
`;
    this.report = new JobAction(this, {
      id: "insights-report",
      jobs: this.session.reportJobs,
      keepDownload: false,
      words: {
        busy: "admin.insights.report.generating",
        done: "admin.insights.report.done",
        errors: "admin.insights.report.error",
        refreshFailed: "admin.insights.report.refreshFailed",
      },
    });
    bindDataNotes(this);
    bindFilterDrawer(
      this,
      () => this.state,
      (values) => this.refine(values),
    );
    this.search = debounce(() => this.searchChanged(), 300);
    this.addEventListener("click", this.clicked);
    this.addEventListener("input", this.typed);
    this.addEventListener("change", this.changed);
    this.jobSnapshotSynced = "";
    this.unsubscribe = this.session.reportJobs.subscribe(() => {
      this.drawReport();
      const jobSnap = this.session.reportJobs.current?.job?.snapshotId;
      const screenSnap = this.reply?.meta?.snapshotId;
      if (
        jobSnap &&
        screenSnap &&
        jobSnap !== screenSnap &&
        this.jobSnapshotSynced !== jobSnap
      ) {
        this.jobSnapshotSynced = jobSnap;
        void this.load();
      }
    });
    this.drawPeriod();
    this.drawReport();
    void this.loadOptions();
    void this.loadSiteTotal();
    void this.load();
  }

  disconnectedCallback() {
    this.loads?.abort();
    this.search?.cancel();
    this.unsubscribe?.();
    this.report?.destroy();
    this.removeEventListener("click", this.clicked);
    this.removeEventListener("input", this.typed);
    this.removeEventListener("change", this.changed);
  }

  /** @param {string} name @returns {HTMLElement} */
  region(name) {
    return /** @type {HTMLElement} */ (
      this.querySelector(`[data-region="${name}"]`)
    );
  }

  /** Historical reporting rows may no longer have an editable management record.
   * @param {Element} link */
  async checkCorrection(link) {
    const path = link.getAttribute("href");
    const app = /** @type {any} */ (this.closest("admin-app"));
    if (!path || !app || link.hasAttribute("aria-busy")) return;
    link.setAttribute("aria-busy", "true");
    let message = t("admin.fix.unavailable");
    try {
      const { items, permissions } = await adminApi.getSite(
        decodeURIComponent(path.split("/")[2].split("?")[0]),
        false,
        "settings",
      );
      if (!link.isConnected) return;
      if (
        items?.some(
          (/** @type {any} */ row) =>
            row.sk === "#META" && row.status !== "inactive",
        )
      ) {
        if (
          permissions?.canEdit ||
          link.getAttribute("data-missing-reason") === "terms"
        ) {
          app.returns.follow(link, path);
          return;
        }
        message = t("admin.fix.supervisor");
      }
    } catch (error) {
      reportSignInError(this, error);
    } finally {
      link.removeAttribute("aria-busy");
    }
    if (!link.isConnected) return;
    const notice = document.createElement("span");
    notice.role = "status";
    notice.textContent = message;
    link.parentElement?.querySelector("[role=status]")?.remove();
    link.after(notice);
  }

  async loadOptions() {
    try {
      const { options, names, complete } = await this.session.filterOptions();
      if (!this.isConnected) return;
      this.names = names;
      this.optionsStale = !complete;
      for (const name of ["managerId", "providerId", "department"]) {
        const select = /** @type {any} */ (
          this.querySelector(`wa-select[data-filter="${name}"]`)
        );
        if (!select) continue;
        const selected = select.closest("dialog[open]")
          ? select.value
          : /** @type {any} */ (this.state)[name];
        select.innerHTML = optionsView(
          select.dataset.allLabel,
          options[/** @type {keyof typeof options} */ (name)],
          selected,
          name === "managerId" ? this.me : "",
        );
        select.value = selected;
      }
      /** @type {any} */ (this.closest("admin-app"))?.filters.validate(options);
      // Filled in place, so a user working in the table keeps their place.
      for (const line of /** @type {NodeListOf<HTMLElement>} */ (
        this.querySelectorAll("[data-manager]")
      )) {
        const id = line.dataset.manager ?? "";
        line.textContent = names.managerId.get(id) ?? id;
      }
    } catch (err) {
      reportSignInError(this, err);
      // The table still works; filters then list only what a link chose.
      this.optionsStale = true;
    }
  }

  async loadSiteTotal() {
    try {
      this.allSites = (await this.session.siteOptions()).length;
    } catch {
      // The count then reads "22 Sites", without the total.
      return;
    }
    if (this.isConnected) this.drawBar();
  }

  async load() {
    const { signal, current } = this.loads.start();
    // An old table and interval would claim to match the new filters, so they go now.
    showLoading(this.region("results"));
    this.setAttribute("aria-busy", "true");
    // Select all and Generate report would act on the old reply's Sites.
    this.drawBar();
    this.drawReport();
    /** @type {Record<string, any>} */
    let reply;
    try {
      reply = await adminApi.reportingOverview(
        overviewApiParams(this.state, this.period),
        signal,
      );
    } catch (err) {
      if (superseded(err, current)) return;
      // The server's last update can be a day behind the browser's clock.
      if (this.period && errorCode(err) === "future_period") {
        this.period = null;
        this.periodKind = "month";
        return this.reload();
      }
      this.removeAttribute("aria-busy");
      this.reply = null;
      // Without a period from the server, the controls step from this month.
      if (!this.period) this.fallback = monthOfToday();
      // The old data time and notes describe a period no longer shown.
      this.region("freshness").innerHTML = freshnessView(null);
      showLoaded(
        this.region("results"),
        failedView(failureText(err, t("admin.insights.loadFailed"))),
      );
      this.drawBar();
      this.drawReport();
      // The period controls step from the period asked for instead.
      this.drawPeriod();
      this.restoreFocus();
      return;
    }
    if (!current()) return;
    this.removeAttribute("aria-busy");
    this.reply = reply;
    // A failed name read, or a newer snapshot's Sites and groups, are read again.
    const newScope = this.session.sawSnapshot(reply.meta?.snapshotId);
    if (newScope) void this.loadSiteTotal();
    if (newScope || this.optionsStale) {
      this.optionsStale = false;
      void this.loadOptions();
    }
    this.state.selected = keptSelection(this.state.selected, this.listedIds());
    this.keepSelection();
    this.shown = rowsToShow(
      this.listedIds(),
      siteToFocus(this.session.overview, this.currentPath()),
    );
    this.region("freshness").innerHTML = freshnessView(reply.meta, false);
    this.drawPeriod();
    this.drawResults();
    this.drawReport();
    this.returnFocus();
    this.restoreFocus();
  }

  drawResults() {
    if (!this.reply) return;
    showLoaded(
      this.region("results"),
      resultsView({
        reply: this.reply,
        state: this.state,
        siteHref: (id) => this.siteHref(id),
        names: this.names,
        shown: this.shown,
      }),
    );
    this.drawBar();
  }

  showMoreSites() {
    const first = this.shown;
    this.shown += SITES_PAGE;
    this.drawResults();
    // The button is gone after the redraw, so focus the first new Site's link.
    /** @type {HTMLElement | null | undefined} */ (
      this.querySelectorAll("[data-site-row]")[first]?.querySelector(
        "[data-site-link]",
      )
    )?.focus();
  }

  drawBar() {
    const count = this.querySelector("#insights-count");
    // The old reply's count would be announced as if it matched the new filters.
    if (count)
      count.textContent =
        this.reply && !this.loading()
          ? countText(this.reply, this.state, this.allSites)
          : "";
    const all = /** @type {any} */ (this.querySelector("#insights-select-all"));
    if (!all) return;
    const ids = this.listedIds();
    const { checked, indeterminate } = selectAllState(ids, this.state.selected);
    all.disabled = !ids.length || this.loading();
    all.checked = checked;
    all.indeterminate = indeterminate;
  }

  /** Until the new reply draws, the one held is for the old query. */
  loading() {
    return this.hasAttribute("aria-busy");
  }

  /** @returns {string[]} */
  listedIds() {
    return (this.reply?.sites ?? []).map((/** @type {any} */ s) => s.siteId);
  }

  drawPeriod() {
    drawPeriodControl(this, this.region("period"));
  }

  drawReport() {
    if (!this.state || !this.report) return;
    const { label, why } = reportButtonText(this.state.selected.length);
    // The dialog sends the period on screen, which needs a reply.
    this.report.draw({
      label,
      why,
      off: !this.state.selected.length || !this.reply || this.loading(),
    });
  }

  /** Site insights links back to this exact view. @param {string} siteId */
  siteHref(siteId) {
    const query = new URLSearchParams(carriedQuery(location.search));
    query.set("return", this.currentPath());
    return `/insights/sites/${encodeURIComponent(siteId)}?${query}`;
  }

  writeUrl() {
    const path = `${location.pathname}${overviewSearch(this.state, this.period)}`;
    history.replaceState(history.state, "", path);
    this.keepSelection();
    // The dashboard keeps its last-drawn path for its guards and tab memory.
    this.dispatchEvent(new CustomEvent("insights-url", { bubbles: true }));
  }

  /** The picks stay off the URL, so the way back and a reattach find them here. */
  keepSelection() {
    this.session.overview.path = this.currentPath();
    this.session.overview.selected = [...this.state.selected];
  }

  /**
   * A new population, so the selection resets.
   * @param {Partial<import("./insights-query.js").OverviewState>} change
   */
  refine(change) {
    this.takeSearch();
    Object.assign(this.state, change, { selected: [] });
    this.reload();
  }

  /** A search still in its typing wait would otherwise be wiped from the box. */
  takeSearch() {
    this.search.cancel();
    const input = /** @type {any} */ (this.querySelector("#insights-search"));
    if (input) this.state.q = String(input.value ?? "").trim();
  }

  /** Every Site is listed, so a new order keeps the picks. A second click on the sorted column flips it. @param {string} sort */
  resort(sort) {
    this.takeSearch();
    const dir =
      sort === this.state.sort
        ? sortDir(this.state) === "asc"
          ? "desc"
          : "asc"
        : SITE_SORT_DIR[sort];
    this.state.sort = sort;
    this.state.dir = dir === SITE_SORT_DIR[sort] ? "" : dir;
    this.reload();
  }

  reload() {
    this.writeUrl();
    this.syncFilters();
    this.drawReport();
    void this.load();
  }

  /** Clear filters and Show change state from outside the controls. */
  syncFilters() {
    const toggle = this.querySelector("#insights-filters-toggle span");
    if (toggle) toggle.textContent = overviewFiltersLabel(this.state);
    for (const button of this.querySelectorAll("[data-show]"))
      if (this.region("filters").contains(button))
        button.setAttribute(
          "aria-pressed",
          `${button.getAttribute("data-show") === this.state.show}`,
        );
    const search = /** @type {any} */ (this.querySelector("#insights-search"));
    // The box the user is typing in already shows what they typed.
    if (search && document.activeElement !== search)
      search.value = this.state.q;
    if (this.querySelector("#insights-filter-drawer[open]")) return;
    for (const name of OVERVIEW_FILTERS) {
      const select = /** @type {any} */ (
        this.querySelector(`wa-select[data-filter="${name}"]`)
      );
      if (select) select.value = this.state[name];
    }
  }

  searchChanged() {
    const input = /** @type {any} */ (this.querySelector("#insights-search"));
    const q = String(input?.value ?? "").trim();
    if (q !== this.state.q) this.refine({ q });
  }

  /** @param {Event} event */
  typed = (event) => {
    const target = /** @type {Element} */ (event.target);
    if (target.id === "insights-search") this.search.schedule();
  };

  /** @param {Event} event */
  changed = (event) => {
    const target = /** @type {any} */ (event.target);
    // wa-input's clear button fires change without input.
    if (target.id === "insights-search") return this.search.schedule();
    if (target.id === "insights-select-all")
      return this.selectAll(target.checked);
    const siteId = target.dataset?.selectSite;
    if (siteId) this.select(siteId, target.checked);
  };

  /** @param {boolean} on */
  selectAll(on) {
    if (this.loading()) return;
    this.state.selected = pickAll(this.state.selected, this.listedIds(), on);
    this.selectionChanged();
  }

  /** @param {string} siteId @param {boolean} on */
  select(siteId, on) {
    this.state.selected = pickOne(this.state.selected, siteId, on);
    this.selectionChanged();
  }

  selectionChanged() {
    this.state.selected = keptSelection(this.state.selected, this.listedIds());
    this.keepSelection();
    const picked = new Set(this.state.selected);
    // In place, so the box the user is on keeps focus.
    for (const box of /** @type {NodeListOf<any>} */ (
      this.querySelectorAll("[data-select-site]")
    ))
      box.checked = picked.has(box.dataset.selectSite ?? "");
    this.drawBar();
    this.drawReport();
  }

  /** @param {MouseEvent} event */
  clicked = (event) => {
    const target = /** @type {Element} */ (event.target);
    const correction = target.closest(
      "a[data-correction][data-missing-reason]",
    );
    if (
      correction &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !event.altKey
    ) {
      event.preventDefault();
      void this.checkCorrection(correction);
      return;
    }
    if (target.closest("[data-missing-reason], wa-tooltip")) return;
    const button = target.closest("button, a");
    if (!button) return this.rowClicked(/** @type {MouseEvent} */ (event));
    if (!this.contains(button)) return;
    // A button in the table goes with the reload's redraw; focus then goes to the count.
    const inTable = this.region("results").contains(button);
    const show = button.getAttribute("data-show");
    if (show && SHOW.includes(show)) {
      // Pressing the shown view again mustn't drop the picks.
      if (show === this.state.show) return;
      this.refocus = inTable;
      return this.refine({ show });
    }
    if (
      button.id === "insights-period-warning" ||
      this.region("period").contains(button)
    ) {
      periodClicked(this, button, this.region("period"));
      return;
    }
    if (button.id === "insights-retry") {
      this.refocus = inTable;
      return void this.load();
    }
    if (button.hasAttribute("data-more-sites")) return this.showMoreSites();
    const sortKey = button.getAttribute("data-sort-key");
    if (sortKey && SITE_SORTS.includes(sortKey)) {
      this.refocus = true;
      this.sortFocus = sortKey;
      return this.resort(sortKey);
    }
    if (button.id === "insights-clear-filters") {
      this.refocus = inTable;
      return this.refine(
        Object.fromEntries(["q", ...OVERVIEW_FILTERS].map((key) => [key, ""])),
      );
    }
    if (button.id === "insights-report") return this.openReportDialog();
    const site = button.getAttribute("data-site-link");
    // A new tab or window leaves this view open, so it has nothing to return to.
    if (site && plainClick(/** @type {MouseEvent} */ (event)))
      this.session.overview = {
        path: this.currentPath(),
        siteId: site,
        selected: [...this.state.selected],
        alsoPath: "",
      };
  };

  /** A click anywhere on a row opens its Site; the name stays the real link. @param {MouseEvent} event */
  rowClicked(event) {
    const target = /** @type {Element} */ (event.target);
    if (target.closest("wa-checkbox, [popover]")) return;
    // The forwarded click drops modifier keys, and a drag selects text, not the row.
    if (!plainClick(event) || String(document.getSelection?.() ?? "")) return;
    /** @type {HTMLElement | null | undefined} */ (
      target.closest("[data-site-row]")?.querySelector("[data-site-link]")
    )?.click();
  }

  currentPath() {
    return `${location.pathname}${location.search}`;
  }

  /** @param {Period} period */
  periodPicked(period) {
    this.period = period;
    this.periodKind = period.kind;
    this.periodError = "";
    this.refine({});
    this.drawPeriod();
  }

  /** Restore focus after the source control was redrawn. */
  restoreFocus() {
    if (!this.refocus) return;
    this.refocus = false;
    const header =
      this.sortFocus &&
      this.querySelector(`[data-sort-key="${this.sortFocus}"]`);
    this.sortFocus = "";
    // A redrawn header takes focus back, so its new order is read out.
    if (header instanceof HTMLElement) return header.focus();
    if (!this.contains(document.activeElement))
      /** @type {HTMLElement | null} */ (
        this.querySelector("#insights-report")
      )?.focus();
  }

  returnFocus() {
    const siteId = siteToFocus(this.session.overview, this.currentPath());
    if (!siteId) return;
    this.session.overview.siteId = "";
    /** @type {HTMLElement | null} */ (
      this.querySelector(`[data-site-link="${CSS.escape(siteId)}"]`)
    )?.focus();
  }

  openReportDialog() {
    if (!this.reply || this.report.off()) return;
    const siteIds = [...this.state.selected];
    const period = periodApiParams(
      this.period ?? periodOf(this.reply.meta.interval),
    );
    const screenSnapshotId = this.reply.meta?.snapshotId ?? "";
    confirmFirst(this, {
      id: "insights-report-dialog",
      markup: reportDialogView({ count: siteIds.length }),
      button: "insights-report",
      confirmed: () =>
        void this.session.reportJobs.start(siteIds, period, screenSnapshotId),
    });
  }
}

if (!customElements.get("insights-overview"))
  customElements.define("insights-overview", InsightsOverview);
