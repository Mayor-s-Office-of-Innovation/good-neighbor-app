import { formatDateTime } from "../../../../frontend/src/i18n/dates.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "../../dom.js";
import { adminApi } from "../../services/admin-api.js";
import {
  countWords,
  rangeLabel,
  failedView,
  showLoading,
  showLoaded,
} from "./insights.templates.js";
import { closeOnBackdrop } from "./modal-backdrop.js";
import { reportSignInError } from "./insights-session.js";

/** @typedef {{jobId: string, generatedAt: string, period?: {startDay: string, endDay: string}, sites: {siteId: string, name: string}[]}} PastReport */
/** @param {string} key */
const label = (key) => escapeHtml(t(`admin.insights.report.history.${key}`));

export class PastReports {
  /** @type {AbortController | undefined} */
  request;
  ready = false;

  /** @param {HTMLElement} host */
  constructor(host) {
    this.host = host;
    this.toggle = /** @type {HTMLButtonElement} */ (
      host.querySelector("#insights-past-reports")
    );
    this.panel = /** @type {HTMLDialogElement} */ (
      host.querySelector("[data-past-reports]")
    );
    this.panel.innerHTML = `<div class="places-modal__card insights__history-card"><div class="page-head">
      <h2 id="insights-past-title" tabindex="-1">${label("title")}</h2>
      <button type="button" class="btn-icon" id="insights-close-past-reports" aria-label="${escapeHtml(t("common.close"))}"><wa-icon name="xmark" aria-hidden="true"></wa-icon></button>
    </div>
    <p id="insights-past-retention" class="muted">${label("retention")}</p>
    <div data-past-list></div>
    <p role="status" class="error" data-past-status></p></div>`;
    this.list = /** @type {HTMLElement} */ (
      this.panel.querySelector("[data-past-list]")
    );
    this.status = /** @type {HTMLElement} */ (
      this.panel.querySelector("[data-past-status]")
    );
    this.list.addEventListener(
      "toggle",
      (event) => {
        const details = event.target;
        if (
          !(details instanceof HTMLDetailsElement) ||
          !details.open ||
          !this.panel.open
        )
          return;
        const row = details.closest("tr");
        if (!row) return;
        const bounds = row.getBoundingClientRect();
        const top = this.list.getBoundingClientRect().top;
        const height = this.list.clientHeight;
        // A long row starts at the top so readers can scroll through its Sites.
        if (bounds.height > height || bounds.top < top)
          this.list.scrollTop += bounds.top - top;
        else if (bounds.bottom > top + height)
          this.list.scrollTop += bounds.bottom - top - height;
      },
      true,
    );
    closeOnBackdrop(this.panel, () => this.close());
    this.panel.addEventListener("close", () => {
      if (this.host.isConnected && !this.panel.open) this.toggle.focus();
    });
  }

  destroy() {
    this.request?.abort();
    this.close();
  }

  markReady() {
    this.ready = true;
    this.toggle.hidden = false;
    if (this.panel.open) void this.load();
  }

  open() {
    if (this.panel.open) return;
    this.status.textContent = "";
    this.panel.showModal();
    /** @type {HTMLElement | null} */ (this.panel.querySelector("h2"))?.focus();
    void this.load();
  }

  close() {
    if (this.panel.open) this.panel.close();
  }

  async load() {
    this.request?.abort();
    const controller = new AbortController();
    this.request = controller;
    if (this.panel.open) showLoading(this.list);
    try {
      const { reports } = await adminApi.listInsightsReports(controller.signal);
      if (controller.signal.aborted || !this.host.isConnected) return;
      this.toggle.hidden = !(this.ready || reports?.length);
      showLoaded(this.list, historyView(reports ?? []));
    } catch (error) {
      if (controller.signal.aborted || !this.host.isConnected) return;
      reportSignInError(this.host, error);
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
      if (!button.isConnected || !this.panel.open) return;
      if (!job.downloadUrl) throw new Error("download_unavailable");
      const link = document.createElement("a");
      link.href = job.downloadUrl;
      button.after(link);
      link.click();
      link.remove();
    } catch (error) {
      if (!button.isConnected || !this.panel.open) return;
      reportSignInError(this.host, error);
      this.status.textContent = t("admin.insights.report.refreshFailed");
    } finally {
      button.disabled = false;
    }
  }
}

/** @param {PastReport[]} reports */
function historyView(reports) {
  if (!reports.length) return `<p class="empty-state">${label("empty")}</p>`;
  return `<div class="table-wrap insights__history-wrap"><table class="insights__table insights__table--history">
    <thead><tr>${["number", "generated", "period", "siteCount", "file"].map((key) => `<th scope="col">${label(key)}</th>`).join("")}</tr></thead>
    <tbody>${reports
      .map(
        ({ jobId, generatedAt, period, sites }) => `<tr>
      <th scope="row" title="${escapeHtml(jobId)}" data-label="${label("number")}">${escapeHtml(jobId.slice(0, 8).toUpperCase())}</th>
      <td data-label="${label("generated")}"><time datetime="${escapeHtml(generatedAt)}">${escapeHtml(
        formatDateTime(generatedAt, {
          year: "numeric",
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        }),
      )}</time></td>
      <td data-label="${label("period")}" data-report-period>${period ? escapeHtml(rangeLabel(period)) : escapeHtml(t("admin.insights.unavailable"))}</td>
      <td data-label="${label("siteCount")}"><details><summary>${escapeHtml(countWords("admin.insights.report.history.sites", sites.length))}</summary>
        <ul>${sites.map(({ name }) => `<li>${escapeHtml(name)}</li>`).join("")}</ul></details></td>
      <td><button type="button" class="btn-icon" data-past-download="${escapeHtml(jobId)}" aria-label="${escapeHtml(t("admin.insights.job.download"))}" title="${escapeHtml(t("admin.insights.job.download"))}"><wa-icon name="download" aria-hidden="true"></wa-icon></button></td>
    </tr>`,
      )
      .join("")}</tbody>
  </table></div>`;
}
