import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml as h } from "../../dom.js";
import { severityExplanation, sourceLabel } from "./issue-explanation.js";
import { closeOnBackdrop } from "./modal-backdrop.js";

/** @typedef {"overview" | "issues" | "checks" | "proactive-care" | "complaints" | "trends"} NotesPage */

/** @param {NotesPage} page */
function sources(page) {
  /** @param {string} key @param {"staff" | "system" | "ai"} kind */
  const row = (key, kind) =>
    `<div><dt>${h(t("admin.insights." + key))}</dt><dd>${sourceLabel(kind)}</dd></div>`;
  const ratings = row("source.analysisInputs", "ai");
  const count = row("source.count", "system");
  switch (page) {
    case "overview":
      return (
        [
          "col.checks",
          "col.response",
          "col.severity",
          "col.missingData",
          "show.top",
        ]
          .map((key) => row(key, "system"))
          .join("") +
        ratings +
        row("source.checks", "staff") +
        row("source.responses", "staff")
      );
    case "issues":
      return (
        row("source.inputs", "staff") +
        ratings +
        row("source.responses", "staff") +
        row("source.guidance", "system") +
        row("raw.issue.response", "system") +
        count
      );
    case "checks":
      return (
        row("source.checks", "staff") +
        row("source.issueCount", "system") +
        ratings +
        count
      );
    case "proactive-care":
      return row("source.care", "staff") + count;
    case "complaints":
      return (
        row("source.complaints", "staff") +
        row("activity.complaintField.detail", "ai") +
        count
      );
    case "trends":
      return (
        row("source.activities", "staff") +
        ratings +
        [
          "checks",
          "issues",
          "category",
          "severity",
          "actions",
          "resolution",
          "care",
          "complaints",
          "complaintsWeekly",
          "linearTrend",
        ]
          .map((metric) => row("trend." + metric, "system"))
          .join("")
      );
  }
}

/** @param {NotesPage} page */
export function dataNotes(page) {
  const title = h(t("admin.insights.dataNotes"));
  const overview = page === "overview";
  return `<button type="button" class="btn-link" id="insights-notes-toggle" aria-haspopup="dialog" aria-controls="insights-data-notes">${title}</button>
    <dialog id="insights-data-notes" class="insights__notes-drawer" aria-labelledby="insights-notes-title">
      <header class="insights__panel-bar">
        <h2 id="insights-notes-title">${title}</h2>
        <button type="button" class="btn-icon" aria-label="${h(t("common.close"))}"><wa-icon name="xmark" aria-hidden="true"></wa-icon></button>
      </header>
      <div class="insights__notes-content" tabindex="0">
        ${page === "trends" ? `<p>${h(t("admin.insights.origin.metrics"))}</p>` : ""}
        <h3>${h(t("admin.insights.source.heading"))}</h3>
        <dl class="insights__sources">${sources(page)}</dl>
        ${
          overview
            ? `<h3>${h(t("admin.insights.checkComplianceHeading"))}</h3>
          <p data-check-closure>${h(t("admin.insights.checkClosure"))}</p>`
            : ""
        }
        ${
          page === "issues"
            ? `<h3>${h(t("admin.insights.raw.issue.response"))}</h3>
          <p>${h(t("admin.insights.raw.issue.responseHelp"))}</p>
          <p>${h(t("admin.insights.deadlineNote"))}</p>`
            : ""
        }
        ${page === "checks" ? `<p>${h(t("admin.insights.checkAttribution"))}</p>` : ""}
        ${
          overview || page === "issues"
            ? `<h3>${h(t("admin.insights.guide.title"))}</h3>
          ${overview ? `<p>${h(t("admin.insights.origin.ratings"))}</p>` : ""}
          ${severityExplanation()}`
            : ""
        }
      </div>
    </dialog>`;
}

/** @param {HTMLElement} page */
export function bindDataNotes(page) {
  const dialog = /** @type {HTMLDialogElement|null} */ (
    page.querySelector("#insights-data-notes")
  );
  if (!dialog) return;
  page
    .querySelector("#insights-notes-toggle")
    ?.addEventListener("click", () => {
      dialog.showModal();
      dialog.querySelector(".insights__notes-content")?.scrollTo?.(0, 0);
    });
  const close = () => dialog.close();
  dialog.querySelector("button")?.addEventListener("click", close);
  closeOnBackdrop(dialog, close);
}
