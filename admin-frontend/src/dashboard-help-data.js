import { t } from "../../frontend/src/i18n/i18n.js";
import {
  formatDateTime,
  pacificDateKey,
} from "../../frontend/src/i18n/dates.js";
import { addDays } from "../../frontend/src/domain/reports-periods.js";
import { validateDashboardDataQuery } from "../../frontend/src/domain/dashboard-data-query.js";
import { periodOf, periodSearch } from "./pages/insights/insights-query.js";
import {
  formatCount,
  noDataFor,
  periodLabel,
} from "./pages/insights/insights.templates.js";
import { adminApi } from "./services/admin-api.js";

/**
 * Validate the read-only plan before using the reporting APIs.
 * @param {unknown} query @param {boolean} supervisor @param {AbortSignal} signal
 */
export async function liveDashboardAnswer(query, supervisor, signal) {
  if (query === "active") {
    if (!supervisor) return { text: t("admin.help.supervisorOnly") };
    const reply = await adminApi.getSystemStatus(signal);
    if (!Array.isArray(reply.sites) || !Number.isFinite(Date.parse(reply.now)))
      throw new Error("invalid_system_status");
    return {
      text: t("admin.help.active", {
        count: reply.sites.filter((site) => site.active === true).length,
        date: formatDateTime(reply.now),
      }),
      href: "/system-status",
      link: t("admin.status.menu"),
    };
  }
  const preset = query === "overdue" || query === "checks" ? query : null;
  const plan = validateDashboardDataQuery(
    preset === "overdue"
      ? {
          dataset: "issues",
          period: "current",
          filters: { responseState: "overdue" },
        }
      : preset === "checks"
        ? {
            dataset: "checks",
            period: "current",
            filters: { state: "completed" },
          }
        : query,
  );
  if (plan === "period_too_long")
    return { text: t("admin.help.dataPeriodTooLong") };
  if (!plan) return { text: t("admin.help.unknown") };

  const period = reportingPeriod(plan.period, plan.from, plan.to);
  const filters = { ...plan.filters };
  const searchFilters = { ...filters };
  if (plan.dataset === "checks") filters.source = "perimeter";

  let scope = t("admin.help.dataCitywide");
  if (plan.site) {
    const { sites } = await adminApi.reportingScopeOptions(
      { include: "sites" },
      signal,
    );
    const matches = sites.filter(
      (site) =>
        site.name?.trim().toLowerCase() === plan.site.trim().toLowerCase(),
    );
    if (matches.length !== 1) return { text: t("admin.help.dataSiteUnknown") };
    filters.siteIds = searchFilters.siteIds = matches[0].siteId;
    scope = matches[0].name;
  }

  const read =
    plan.dataset === "issues"
      ? adminApi.reportingIssues
      : plan.dataset === "checks"
        ? adminApi.reportingChecks
        : (params, signal) =>
            adminApi.reportingActivity(
              { ...params, dataset: plan.dataset },
              signal,
            );
  const queryParams = {
    ...period,
    ...filters,
    limit: "1",
    ...(plan.groupBy && { groupBy: plan.groupBy }),
  };
  if (plan.compareTo) {
    const secondPeriod = reportingPeriod(
      plan.compareTo,
      plan.compareFrom,
      plan.compareThrough,
    );
    const common = {
      ...filters,
      limit: "1",
      ...(plan.groupBy && { groupBy: plan.groupBy }),
    };
    const pair = await Promise.all([
      read(queryParams, signal),
      read({ ...common, ...secondPeriod }, signal),
    ]).catch((error) => {
      if (error.message === "future_period") return null;
      throw error;
    });
    if (!pair) return { text: t("admin.help.dataPeriodUnavailable") };
    return comparisonAnswer(pair, plan, scope, searchFilters);
  }
  let usedDefaultPeriod = false;
  const reply = await read(queryParams, signal).catch((error) => {
    if (error.message !== "future_period") throw error;
    if (plan.period !== "current") return null;
    usedDefaultPeriod = true;
    const { month: _, ...defaultParams } = queryParams;
    return read(defaultParams, signal);
  });
  if (!reply) return { text: t("admin.help.dataPeriodUnavailable") };
  if (
    !Number.isSafeInteger(reply.total) ||
    reply.total < 0 ||
    !Number.isFinite(Date.parse(reply.meta?.asOf)) ||
    !reply.meta?.interval?.startDay
  )
    throw new Error("invalid_reporting_count");

  const quality = reply.meta.dataQuality;
  const notes = [
    (quality?.state === "partial" || reply.meta.interval.incomplete) &&
      t("admin.help.partial"),
    quality?.reasons?.includes("stale_snapshot") &&
      t("admin.insights.quality.stale"),
  ].filter(Boolean);
  const details = {
    count: reply.total,
    month: periodLabel(reply.meta.interval),
    date: formatDateTime(reply.meta.asOf),
  };
  const lines = [];
  if (noDataFor(reply.meta)) {
    lines.push(t("admin.insights.quality.noCoverage"));
  } else if (preset) {
    lines.push(
      t(
        preset === "overdue" ? "admin.help.overdue" : "admin.help.checks",
        details,
      ),
    );
  } else {
    lines.push(
      t("admin.help.dataSummary", {
        ...details,
        metric: metricLabel(plan.dataset, reply.total),
        scope,
      }),
    );
    lines.push(filterLabel(plan.filters));
    if (plan.groupBy && reply.total > 0) {
      const groupLabels = {
        category: "admin.insights.field.category",
        severityBand: "admin.insights.field.severityBand",
        responseState: "admin.insights.field.responseState",
        state: "admin.insights.field.state",
        source: "admin.help.dataSource",
        site: "admin.insights.field.siteIds",
      };
      lines.push(
        t("admin.help.dataBreakdown", { field: t(groupLabels[plan.groupBy]) }),
      );
      if (!Array.isArray(reply.groups) || !reply.groups.length)
        throw new Error("invalid_reporting_breakdown");
      let shown = 0;
      for (const group of reply.groups) {
        if (!Number.isSafeInteger(group.count) || group.count < 1)
          throw new Error("invalid_reporting_breakdown");
        shown += group.count;
        lines.push(
          t("admin.help.dataGroup", {
            label: displayValue(plan.groupBy, group.label),
            count: formatCount(group.count),
          }),
        );
      }
      if (shown < reply.total)
        lines.push(
          t("admin.help.dataOther", {
            count: formatCount(reply.total - shown),
          }),
        );
    }
  }
  return {
    text: [
      usedDefaultPeriod && t("admin.help.periodFallback"),
      ...lines,
      ...notes,
    ]
      .filter(Boolean)
      .join("\n"),
    href: reportingLink(plan.dataset, reply.meta.interval, searchFilters),
    link: t("admin.insights.raw"),
  };
}

/** @param {string} period @param {string} [from] @param {string} [to]
 * @returns {Record<string, string>} */
function reportingPeriod(period, from, to) {
  if (period === "default") return { period: "month" };
  if (period === "range") return { period: "custom", from, to: addDays(to, 1) };
  const current = pacificDateKey(new Date()).slice(0, 7);
  const month =
    period === "current"
      ? current
      : period === "previous"
        ? addDays(`${current}-01`, -1).slice(0, 7)
        : period;
  return { period: "month", month };
}

/** @param {string} dataset @param {any} interval @param {Record<string, string>} filters */
function reportingLink(dataset, interval, filters) {
  const search = periodSearch(periodOf(interval));
  for (const [key, value] of Object.entries(filters)) search.set(key, value);
  return `/insights/raw/${dataset}?${search}`;
}

/** @param {string} dataset @param {number} count */
function metricLabel(dataset, count) {
  const metricKeys = {
    issues: "admin.insights.raw.issuesCount",
    checks: "admin.insights.raw.checksCount",
    complaints: "admin.insights.activity.count.complaints",
    "proactive-care": "admin.insights.activity.count.proactive-care",
  };
  return t(metricKeys[dataset], { count });
}

/** @param {Record<string, string>} [filters] */
function filterLabel(filters) {
  const applied = Object.entries(filters ?? {}).map(([key, value]) =>
    displayValue(key, value),
  );
  return applied.length
    ? t("admin.help.dataFilters", { filters: applied.join(" · ") })
    : "";
}

/**
 * @param {any[]} pair
 * @param {import("../../frontend/src/domain/dashboard-data-query.js").DashboardDataQuery} plan
 * @param {string} scope @param {Record<string, string>} filters
 */
function comparisonAnswer(pair, plan, scope, filters) {
  const [baseline, next] = pair;
  if (
    !baseline.meta?.snapshotId ||
    baseline.meta.snapshotId !== next.meta?.snapshotId
  )
    return { text: t("admin.help.compareSnapshotChanged") };
  if (
    pair.some(
      (reply) =>
        !reply.meta?.interval ||
        !Number.isSafeInteger(reply.total) ||
        reply.total < 0,
    )
  )
    throw new Error("invalid_reporting_count");
  const [firstPeriod, secondPeriod] = pair.map((reply) =>
    periodLabel(reply.meta.interval),
  );
  if (firstPeriod === secondPeriod)
    return { text: t("admin.help.compareSamePeriod") };
  const links = pair.map((reply) => ({
    href: reportingLink(plan.dataset, reply.meta.interval, filters),
    label: t("admin.help.compareOpen", {
      period: periodLabel(reply.meta.interval),
    }),
  }));
  if (pair.some((reply) => noDataFor(reply.meta)))
    return { text: t("admin.help.compareNoCoverage"), links };
  const lines = [
    t("admin.help.compareTotal", {
      scope,
      firstPeriod,
      secondPeriod,
      first: metricLabel(plan.dataset, baseline.total),
      second: metricLabel(plan.dataset, next.total),
      change: signedCount(next.total - baseline.total),
      date: formatDateTime(next.meta.asOf),
    }),
    filterLabel(plan.filters),
  ];
  if (
    pair.some(
      (reply) =>
        reply.meta.interval.incomplete ||
        reply.meta.dataQuality?.state === "partial",
    )
  )
    lines.push(t("admin.help.comparePartial"));
  if (plan.groupBy) {
    const [from, to] = pair.map((reply) => {
      if (!Array.isArray(reply.groups))
        throw new Error("invalid_reporting_breakdown");
      const counts = new Map();
      let shown = 0;
      for (const { label, groupKey, count } of reply.groups) {
        if (!Number.isSafeInteger(count) || count < 1)
          throw new Error("invalid_reporting_breakdown");
        shown += count;
        counts.set(groupKey ?? label, { label, count });
      }
      return { counts, complete: shown === reply.total };
    });
    if (from.counts.size || to.counts.size)
      lines.push(t("admin.help.compareGroups", { firstPeriod, secondPeriod }));
    const keys = new Set([...from.counts.keys(), ...to.counts.keys()]);
    for (const key of keys) {
      const first = from.counts.get(key);
      const second = to.counts.get(key);
      lines.push(
        t("admin.help.compareGroup", {
          label: displayValue(plan.groupBy, (first ?? second).label),
          first: comparisonCell(first?.count, from.complete),
          second: comparisonCell(second?.count, to.complete),
        }),
      );
    }
    if (!from.complete || !to.complete)
      lines.push(t("admin.help.compareTruncated"));
  }
  if (next.meta.dataQuality?.reasons?.includes("stale_snapshot"))
    lines.push(t("admin.insights.quality.stale"));
  return { text: lines.filter(Boolean).join("\n"), links };
}

/** @param {number} value */
function signedCount(value) {
  return (value > 0 ? "+" : "") + formatCount(value);
}

/** @param {number | undefined} count @param {boolean} complete */
function comparisonCell(count, complete) {
  if (count !== undefined) return formatCount(count);
  return complete ? formatCount(0) : "—";
}

/** @param {string} field @param {string | null} value */
function displayValue(field, value) {
  if (!value) return t("admin.insights.raw.notRecorded");
  switch (field) {
    case "severityBand":
      return t(`admin.insights.severity.${value}`);
    case "responseState":
      return t(`admin.insights.response.${value}`);
    case "state":
      return t(`admin.insights.raw.state.${value}`);
    case "source":
      return t(`admin.insights.raw.source.${value}`);
    case "issueStatus":
      return t(`admin.help.dataIssueStatus.${value}`);
    default:
      return value;
  }
}
