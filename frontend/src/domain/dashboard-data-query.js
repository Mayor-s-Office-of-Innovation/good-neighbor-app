import { reportingRangeEnd } from "./reporting-range.js";

// Model output can select only dashboard reporting fields and operations.
/** @type {Record<"issues" | "checks" | "complaints" | "proactive-care", readonly string[]>} */
export const breakdownFields = {
  issues: ["category", "severityBand", "responseState", "site", "source"],
  checks: ["state", "site"],
  complaints: [],
  "proactive-care": [],
};

const issueFilters = {
  severityBand: ["minor", "moderate", "severe", "unknown"],
  issueStatus: ["open", "resolved"],
  responseState: [
    "awaiting",
    "overdue",
    "onTime",
    "late",
    "notTimed",
    "unknown",
  ],
  category: null,
};

const checkFilters = { state: ["completed", "unfinished"] };
const month = /^2\d{3}-(0[1-9]|1[0-2])$/;
const day = /^2\d{3}-\d{2}-\d{2}$/;

/**
 * @typedef {{ dataset: keyof typeof breakdownFields, period: string, from?: string,
 * to?: string, compareTo?: string, compareFrom?: string, compareThrough?: string,
 * site?: string, groupBy?: string, filters?: Record<string, string> }} DashboardDataQuery
 */

/** @param {unknown} value @returns {DashboardDataQuery | "period_too_long" | null} */
export function validateDashboardDataQuery(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const query = /** @type {Record<string, unknown>} */ (value);
  const {
    dataset,
    period,
    from,
    to,
    compareTo,
    compareFrom,
    compareThrough,
    site,
    groupBy,
    filters,
  } = query;
  if (
    Object.keys(query).some(
      (key) =>
        ![
          "dataset",
          "period",
          "from",
          "to",
          "compareTo",
          "compareFrom",
          "compareThrough",
          "site",
          "groupBy",
          "filters",
        ].includes(key),
    )
  )
    return null;
  if (
    dataset !== "issues" &&
    dataset !== "checks" &&
    dataset !== "complaints" &&
    dataset !== "proactive-care"
  )
    return null;
  if (!validPeriod(period, from, to)) return null;
  if (compareTo !== undefined) {
    if (
      !validPeriod(compareTo, compareFrom, compareThrough) ||
      (period === compareTo && from === compareFrom && to === compareThrough)
    )
      return null;
  } else if (compareFrom !== undefined || compareThrough !== undefined)
    return null;
  if (
    site !== undefined &&
    (typeof site !== "string" || !site.trim() || site.length > 100)
  )
    return null;
  if (
    groupBy !== undefined &&
    (typeof groupBy !== "string" || !breakdownFields[dataset].includes(groupBy))
  )
    return null;
  if (filters !== undefined) {
    if (!filters || typeof filters !== "object" || Array.isArray(filters))
      return null;
    const allowed = /** @type {Record<string, string[] | null>} */ (
      dataset === "issues"
        ? issueFilters
        : dataset === "checks"
          ? checkFilters
          : {}
    );
    for (const [key, filter] of Object.entries(filters)) {
      if (
        !Object.hasOwn(allowed, key) ||
        typeof filter !== "string" ||
        !filter.trim() ||
        filter.length > 100 ||
        (allowed[key] && !allowed[key].includes(filter))
      )
        return null;
    }
  }
  // The chat's dates are inclusive. An end on the API's exclusive
  // anniversary would become one day too long when sent to reporting.
  if (
    exceedsRangeLimit(period, from, to) ||
    exceedsRangeLimit(compareTo, compareFrom, compareThrough)
  )
    return "period_too_long";
  return /** @type {DashboardDataQuery} */ (value);
}

/** @param {unknown} period @param {unknown} from @param {unknown} to */
function validPeriod(period, from, to) {
  if (period === "range")
    return (
      typeof from === "string" &&
      typeof to === "string" &&
      isDayKey(from) &&
      isDayKey(to) &&
      from <= to
    );
  return (
    from === undefined &&
    to === undefined &&
    typeof period === "string" &&
    (["default", "current", "latest", "previous"].includes(period) ||
      month.test(period))
  );
}

/** @param {unknown} period @param {unknown} from @param {unknown} to */
function exceedsRangeLimit(period, from, to) {
  return (
    period === "range" &&
    typeof from === "string" &&
    typeof to === "string" &&
    to >= reportingRangeEnd(from)
  );
}

/** @param {string} date */
function isDayKey(date) {
  if (!day.test(date)) return false;
  const instant = new Date(date);
  return (
    Number.isFinite(instant.getTime()) &&
    instant.toISOString().slice(0, 10) === date
  );
}

export const dashboardDataFields = {
  breakdownFields,
  issueFilters,
  checkFilters,
};
