import { updateListFilters } from "../../filter-memory.js";
import { formatDateTime } from "../../../../frontend/src/i18n/dates.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "../../dom.js";
import { adminApi } from "../../services/admin-api.js";
import {
  countWords,
  formatInstant,
  rangeLabel,
  failedView,
  showLoading,
  showLoaded,
} from "./insights.templates.js";
import { reportSignInError } from "./insights-session.js";

/** @typedef {{jobId: string, trendTitle?:string, generatedAt: string, period?: {startDay: string, endDay: string, observedTo?: string, incomplete?: boolean} | null, exportDataset?: "issues" | "checks" | "sites" | "unknown", sites: {siteId: string, name: string}[] | null}} PastReport */
/** @param {string} key */
const label = (key) => escapeHtml(t(`admin.insights.report.history.${key}`));

class InsightsPastReports extends HTMLElement {
  /** @type {AbortController | undefined} */
  request;
  /** @type {PastReport[] | null} */
  reports = null;
  type = "all";

  connectedCallback() {
    const type = new URLSearchParams(location.search).get("reportType");
    this.type = type === "report" || type === "export" ? type : "all";
    this.innerHTML = `<p class="muted">${label("retention")}</p>
      <wa-select id="insights-history-type" data-filter="reportType" label="${label("type")}" value="${this.type}" size="s" pill>
        <wa-option value="all">${label("filter.all")}</wa-option>
        <wa-option value="export">${label("filter.export")}</wa-option>
        <wa-option value="report">${label("filter.report")}</wa-option>
      </wa-select>
      <div data-past-list></div>
      <p role="status" class="error" data-past-status></p>`;
    this.list = /** @type {HTMLElement} */ (
      this.querySelector("[data-past-list]")
    );
    this.status = /** @type {HTMLElement} */ (
      this.querySelector("[data-past-status]")
    );
    this.addEventListener("click", this.clicked);
    this.addEventListener("change", this.changed);
    void this.load();
  }

  disconnectedCallback() {
    this.request?.abort();
    this.removeEventListener("click", this.clicked);
    this.removeEventListener("change", this.changed);
  }

  /** @param {MouseEvent} event */
  clicked = (event) => {
    const button = /** @type {HTMLButtonElement | null} */ (
      /** @type {Element} */ (event.target).closest("button")
    );
    if (button?.id === "insights-history-retry") void this.load();
    else if (button?.hasAttribute("data-past-download"))
      void this.download(button);
  };

  /** @param {Event} event */
  changed = (event) => {
    const control = /** @type {HTMLElement & { value: string }} */ (
      event.target
    );
    if (control.id !== "insights-history-type") return;
    this.type = control.value;
    updateListFilters(this, {
      reportType: this.type === "all" ? null : this.type,
    });
    this.status.textContent = "";
    this.draw();
  };

  draw() {
    if (!this.reports) return;
    const rows = this.reports.filter(
      (report) =>
        this.type === "all" ||
        this.type === (report.exportDataset ? "export" : "report"),
    );
    showLoaded(this.list, historyView(rows, this.reports.length > 0));
  }

  async load() {
    this.request?.abort();
    const controller = new AbortController();
    this.request = controller;
    this.reports = null;
    showLoading(this.list);
    try {
      const { reports } = await adminApi.listInsightsReports(controller.signal);
      if (controller.signal.aborted || !this.isConnected) return;
      this.reports = reports ?? [];
      this.draw();
    } catch (error) {
      if (controller.signal.aborted || !this.isConnected) return;
      reportSignInError(this, error);
      showLoaded(
        this.list,
        failedView(
          t("admin.insights.report.history.loadError"),
          "insights-history-retry",
        ),
      );
    }
  }

  /** @param {HTMLButtonElement} button */
  async download(button) {
    const id = button.dataset.pastDownload;
    if (!id) return;
    button.disabled = true;
    this.status.textContent = "";
    try {
      const { job } = await adminApi.getReportJob(id);
      if (!button.isConnected) return;
      if (!job.downloadUrl) throw new Error("download_unavailable");
      const link = document.createElement("a");
      link.href = job.downloadUrl;
      button.after(link);
      link.click();
      link.remove();
    } catch (error) {
      if (!button.isConnected) return;
      reportSignInError(this, error);
      this.status.textContent = t("admin.insights.report.refreshFailed");
    } finally {
      button.disabled = false;
    }
  }
}

customElements.define("insights-past-reports", InsightsPastReports);

/** @param {PastReport[]} reports @param {boolean} filtered */
function historyView(reports, filtered) {
  if (!reports.length)
    return `<p class="empty-state" role="status">${label(filtered ? "filter.empty" : "empty")}</p>`;
  return `<div class="table-wrap insights__history-wrap"><table class="insights__table insights__table--history">
    <thead><tr>${["number", "type", "generated", "period", "siteCount", "file"].map((key) => `<th scope="col">${label(key)}</th>`).join("")}</tr></thead>
    <tbody>${reports
      .map(
        ({
          jobId,
          generatedAt,
          period,
          sites,
          exportDataset,
          trendTitle,
        }) => `<tr>
      <th scope="row" title="${escapeHtml(jobId)}" data-label="${label("number")}">${escapeHtml(jobId.slice(0, 8).toUpperCase())}</th>
      <td data-label="${label("type")}">${trendTitle ? `${label("type.trends")}<div class="muted">${escapeHtml(trendTitle)}</div>` : label(exportDataset ? "type.export" : "type.report")}</td>
      <td data-label="${label("generated")}"><time datetime="${escapeHtml(generatedAt)}">${escapeHtml(
        formatDateTime(generatedAt, {
          year: "numeric",
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        }),
      )}</time></td>
      <td data-label="${label("period")}" data-report-period>${period ? escapeHtml(rangeLabel(period)) : escapeHtml(t("admin.insights.unavailable"))}${period?.incomplete && period.observedTo ? `<div class="muted">${escapeHtml(t("admin.insights.report.history.dataThrough", { time: formatInstant(period.observedTo) }))}</div>` : ""}</td>
      <td data-label="${label("siteCount")}">${
        sites
          ? `<details><summary>${escapeHtml(countWords("admin.insights.report.history.sites", sites.length))}</summary>
        <ul>${sites.map(({ name }) => `<li>${escapeHtml(name)}</li>`).join("")}</ul></details>`
          : exportDataset
            ? label("filteredSites")
            : escapeHtml(t("admin.insights.unavailable"))
      }</td>
      <td><button type="button" class="btn-icon" data-past-download="${escapeHtml(jobId)}" aria-label="${escapeHtml(t("admin.insights.job.download"))}" title="${escapeHtml(t("admin.insights.job.download"))}"><wa-icon name="download" aria-hidden="true"></wa-icon></button></td>
    </tr>`,
      )
      .join("")}</tbody>
  </table></div>`;
}
