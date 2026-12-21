import { filterDrawer } from "./filter-drawer.js";
import { sourceLabel } from "./issue-explanation.js";
import { dataNotes } from "./data-notes.js";
import {
  issuesWithDuePeriods,
  roundedOverduePercent,
} from "../../../../frontend/src/domain/reporting-metrics.js";
import "@awesome.me/webawesome/dist/components/tooltip/tooltip.js";
// Kept apart from the element, so its markup can be tested without a page.
import { hasKey, t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "../../dom.js";
import { CONCERN_RULES } from "./concern-rules.js";
import {
  MAX_SEARCH,
  OVERVIEW_FILTERS,
  SHOW,
  sortDir,
} from "./insights-query.js";
import { jobButtonView } from "./job-action.js";
import {
  countWords,
  formatCount,
  helpTip,
  noDataFor,
  oneDecimal,
  periodAlertRow,
  periodLabel,
  severityBand,
} from "./insights.templates.js";

/** @typedef {import("./insights-query.js").OverviewState} OverviewState */
/** @typedef {import("./insights-session.js").Option} Option */
/** @typedef {import("./insights-session.js").FilterOptions} FilterOptions */
/** @typedef {Record<string, any>} SiteRow */

/**
 * Options load after the page, so they're refilled in place.
 * @param {string} allLabel
 * @param {Option[]} options
 * @param {string} selected
 * @param {string} [me] the signed-in manager's ID; listed first so they find their own Sites at once
 */
export function optionsView(allLabel, options, selected, me = "") {
  // A value from a link that the options don't list still shows as chosen.
  const listed =
    selected && !options.some((o) => o.value === selected)
      ? [...options, { value: selected, label: selected }]
      : options;
  const own = me ? listed.find((o) => o.value === me) : undefined;
  const rest = own
    ? listed
        .filter((o) => o !== own)
        .sort((a, b) => a.label.localeCompare(b.label))
    : listed;
  /** @param {Option} o @param {string} [label] */
  const option = (o, label = o.label) =>
    `<wa-option value="${escapeHtml(o.value)}">${escapeHtml(label)}</wa-option>`;
  return `<wa-option value="">${escapeHtml(allLabel)}</wa-option>${
    own
      ? `${option(own, t("admin.insights.filter.me", { name: own.label }))}<wa-divider></wa-divider>`
      : ""
  }${rest.map((o) => option(o)).join("")}`;
}

/**
 * label: what it filters, so a chosen value is still announced with its field.
 * @param {string} name
 * @param {string} allLabel
 * @param {Option[]} options
 * @param {string} selected
 * @param {{ label: string, me?: string }} named
 */
export function select(name, allLabel, options, selected, { label, me = "" }) {
  return `<wa-select data-filter="${name}" data-all-label="${escapeHtml(allLabel)}" label="${escapeHtml(label)}" placeholder="${escapeHtml(allLabel)}" value="${escapeHtml(selected)}" size="s">${optionsView(allLabel, options, selected, me)}</wa-select>`;
}

/** @param {string} key admin.insights.label.* @param {string} body @param {string} [help] */
export const controlRow = (key, body, help = "") => {
  const label = `<span class="insights__clabel" id="insights-label-${key}" data-control-label="${key}">${escapeHtml(t(`admin.insights.label.${key}`))}</span>`;
  return `<div class="insights__crow">${help ? `<div class="insights__control-heading">${label}${help}</div>` : label}<div class="insights__cbody">${body}</div></div>`;
};

/**
 * Drawn once; later changes update it in place, so search keeps focus.
 * @param {OverviewState} state
 * @param {FilterOptions} options
 * @param {string} [me] the signed-in manager's ID; "" for anyone who manages no Sites
 */
export function filtersView(state, options, me = "") {
  return `<div class="insights__controls">
    ${controlRow("search", `<wa-input id="insights-search" type="search" value="${escapeHtml(state.q)}" placeholder="${escapeHtml(t("admin.insights.search"))}" aria-label="${escapeHtml(t("admin.insights.search"))}" maxlength="${MAX_SEARCH}" size="s" pill with-clear><wa-icon name="magnifying-glass" slot="start" aria-hidden="true"></wa-icon></wa-input>`)}
    ${periodAlertRow()}
    ${controlRow(
      "status",
      `<div class="insights__seg" role="group" aria-labelledby="insights-label-status">${SHOW.map(
        (value) =>
          `<button type="button" class="btn-plain" data-show="${value}" aria-pressed="${state.show === value}">${escapeHtml(t(`admin.insights.show.${value}`))}</button>`,
      ).join("")}</div>
      <button class="btn-link" id="insights-explain-concerns" type="button" popovertarget="insights-concern-criteria">${escapeHtml(t("admin.insights.show.explain"))}</button>
      <div id="insights-concern-criteria" class="insights__tip-body" popover>
        <ul>${[
          t("admin.insights.show.helpTop.checks"),
          t("admin.insights.show.helpTop.severe", {
            severe: CONCERN_RULES.severeIssues,
          }),
          t("admin.insights.show.helpTop.issues", {
            issues: CONCERN_RULES.issuesPer30Days,
          }),
          t("admin.insights.show.helpTop.response", {
            days: CONCERN_RULES.unresolvedDays,
          }),
        ]
          .map((rule) => `<li>${escapeHtml(rule)}</li>`)
          .join("")}</ul>
        ${sourceLabel("system")}
      </div>`,
    )}
    ${filterDrawer(
      overviewFiltersLabel(state),
      `${select("managerId", t("admin.insights.filter.managerId"), options.managerId, state.managerId, { label: t("admin.insights.field.managerId"), me })}
      ${select("providerId", t("admin.insights.filter.providerId"), options.providerId, state.providerId, { label: t("admin.insights.field.providerId") })}
      ${select("department", t("admin.insights.filter.department"), options.department, state.department, { label: t("admin.insights.field.department") })}`,
    )}
  </div>`;
}

/** @param {OverviewState} state */
export function overviewFiltersLabel(state) {
  const count = OVERVIEW_FILTERS.filter((key) => state[key]).length;
  return count
    ? t("admin.insights.raw.filtersOn", { count })
    : t("admin.insights.raw.filters");
}

/** @param {string} key */
const muted = (key) => `<span class="muted">${escapeHtml(t(key))}</span>`;
// Before the records begin, a zero would claim a quiet period.
const unavailable = () =>
  `<span class="insights__unknown">${escapeHtml(t("admin.insights.unavailable"))}</span>`;

/** @param {SiteRow} row */
function overduePercent(row) {
  const total = issuesWithDuePeriods(
    row.activity.issuesCreated,
    row.response.notTimed,
  );
  if (total <= 0) return muted("admin.insights.none");
  const count = row.response.overdue;
  const value = formatCount(roundedOverduePercent(count, total));
  const label = escapeHtml(
    t("admin.insights.overdueShare", {
      count: formatCount(count),
      total: formatCount(total),
    }),
  );
  return `<span data-overdue-percent title="${label}">${escapeHtml(t("admin.insights.overduePercent", { value }))}</span>`;
}

/** The Site page's Checks a day, so the two pages never disagree. @param {SiteRow} row */
function checksMeter(row) {
  const perDay = row.checksPerDay;
  if (perDay === null || perDay === undefined)
    return muted("admin.insights.none");
  const value = oneDecimal(perDay);
  const number = `<span class="insights__meter-n" data-checks-per-day>${escapeHtml(value)}</span>`;
  const owed = row.checksOwedPerDay;
  // A Site that owes no Checks has no target, so a bar would invent one.
  if (owed === null || owed === undefined) return number;
  if (owed <= 0) return number;
  const completed = Math.round((perDay / owed) * 100);
  const band =
    completed <= 25
      ? "red"
      : completed <= 50
        ? "orange"
        : completed <= 75
          ? "yellow"
          : "green";
  const description = escapeHtml(
    t("admin.insights.checksMeter", {
      value,
      owed,
      completed: formatCount(completed),
    }),
  );
  return `${number}<span class="insights__meter insights__meter--checks" role="img"
    data-checks-meter="${band}" aria-label="${description}" title="${description}">
    <span style="inline-size:${Math.min(100, completed)}%"></span></span>`;
}

/** @param {SiteRow} row */
function missingData(row) {
  const reasons = new Set(row.unknownEvidence ?? []);
  if (row.status !== "inactive") {
    if (row.publicContact?.state === "missing") reasons.add("noPublicContact");
    if (row.siteContact?.state === "missing") reasons.add("noSiteContact");
  }
  const pills = [
    ["publicContact", "admin.insights.unknownReason.publicContact"],
    ["siteContact", "admin.insights.unknownReason.siteContact"],
    ["terms", "admin.insights.noTerms"],
    ["noPublicContact", "admin.insights.noPublicContact"],
    ["noSiteContact", "admin.insights.unknownReason.noSiteContact"],
  ].filter(([reason]) => reasons.has(reason));
  return pills.length
    ? `<div class="insights__unknown-reasons">${pills
        .map(([reason, key]) => {
          const id = `insights-missing-${escapeHtml(row.siteId)}-${reason}`;
          const fix =
            reason === "terms"
              ? "terms"
              : reason === "noSiteContact"
                ? "contact"
                : reason === "noPublicContact"
                  ? "public"
                  : "";
          const target = `/sites/${encodeURIComponent(row.siteId)}?section=${fix === "terms" ? "compliance" : "details"}&amp;fix=${fix}`;
          const chip =
            fix && row.status !== "inactive"
              ? `<a href="${target}" data-route data-correction class="insights__chip" id="${id}" data-missing-reason="${reason}">${escapeHtml(t(key))}</a>`
              : `<span class="insights__chip" id="${id}" tabindex="0" data-missing-reason="${reason}">${escapeHtml(t(key))}</span>`;
          return `${chip}<wa-tooltip for="${id}">${escapeHtml(t(`admin.insights.missingHelp.${reason}`))}${sourceLabel("system")}</wa-tooltip>`;
        })
        .join("")}</div>`
    : muted("admin.insights.none");
}

/** @param {string} band minor, moderate, severe or unknown */
export function bandView(band) {
  return `<span class="insights__sev" data-severity="${band}"><span class="insights__dot" aria-hidden="true"></span>${escapeHtml(t(`admin.insights.severity.${band}`))}</span>`;
}

/** @param {number | null} severity */
export function severityView(severity) {
  return bandView(severityBand(severity));
}

/** @param {SiteRow} row @param {{ selected: Set<string>, noData: boolean, siteHref: (id: string) => string, names: Record<string, Map<string, string>> }} view */
function siteRow(row, { selected, noData, siteHref, names }) {
  // Phones show each row as a labelled card, so cells carry their column name.
  const label = (/** @type {string} */ key) =>
    `data-label="${escapeHtml(t(`admin.insights.col.${key}`))}"`;
  const manager =
    row.managerId && (names.managerId.get(row.managerId) ?? row.managerId);
  return `<tr role="row" data-site-row="${escapeHtml(row.siteId)}">
    <td role="cell"><wa-checkbox data-select-site="${escapeHtml(row.siteId)}" ${selected.has(row.siteId) ? "checked" : ""}><span class="visually-hidden">${escapeHtml(t("admin.insights.selectSite", { name: row.name ?? row.siteId }))}</span></wa-checkbox></td>
    <th role="rowheader" scope="row" ${label("site")}><a href="${escapeHtml(siteHref(row.siteId))}" data-route data-site-link="${escapeHtml(row.siteId)}">${escapeHtml(row.name ?? row.siteId)}</a>${
      manager
        ? `<div class="muted" data-manager="${escapeHtml(row.managerId)}">${escapeHtml(manager)}</div>`
        : ""
    }${row.status === "inactive" ? `<div class="muted">${escapeHtml(t("admin.insights.inactive"))}</div>` : ""}</th>
    <td role="cell" class="insights__num" ${label("checks")} data-checks>${
      noData ? unavailable() : checksMeter(row)
    }</td>
    <td role="cell" class="insights__num" ${label("response")} data-response-cell>${noData ? unavailable() : overduePercent(row)}</td>
    <td role="cell" ${label("severity")} data-issues>${
      noData
        ? unavailable()
        : row.activity.issuesCreated
          ? severityView(row.maxSeverity)
          : muted("admin.insights.none")
    }</td>
    <td role="cell" ${label("missingData")} data-missing-data>${missingData(row)}</td>
    <td role="cell" class="insights__chev" aria-hidden="true"><wa-icon name="chevron-right"></wa-icon></td>
  </tr>`;
}

/** Outside the table, so a load leaves them in place. */
export function overviewBarView() {
  return `<div class="insights__report-actions">
    <div class="insights__result-context">
      <p role="status" id="insights-count"></p>
      ${dataNotes("overview")}
    </div>
    ${jobButtonView("insights-report", t("admin.insights.report.button"))}
  </div>`;
}

/**
 * @param {Record<string, any>} reply
 * @param {OverviewState} state
 * @param {number | null} total every Site, once known
 * @returns {string} e.g. "22 Sites (out of 500)" when the view or filters narrow the list
 */
export function countText(reply, state, total) {
  const count = reply.siteCount;
  const narrowed =
    state.show !== "all" ||
    [state.q, ...OVERVIEW_FILTERS.map((k) => state[k])].some(Boolean);
  return narrowed && total !== null && total > count
    ? countWords("admin.insights.siteCountOf", count, {
        total: formatCount(total),
      })
    : countWords("admin.insights.siteCount", count);
}

/** The header box ticks when every listed Site is picked. @param {string[]} listedIds @param {string[]} selected */
export function selectAllState(listedIds, selected) {
  const picked = new Set(selected);
  const all = listedIds.length > 0 && listedIds.every((id) => picked.has(id));
  return { checked: all, indeterminate: !all && selected.length > 0 };
}

// The column header that orders by each sort key.
/** @type {Record<string, string>} */
const SORT_COLUMN = {
  name: "site",
  checksPerDay: "checks",
  overdueLate: "response",
  maxSeverity: "severity",
};

/** @param {string} key admin.insights.col.* @param {boolean} num @param {OverviewState} state */
function columnHead(key, num, state) {
  const tip = hasKey(`admin.insights.colHelp.${key}`)
    ? helpTip(
        `insights-tip-col-${key}`,
        t(`admin.insights.col.${key}`),
        t(`admin.insights.colHelp.${key}`) +
          (key === "checks" ? " " + t("admin.insights.checkClosure") : ""),
        true,
      )
    : "";
  const words = t(`admin.insights.col.${key}`).split(" ");
  const last = words.pop();
  const cls = num ? 'class="insights__num"' : "";
  const sortKey = Object.keys(SORT_COLUMN).find((s) => SORT_COLUMN[s] === key);
  if (!sortKey)
    // The "?" stays on the line with the last word instead of wrapping alone.
    return `<th role="columnheader" scope="col" ${cls}>${escapeHtml(words.join(" "))} <span class="insights__nowrap" data-sort-last>${escapeHtml(last ?? "")}${tip}</span></th>`;
  const sorted = state.sort === sortKey;
  const dir = sortDir(state);
  const ariaSort = sorted
    ? dir === "asc"
      ? "ascending"
      : "descending"
    : "none";
  const arrow = sorted ? (dir === "asc" ? "↑" : "↓") : "↕";
  const prefix = words.length
    ? `<span data-sort-prefix>${escapeHtml(words.join(" "))}</span> `
    : "";
  return `<th role="columnheader" scope="col" ${cls} aria-sort="${ariaSort}"><span class="insights__column-heading"><button type="button" class="btn-plain insights__sort${sorted ? " is-sorted" : ""}" data-sort-key="${sortKey}">${prefix}<span class="insights__nowrap" data-sort-last>${escapeHtml(last ?? "")}<span class="insights__sort-arrow" aria-hidden="true">${arrow}</span></span></button>${tip}</span></th>`;
}

/**
 * shown: rows drawn so far; the rest wait for Load more.
 * @param {{ reply: Record<string, any>, state: OverviewState, siteHref: (id: string) => string, names: Record<string, Map<string, string>>, shown?: number }} view
 */
export function resultsView({
  reply,
  state,
  siteHref,
  names,
  shown = Infinity,
}) {
  const rows = /** @type {SiteRow[]} */ (reply.sites);
  const interval = reply.meta.interval;
  const selected = new Set(state.selected);
  const noData = noDataFor(reply.meta);
  if (!rows.length) return emptyView(reply, state);
  return `<div class="table-wrap insights__table insights__table--overview" data-insights-table>
    <table role="table">
      <caption class="visually-hidden">${escapeHtml(t("admin.insights.tableCaption", { period: periodLabel(interval) }))}</caption>
      <thead role="rowgroup"><tr role="row">
        <th role="columnheader" scope="col"><wa-checkbox id="insights-select-all"><span class="visually-hidden">${escapeHtml(t("admin.insights.selectAll"))}</span></wa-checkbox></th>
        ${columnHead("site", false, state)}${columnHead("checks", true, state)}${columnHead("response", true, state)}${columnHead("severity", false, state)}${columnHead("missingData", false, state)}
        <th role="columnheader" scope="col"><span class="visually-hidden">${escapeHtml(t("admin.insights.col.open"))}</span></th>
      </tr></thead>
      <tbody role="rowgroup">${rows
        .slice(0, shown)
        .map((row) =>
          siteRow(row, {
            selected,
            noData,
            siteHref,
            names,
          }),
        )
        .join("")}</tbody>
    </table>
  </div>${rows.length > shown ? `<button type="button" class="btn-secondary insights__more" data-more-sites>${escapeHtml(t("admin.status.loadMore"))}</button>` : ""}`;
}

/** Each empty case offers the one step that shows Sites again. @param {Record<string, any>} reply @param {OverviewState} state */
function emptyView(reply, state) {
  if (noDataFor(reply.meta))
    return `<p class="empty-state" data-insights-empty="no-data">${escapeHtml(t("admin.insights.empty.noRows"))}</p>`;
  const filtered = [state.q, ...OVERVIEW_FILTERS.map((k) => state[k])].some(
    Boolean,
  );
  const showAll = `<button type="button" class="btn-secondary" data-show="all">${escapeHtml(t("admin.insights.showAll"))}</button>`;
  if (!filtered && state.show === "top")
    return `<div class="empty-state" data-insights-empty="top"><p>${escapeHtml(t("admin.insights.empty.top"))}</p>${showAll}</div>`;
  if (!filtered)
    return `<p class="empty-state" data-insights-empty="none">${escapeHtml(t("admin.insights.empty.noRows"))}</p>`;
  // Top concerns or Unknown data may be what hides the rows, not the filters.
  return `<div class="empty-state" data-insights-empty="filtered"><p>${escapeHtml(t("admin.insights.empty.filtered"))}</p><button type="button" class="btn-secondary" id="insights-clear-filters">${escapeHtml(t("admin.insights.clearFilters"))}</button>${state.show === "all" ? "" : showAll}</div>`;
}

/** @param {number} selected @returns {{ label: string, why: string }} */
export function reportButtonText(selected) {
  return selected
    ? {
        label: t("admin.insights.report.buttonCount", { count: selected }),
        why: "",
      }
    : {
        label: t("admin.insights.report.button"),
        why: t("admin.insights.report.needSites"),
      };
}

/** @param {{ count: number }} view */
export function reportDialogView({ count }) {
  return `<dialog id="insights-report-dialog" class="places-modal" aria-labelledby="insights-report-title" aria-describedby="insights-report-description">
    <form class="places-modal__card" method="dialog">
      <div class="places-modal__copy">
        <h2 class="places-modal__title" id="insights-report-title">${escapeHtml(t("admin.insights.report.title", { count }))}</h2>
        <p id="insights-report-description" class="places-modal__text">${escapeHtml(t("admin.insights.report.description"))}</p>
      </div>
      <div class="places-modal__actions">
        <button class="btn-outline" value="cancel">${escapeHtml(t("common.cancel"))}</button>
        <button class="btn-primary" value="confirm" id="insights-report-confirm">${escapeHtml(t("admin.insights.report.confirm"))}</button>
      </div>
    </form>
  </dialog>`;
}
