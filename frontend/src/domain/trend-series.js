// One definition of plotted values and fitted lines for the dashboard and its PDF.
export const ACTIONS = [
  "onsite",
  "call911",
  "callSfacc",
  "callSfpd",
  "otherCall",
  "file311",
  "otherAction",
];
/** @typedef {{day: string, partial?: boolean, checks: number | null, issues: number | null, severity: number | null, categories: string[], actions: Record<string, number>, resolutionHours: number | null, resolutionByAction: Record<string, number>, care?: Record<string, number>, complaints?: number, activityPartial?: boolean}} TrendDay */
/** @typedef {{ day: string, endDay?: string, partial?: boolean, value: number | string[] | null }} Point */
/** @typedef {{ metric: string, kind: "bar" | "line" | "category", points: Point[], unavailable?: boolean }} Chart */

/** Fit over the observed days, retaining the spacing across missing values.
 * @param {Point[]} points
 */
export function linearTrend(points) {
  const observations = points.flatMap(({ value, partial }, index) =>
    !partial && typeof value === "number" ? [{ index, value }] : [],
  );
  if (observations.length < 2) return [];
  const count = observations.length;
  const center =
    observations.reduce((sum, { index }) => sum + index, 0) / count;
  const mean = observations.reduce((sum, { value }) => sum + value, 0) / count;
  const spread = observations.reduce(
    (sum, { index }) => sum + (index - center) ** 2,
    0,
  );
  const covariance = observations.reduce(
    (sum, { index, value }) => sum + (index - center) * (value - mean),
    0,
  );
  return [observations[0].index, observations[count - 1].index].map(
    (index) => ({
      index,
      value: mean + (covariance / spread) * (index - center),
    }),
  );
}

/**
 * @param {TrendDay[]} days
 * @param {string} action
 * @param {string} resolutionAction
 * @param {boolean} actionsAvailable
 * @returns {Chart[]}
 */
export function trendCharts(days, action, resolutionAction, actionsAvailable) {
  return [
    {
      metric: "checks",
      kind: "bar",
      points: days.map(({ day, partial, checks }) => ({
        day,
        partial,
        value: checks,
      })),
    },
    {
      metric: "issues",
      kind: "bar",
      points: days.map(({ day, partial, issues }) => ({
        day,
        partial,
        value: issues,
      })),
    },
    {
      metric: "actions",
      kind: "bar",
      unavailable: !actionsAvailable,
      points: days.map(({ day, partial, checks, actions }) => ({
        day,
        partial,
        value:
          checks === null
            ? null
            : action
              ? (actions[action] ?? 0)
              : Object.values(actions).reduce((sum, n) => sum + n, 0),
      })),
    },
    {
      metric: "resolution",
      kind: "line",
      unavailable: Boolean(resolutionAction) && !actionsAvailable,
      points: days.map(
        ({ day, partial, resolutionHours, resolutionByAction }) => ({
          day,
          partial,
          value: resolutionAction
            ? (resolutionByAction[resolutionAction] ?? null)
            : resolutionHours,
        }),
      ),
    },
    {
      metric: "category",
      kind: "category",
      points: days.map(({ day, partial, categories }) => ({
        day,
        partial,
        value: categories,
      })),
    },
    {
      metric: "severity",
      kind: "line",
      points: days.map(({ day, partial, severity }) => ({
        day,
        partial,
        value: severity,
      })),
    },
  ];
}

/**
 * @param {TrendDay[]} days
 * @param {string} careType
 * @param {boolean} available
 * @returns {Chart[]}
 */
export function loggedActivityCharts(days, careType, available) {
  const weekly = days.length > 42;
  const care = days.map(({ day, partial, activityPartial, care }) => ({
    day,
    partial: Boolean(partial || activityPartial),
    value:
      care === undefined
        ? null
        : careType
          ? (care[careType] ?? 0)
          : Object.values(care).reduce((sum, value) => sum + value, 0),
  }));
  /** @type {Point[]} */
  const complaints = [];
  const step = weekly ? 7 : 1;
  for (let i = 0; i < days.length; i += step) {
    const bucket = days.slice(i, i + step);
    const first = bucket[0];
    const last = bucket[bucket.length - 1];
    const partial = bucket.some((day) => day.partial || day.activityPartial);
    const observed = bucket.filter((day) => day.complaints !== undefined);
    complaints.push({
      day: first.day,
      ...(weekly ? { endDay: last.day } : {}),
      partial: weekly
        ? observed.length > 0 &&
          (observed.length < bucket.length || bucket.length < step || partial)
        : partial,
      value: observed.length
        ? observed.reduce((sum, day) => sum + (day.complaints ?? 0), 0)
        : null,
    });
  }
  return [
    { metric: "care", kind: "bar", points: care, unavailable: !available },
    {
      metric: weekly ? "complaintsWeekly" : "complaints",
      kind: "bar",
      points: complaints,
      unavailable: !available,
    },
  ];
}
