import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "../../dom.js";
import { MODE_HOME } from "./insights-routes.js";

// Manage loads this file, so the message shows without downloading Insights.
export function insightsOffView() {
  return `<section class="empty-state" id="insights-off" aria-labelledby="insights-title">
    <h1 id="insights-title" tabindex="-1">${escapeHtml(t("admin.insights.off.title"))}</h1>
    <p class="muted">${escapeHtml(t("admin.insights.off.body"))}</p>
    <a class="btn-secondary" href="${MODE_HOME.manage}" data-route data-insights-off-manage>${escapeHtml(t("admin.insights.off.manage"))}</a>
  </section>`;
}

/** @param {string} path a path already checked by safeReturnPath */
export function insightsReturnLink(path) {
  return path
    ? `<a class="site-back-link" id="insights-return" href="${escapeHtml(path)}" data-route><wa-icon name="chevron-left" aria-hidden="true"></wa-icon> ${escapeHtml(t("admin.insights.back"))}</a>`
    : "";
}
