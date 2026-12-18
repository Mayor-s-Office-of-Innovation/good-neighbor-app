import { bindDataNotes } from "./data-notes.js";
import { bindFilterDrawer, filterDrawer } from "./filter-drawer.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "../../dom.js";
import { adminApi } from "../../services/admin-api.js";
import { restartsPaging } from "./raw-list-rules.js";
import { closeOnBackdrop } from "./modal-backdrop.js";
import { confirmFirst } from "./confirm-dialog.js";
import {
  periodApiParams,
  periodOf,
  periodSearch,
  readPeriod,
} from "./insights-query.js";
import { carriedQuery } from "./insights-routes.js";
import { sessionOf } from "./insights-session.js";
import {
  countWords,
  drawInterval,
  drawPeriodControl,
  failedView,
  errorCode,
  failureText,
  formatInstant,
  freshnessView,
  periodAlertRow,
  periodClicked,
  showLoaded,
  showLoading,
} from "./insights.templates.js";
import { JobAction } from "./job-action.js";
import {
  activityWord,
  careLabel,
  careOptions,
  summaryLabel,
} from "./logged-activity.templates.js";
import {
  exportDialogView,
  exportWhyOff,
  rawHeadView,
  rawResultBarView,
  rawTabsView,
} from "./raw.templates.js";

/** @typedef {import("./insights-query.js").Period} Period */
/** @typedef {Record<string, any>} Row */

class InsightsLoggedActivity extends HTMLElement {
  connectedCallback() {
    this.kind =
      this.dataset.kind === "complaints" ? "complaints" : "proactive-care";
    this.filters = new URLSearchParams(location.search);
    this.period = readPeriod(location.search);
    this.periodKind = this.period?.kind ?? "month";
    this.periodError = "";
    /** @type {Row | null} */
    this.reply = null;
    /** @type {Row[]} */
    this.rows = [];
    this.loading = false;
    this.jobs = sessionOf(this).exportJobs[this.kind];
    this.innerHTML = `${rawHeadView()}
      <div data-region="freshness">${freshnessView(null)}</div>
      <div data-region="tabs">${rawTabsView(this.kind, carriedQuery(location.search))}</div>
      <div class="insights__controls">${periodAlertRow()}
        ${filterDrawer(
          this.filterLabel(),
          `<wa-select size="s" data-filter="siteIds" data-empty="all" id="activity-site" label="${activityWord("col.site")}"><wa-option value="all">${activityWord("activity.allSites")}</wa-option></wa-select>
            ${this.kind === "proactive-care" ? `<wa-select size="s" data-filter="activityType" data-empty="all" id="activity-type" label="${activityWord("activity.workType")}">${careOptions()}</wa-select>` : ""}`,
        )}
      </div>
      <div data-region="bar">${rawResultBarView(this.kind)}</div>
      <div data-region="results"></div>
      <dialog id="activity-detail" class="places-modal" aria-labelledby="activity-detail-title">
        <div class="places-modal__card">
          <form method="dialog" class="activity-detail-header">
            <h2 id="activity-detail-title">${activityWord("activity.complaintDetail")}</h2>
            <button type="submit" class="btn-icon" aria-label="${escapeHtml(t("common.close"))}" autofocus><wa-icon name="xmark" aria-hidden="true"></wa-icon></button>
          </form>
          <div data-complaint-meta></div>
          <div data-complaint-content tabindex="0" aria-live="polite"></div>
        </div>
      </dialog>`;
    bindDataNotes(this);
    const detail = /** @type {HTMLDialogElement} */ (
      this.querySelector("#activity-detail")
    );
    closeOnBackdrop(detail, () => detail.close());
    const type = this.control("activity-type");
    if (type) type.value = this.filters.get("activityType") ?? "all";
    this.export = new JobAction(this, {
      id: "insights-export",
      jobs: this.jobs,
      keepDownload: false,
      words: {
        busy: "admin.insights.export.exporting",
        done: "admin.insights.export.done",
        errors: "admin.insights.export.error",
        refreshFailed: "admin.insights.export.refreshFailed",
      },
    });
    this.unsubscribe = this.jobs.subscribe(() => this.drawExport());
    this.addEventListener("click", this.clicked);
    bindFilterDrawer(
      this,
      () => Object.fromEntries(this.filters),
      (values) => {
        for (const [key, value] of Object.entries(values)) {
          if (value) this.filters.set(key, value);
          else this.filters.delete(key);
        }
        const label = this.querySelector("#insights-filters-toggle span");
        if (label) label.textContent = this.filterLabel();
        this.refresh();
      },
    );
    drawPeriodControl(this, this.region("period"));
    void this.load();
    void this.loadSites();
  }

  disconnectedCallback() {
    this.controller?.abort();
    this.detailController?.abort();
    this.unsubscribe?.();
    this.export?.destroy();
    this.removeEventListener("click", this.clicked);
  }

  /** @param {string} id */
  control(id) {
    return /** @type {(HTMLElement & {value: string}) | null} */ (
      this.querySelector(`#${id}`)
    );
  }

  /** @param {string} name */
  region(name) {
    return /** @type {HTMLElement} */ (
      this.querySelector(`[data-region="${name}"]`)
    );
  }

  async loadSites() {
    try {
      const reply = await adminApi.reportingScopeOptions({ include: "trend" });
      const site = this.control("activity-site");
      if (!site || !this.isConnected) return;
      site.insertAdjacentHTML(
        "beforeend",
        (reply.sites ?? [])
          .map(
            (/** @type {Row} */ row) =>
              `<wa-option value="${escapeHtml(row.siteId)}">${escapeHtml(row.name ?? row.siteId)}</wa-option>`,
          )
          .join(""),
      );
      const selected = this.filters.get("siteIds") ?? "all";
      if (selected.includes(","))
        site.insertAdjacentHTML(
          "beforeend",
          `<wa-option value="${escapeHtml(selected)}">${escapeHtml(t("admin.insights.raw.siteCount", { count: selected.split(",").length }))}</wa-option>`,
        );
      if (!site.closest("dialog[open]")) site.value = selected;
      /** @type {any} */ (this.closest("admin-app"))?.filters.validate({
        siteIds: (reply.sites ?? []).map((/** @type {Row} */ row) => ({
          value: row.siteId,
        })),
      });
    } catch {
      const site = this.control("activity-site");
      site?.setAttribute("disabled", "");
      site?.insertAdjacentHTML(
        "afterend",
        `<span role="status">${activityWord("activity.filtersUnavailable")}</span>`,
      );
    }
  }

  /** @param {Period | null} period */
  params(period) {
    const params = { ...periodApiParams(period), dataset: this.kind };
    return {
      ...params,
      ...Object.fromEntries(
        ["siteIds", "activityType"].flatMap((key) => {
          const value = this.filters.get(key);
          return value &&
            (key !== "activityType" || this.kind === "proactive-care")
            ? [[key, value]]
            : [];
        }),
      ),
    };
  }

  /** @param {Period} period */
  periodPicked(period) {
    this.period = period;
    this.periodKind = period.kind;
    this.periodError = "";
    this.refresh();
  }

  refresh() {
    const params = periodSearch(this.period);
    if (this.filters.get("fromTrend") === "1") params.set("fromTrend", "1");
    for (const key of ["siteIds", "activityType"]) {
      const value = this.filters.get(key);
      if (value) params.set(key, value);
    }
    history.replaceState(
      history.state,
      "",
      `${location.pathname}${params.size ? `?${params}` : ""}`,
    );
    this.dispatchEvent(new CustomEvent("insights-url", { bubbles: true }));
    this.region("tabs").innerHTML = rawTabsView(
      this.kind,
      carriedQuery(location.search),
    );
    drawPeriodControl(this, this.region("period"));
    void this.load();
  }

  /** @param {string} [cursor] @param {string} [notice] */
  async load(cursor, notice = "") {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    const results = this.region("results");
    const focusedMore =
      cursor && document.activeElement === this.querySelector("#activity-more");
    this.loading = true;
    showLoading(results);
    this.drawExport();
    try {
      const reply = await adminApi.reportingActivity(
        {
          ...this.params(this.period),
          ...(cursor ? { cursor } : {}),
        },
        signal,
      );
      if (signal.aborted) return;
      const firstNewRow = this.rows.length;
      const restoreFocus =
        focusedMore &&
        (document.activeElement === document.body ||
          document.activeElement === this.querySelector("#activity-more"));
      this.reply = reply;
      this.rows = cursor ? [...this.rows, ...reply.records] : reply.records;
      this.region("freshness").innerHTML = freshnessView(reply.meta, false);
      this.querySelector("#insights-count").textContent = reply.coverageStart
        ? countWords(`admin.insights.activity.count.${this.kind}`, reply.total)
        : "";
      drawInterval(this, reply.meta.interval);
      drawPeriodControl(this, this.region("period"));
      this.drawRows(reply, results, notice);
      if (restoreFocus) {
        const row = results.querySelectorAll("tbody tr")[firstNewRow];
        const target = /** @type {HTMLElement | null} */ (
          row?.querySelector(".activity-detail-button") ??
            row ??
            this.querySelector("#activity-more") ??
            this.querySelector("#insights-count")
        );
        target?.focus();
      }
    } catch (error) {
      if (signal.aborted) return;
      if (cursor && restartsPaging(errorCode(error))) {
        void this.load(undefined, t("admin.insights.raw.restarted"));
        return;
      }
      if (cursor && this.reply) {
        this.drawRows(
          this.reply,
          results,
          failureText(error, t("admin.insights.raw.moreFailed")),
        );
        /** @type {HTMLButtonElement | null} */ (
          this.querySelector("#activity-more")
        )?.focus();
        return;
      }
      this.reply = null;
      this.querySelector("#insights-count").textContent = "";
      drawInterval(this, null);
      showLoaded(
        results,
        failedView(failureText(error, t("admin.insights.activity.loadError"))),
      );
    } finally {
      if (!signal.aborted) {
        this.loading = false;
        this.drawExport();
      }
    }
  }

  /** @param {Row} reply @param {HTMLElement} results @param {string} [notice] */
  drawRows(reply, results, notice = "") {
    const care = this.kind === "proactive-care";
    const coverage = reply.coverageStart;
    const note = notice ? `<p role="status">${escapeHtml(notice)}</p>` : "";
    showLoaded(
      results,
      !coverage
        ? `<p>${activityWord("activity.coverageUnavailable")}</p>`
        : note +
            (this.rows.length
              ? `<table class="insights__table">
        <thead><tr><th scope="col">${activityWord("activity.submitted")}</th><th scope="col">${activityWord("col.site")}</th>
        <th scope="col">${activityWord(care ? "activity.workType" : "activity.summary")}</th></tr></thead>
        <tbody>${this.rows
          .map(
            (
              row,
              index,
            ) => `<tr ${care ? 'tabindex="-1"' : `data-complaint-row="${index}"`}><td>${care ? escapeHtml(formatInstant(row.submittedAt)) : `<button type="button" class="btn-plain activity-detail-button" aria-label="${escapeHtml(t("admin.insights.activity.openComplaint", { site: row.siteName, date: formatInstant(row.submittedAt) }))}">${escapeHtml(formatInstant(row.submittedAt))}</button>`}</td>
          <td>${escapeHtml(row.siteName)}</td><td>${care ? careLabel(row.activityType) : summaryLabel(row.status)}</td></tr>`,
          )
          .join("")}</tbody>
      </table>
      ${reply.nextCursor ? `<button type="button" class="btn-secondary" id="activity-more">${escapeHtml(t("admin.status.loadMore"))}</button>` : ""}`
              : `<p>${activityWord("activity.empty")}</p>`),
    );
  }

  drawExport() {
    const total = this.reply?.total ?? 0;
    this.export.draw({
      label: t("admin.insights.export.button"),
      off:
        this.loading ||
        !this.reply?.coverageStart ||
        !total ||
        !!exportWhyOff(total),
      why: this.reply?.coverageStart
        ? exportWhyOff(total)
        : t("admin.insights.activity.coverageUnavailable"),
    });
  }

  /** @param {Row} row */
  async openComplaint(row) {
    const dialog = /** @type {HTMLDialogElement} */ (
      this.querySelector("#activity-detail")
    );
    const metadata = dialog.querySelector("[data-complaint-meta]");
    const content = dialog.querySelector("[data-complaint-content]");
    metadata.innerHTML = `<p>${escapeHtml(row.siteName)} · ${escapeHtml(formatInstant(row.submittedAt))}</p>`;
    content.textContent = t("common.loading");
    const controller = new AbortController();
    this.detailController?.abort();
    this.detailController = controller;
    dialog.addEventListener(
      "close",
      () => {
        controller.abort();
        content.replaceChildren();
      },
      { once: true },
    );
    dialog.showModal();
    content.scrollTop = 0;
    if (!row.activityId) {
      content.textContent = t("admin.insights.activity.complaintUnavailable");
      return;
    }
    try {
      const reply = await adminApi.adminComplaint(
        row.siteId,
        row.activityId,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const fields = [
        "label",
        "detail",
        "what",
        "where",
        "when",
        "notes",
      ].filter((field) => reply.fields[field]);
      const files = reply.files.filter((/** @type {Row} */ file) =>
        /^https?:\/\//.test(file.url),
      );
      content.innerHTML = `
        ${
          reply.fields.description || files.length
            ? `<section aria-labelledby="complaint-original">
          <h3 id="complaint-original">${activityWord("activity.complaintOriginal")}</h3>
          ${reply.fields.description ? `<p class="activity-detail-original">${escapeHtml(reply.fields.description)}</p>` : ""}
          ${
            files.length
              ? `<h4>${activityWord("activity.complaintFiles")}</h4><ul>${files
                  .map(
                    (/** @type {Row} */ file) =>
                      `<li><a href="${escapeHtml(file.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(file.name)}</a></li>`,
                  )
                  .join("")}</ul>`
              : ""
          }
        </section>`
            : ""
        }
        ${
          reply.fields.detail
            ? `<section aria-labelledby="complaint-ai">
          <h3 id="complaint-ai">${activityWord("activity.complaintAiSummary")}</h3>
          <dl>${fields
            .map(
              (field) =>
                `<dt>${activityWord(`activity.complaintField.${field}`)}</dt><dd>${escapeHtml(reply.fields[field])}</dd>`,
            )
            .join("")}</dl>
        </section>`
            : ""
        }`;
    } catch (error) {
      if (controller.signal.aborted) return;
      content.textContent = t(
        ["forbidden", "supervisor_required"].includes(errorCode(error))
          ? "admin.insights.activity.complaintRestricted"
          : "admin.insights.activity.complaintUnavailable",
      );
    }
  }

  /** @param {Event} event */
  clicked = (event) => {
    const target = /** @type {Element | null} */ (event.target);
    const row = target?.closest("[data-complaint-row]");
    if (row) {
      const index = Number(row.getAttribute("data-complaint-row"));
      const complaint = this.rows[index];
      if (complaint) void this.openComplaint(complaint);
      return;
    }
    const button = target?.closest("button");
    if (!button || periodClicked(this, button, this.region("period"))) return;
    if (button.id === "insights-retry") void this.load();
    if (
      button.id === "activity-more" &&
      !this.loading &&
      this.reply?.nextCursor
    )
      void this.load(this.reply.nextCursor);
    const reply = this.reply;
    if (button.id !== "insights-export" || !reply || this.export.off()) return;
    const body = this.params(this.period ?? periodOf(reply.meta.interval));
    confirmFirst(this, {
      id: "insights-export-dialog",
      markup: exportDialogView({ kind: this.kind, count: reply.total }),
      button: "insights-export",
      confirmed: () =>
        void this.jobs.startWith(body, reply.total, reply.meta.snapshotId),
    });
  };

  filterLabel() {
    const count = [
      "siteIds",
      ...(this.kind === "proactive-care" ? ["activityType"] : []),
    ].filter((key) => this.filters.get(key)).length;
    return count
      ? t("admin.insights.raw.filtersOn", { count })
      : t("admin.insights.raw.filters");
  }
}

if (!customElements.get("insights-logged-activity"))
  customElements.define("insights-logged-activity", InsightsLoggedActivity);
