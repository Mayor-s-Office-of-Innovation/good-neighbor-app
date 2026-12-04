// Insights page shells. Loaded on first visit, so Manage never downloads them.
import "./insights.css";
import "./overview.view.js";
import "./raw-list.view.js";
import "./logged-activity.view.js";
import "./raw-record.view.js";
import "./site.view.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "../../dom.js";
import { returnPathTo } from "./insights-routes.js";
import "./trends.view.js";
import "./past-reports.js";

/** @param {string} segment a route id, still percent-encoded */
function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** @param {{ name: string, id: string }} route */
const pageTitle = (route) =>
  t(
    route.name === "insights-reports"
      ? "admin.insights.report.history.title"
      : route.name === "insights-trends"
        ? "admin.insights.trends"
        : "admin.insights.overview",
  );

/** @param {{ name: string, id: string }} route @param {string} search filters included */
export function insightsPageView(route, search) {
  const logged = route.name === "insights-activity";
  const raw = /^insights-(issue|check)s?$/.test(route.name);
  const checks = route.name.startsWith("insights-check");
  // A record takes the list's place on the page, so it has no list tabs.
  const record =
    route.name === "insights-issue" || route.name === "insights-check";
  const here = returnPathTo(window.location.pathname, search);
  return `<section class="insights" id="insights-page" aria-labelledby="insights-title">
    ${
      // Raw data draws its own title row, for Export CSV; Site and record pages name what only their data knows.
      raw || logged || route.name === "insights-site"
        ? ""
        : `<div class="page-head"><h1 id="insights-title" tabindex="-1">${escapeHtml(pageTitle(route))}</h1></div>`
    }
    ${
      route.name === "insights"
        ? "<insights-overview></insights-overview>"
        : route.name === "insights-site"
          ? `<insights-site data-site-id="${escapeHtml(decodeSegment(route.id))}" data-here="${escapeHtml(here)}"></insights-site>`
          : record
            ? `<insights-record data-kind="${checks ? "check" : "issue"}" data-id="${escapeHtml(decodeSegment(route.id))}"></insights-record>`
            : logged
              ? `<insights-logged-activity data-kind="${route.id === "complaints" ? "complaints" : "proactive-care"}"></insights-logged-activity>`
              : raw
                ? `<insights-raw-list data-kind="${checks ? "checks" : "issues"}"></insights-raw-list>`
                : route.name === "insights-reports"
                  ? "<insights-past-reports></insights-past-reports>"
                  : "<insights-trends></insights-trends>"
    }
  </section>`;
}
