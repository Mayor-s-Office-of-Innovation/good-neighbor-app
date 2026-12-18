import { dataNotes } from "./data-notes.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml as h } from "../../dom.js";
import { JobAction, jobButtonView } from "./job-action.js";
import { rangeLabel } from "./insights.templates.js";
import { periodApiParams } from "./insights-query.js";
import { sessionOf } from "./insights-session.js";

const buttonId = "trend-report";

/**
 * @param {string} key
 * @param {Record<string,string>} [values]
 */
const word = (key, values) => h(t("admin.insights.trend." + key, values));
export const trendReportButton = () =>
  `<div class="trends__report-actions">${dataNotes("trends")}${jobButtonView(buttonId, t("admin.insights.report.button"))}</div>`;

/** Keep the report request independent of later edits to the page.
 * @param {import("./trends.view.js").InsightsTrends} view
 */
export function trendReportControl(view) {
  const label = t("admin.insights.report.button");
  const jobs = sessionOf(view).trendJobs;
  const control = new JobAction(view, {
    id: buttonId,
    jobs,
    keepDownload: false,
    words: {
      busy: "admin.insights.report.generating",
      done: "admin.insights.report.done",
      errors: "admin.insights.report.error",
      refreshFailed: "admin.insights.report.refreshFailed",
    },
  });
  const draw = () =>
    control.draw({
      label,
      off: !view.reply?.meta?.snapshotId || !view.reply?.scope?.siteCount,
      why: view.reply?.scope?.siteCount
        ? ""
        : t("admin.insights.trend.reportUnavailable"),
    });
  const unsubscribe = jobs.subscribe(draw);
  draw();
  return {
    draw,
    destroy() {
      unsubscribe();
      control.destroy();
    },
    open() {
      if (control.off() || !view.reply) return;
      const { meta, scope } = view.reply;
      const range = rangeLabel(meta.interval);
      const groups = Object.fromEntries(
        Object.entries(view.groups)
          .filter(([, v]) => v.length)
          .map(([k, v]) => [k, [...v]]),
      );
      const siteIds = [...view.siteIds];
      const labels = Object.fromEntries(
        ["providerId", "programId"].map((k) => [
          k,
          (groups[k] ?? []).map((id) => {
            const name = view.names[k]?.get(id)?.trim();
            return name && name !== id ? name : "";
          }),
        ]),
      );
      const body = {
        reportType: "trends",
        snapshotId: meta.snapshotId,
        ...periodApiParams(view.period),
        scope: { groups, ...(siteIds.length ? { siteIds } : {}) },
        labels,
        action: view.action,
        resolutionAction: view.resolutionAction,
        careType: view.careType,
      };
      const dialog = document.createElement("dialog");
      dialog.id = "trend-report-preview";
      dialog.className = "places-modal";
      dialog.setAttribute("aria-labelledby", "trend-report-title");
      dialog.innerHTML = `<form class="places-modal__card">
 <div class="places-modal__copy">
 <h2 class="places-modal__title" id="trend-report-title">${h(label)}</h2>
 <wa-input id="trend-report-name" label="${word("reportTitle")}" value="${word("defaultTitle", { range })}" required autofocus maxlength="100"></wa-input>
 </div>
 <div class="places-modal__actions"><button type="button" class="btn-secondary" id="trend-report-cancel">${h(t("common.cancel"))}</button><button class="btn-primary" id="trend-report-confirm" type="submit">${word("reportGenerate")}</button></div></form>`;
      view.append(dialog);
      const input =
        /** @type {import("@awesome.me/webawesome/dist/components/input/input.js").default} */ (
          dialog.querySelector("#trend-report-name")
        );
      const confirm = /** @type {HTMLButtonElement} */ (
        dialog.querySelector("#trend-report-confirm")
      );
      const valid = () =>
        !!input.value?.trim() &&
        input.value.length <= 100 &&
        !/[\p{Cc}\p{Cf}]/u.test(input.value);
      input.addEventListener("input", () => {
        confirm.disabled = !valid();
      });
      dialog
        .querySelector("#trend-report-cancel")
        ?.addEventListener("click", () => dialog.close());
      dialog.addEventListener("close", () => dialog.remove(), { once: true });
      dialog.querySelector("form")?.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!valid() || control.off()) return;
        dialog.close();
        void jobs.startWith(
          { ...body, title: input.value.trim() },
          scope.siteCount,
          meta.snapshotId,
        );
      });
      dialog.showModal();
    },
  };
}
