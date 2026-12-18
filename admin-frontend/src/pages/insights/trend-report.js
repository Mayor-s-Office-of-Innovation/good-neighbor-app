import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml as h } from "../../dom.js";
import { JobAction, jobButtonView } from "./job-action.js";
import { formatInstant, rangeLabel } from "./insights.templates.js";
import { periodApiParams } from "./insights-query.js";
import { careLabel, activityWord } from "./logged-activity.templates.js";
import { sessionOf } from "./insights-session.js";

const buttonId = "trend-report";

/**
 * @param {string} key
 * @param {Record<string,string>} [values]
 */
const word = (key, values) => h(t("admin.insights.trend." + key, values));
export const trendReportButton = () =>
  `<div class="trends__report-actions">${jobButtonView(buttonId, t("admin.insights.report.button"))}</div>`;

/** Keep the report request independent of later edits to the page.
 * @param {import("./trends.view.js").InsightsTrends} view
 */
export function trendReportControl(view) {
  const label = t("admin.insights.report.button");
  const jobs = sessionOf(view).trendJobs;
  const control = new JobAction(view, {
    id: buttonId,
    jobs,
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
          (groups[k] ?? []).map((id) => view.names[k]?.get(id) ?? ""),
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
      const filters = Object.entries(groups).map(([key, values]) => {
        const name =
          key === "neighborhood"
            ? word(key)
            : h(t("admin.insights.field." + key));
        const names = labels[key] ?? values;
        return `<li>${name} · ${key === "managerId" || names.some((n) => !n) ? word("reportSelection", { count: String(values.length) }) : h(names.join(", "))}</li>`;
      });
      if (siteIds.length) {
        const names = siteIds.map(
          (id) => view.options?.sites.find((site) => site.siteId === id)?.name,
        );
        filters.push(
          `<li>${word("reportIndividual")} · ${names.every(Boolean) ? h(names.join(", ")) : siteIds.length}</li>`,
        );
      }
      const dialog = document.createElement("dialog");
      dialog.id = "trend-report-preview";
      dialog.className = "places-modal";
      dialog.setAttribute("aria-labelledby", "trend-report-title");
      dialog.innerHTML = `<form class="places-modal__card">
 <div class="places-modal__copy">
 <h2 class="places-modal__title" id="trend-report-title" tabindex="-1" autofocus>${h(label)}</h2>
 <wa-input id="trend-report-name" label="${word("reportTitle")}" value="${word("defaultTitle", { range })}" required maxlength="100" hint="${word("reportHint")}"></wa-input>
 <dl>
 <dt>${word("reportRange")}</dt><dd>${word("reportDates", { range })}</dd>
 <dt>${word("reportFreshness")}</dt><dd>${h(formatInstant(meta.asOf ?? meta.evaluatedAt))}</dd>
 <dt>${word("reportScope")}</dt><dd>${scope.siteCount === 1 ? word("singleSite") : word("countOnly", { count: String(scope.siteCount) })}${filters.length ? `<ul>${filters.join("")}</ul>` : ` · ${word("allSites")}`}</dd>
 <dt>${word("reportFilters")}</dt><dd><ul>
 <li>${word("actions")} · ${word(body.action || "allActions")}</li>
 <li>${word("resolution")} · ${word(body.resolutionAction || "allActions")}</li>
 <li>${word("care")} · ${body.careType ? careLabel(body.careType) : activityWord("activity.allTypes")}</li></ul></dd></dl>
 <p>${word("reportContents")}</p><p>${word("reportRetention")}</p>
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
