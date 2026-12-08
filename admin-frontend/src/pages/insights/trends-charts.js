import { dayInstant } from "../../../../frontend/src/domain/reports-periods.js";
import { formatMonthDay } from "../../../../frontend/src/i18n/dates.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "../../dom.js";
import { formatCount, formatDay } from "./insights.templates.js";

/** @typedef {{day: string, partial?: boolean, checks: number | null, issues: number | null, severity: number | null, categories: string[], actions: Record<string, number>, resolutionHours: number | null, resolutionByAction: Record<string, number>, care?: Record<string, number>, complaints?: number, activityPartial?: boolean}} TrendDay */
/** @typedef {{ day: string, endDay?: string, partial?: boolean, value: number | string[] | null }} Point */
/** @typedef {{ metric: string, kind: "bar" | "line" | "category", points: Point[], unavailable?: boolean }} Chart */

const word = (/** @type {string} */ key) =>
  escapeHtml(t(`admin.insights.trend.${key}`));
const number = (/** @type {number} */ value) =>
  formatCount(Math.round(value * 10) / 10);
const W = 540;
const RIGHT = 22;
const TOP = 16;

/** Fit over the observed days, retaining the spacing across missing values.
 * @param {Point[]} points
 */
function linearTrend(points) {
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

/** @param {Point[]} points @param {Chart["kind"]} kind @param {string} metric */
function plot(points, kind, metric) {
  const categories = [
    ...new Set(
      points.flatMap(({ value }) => (Array.isArray(value) ? value : [])),
    ),
  ].sort((a, b) => a.localeCompare(b));
  const categorical = kind === "category";
  const weekly = metric === "complaintsWeekly";
  const left = categorical ? 180 : 70;
  const height = categorical ? Math.max(164, categories.length * 25 + 25) : 190;
  const step = (W - left - RIGHT) / points.length;
  const max = Math.max(
    1,
    ...points.map(({ value }) => (typeof value === "number" ? value : 0)),
  );
  const severity = metric === "severity";
  const ceiling = severity
    ? 5
    : kind === "bar"
      ? Math.max(4, Math.ceil(max / 4) * 4)
      : max;
  const floor = severity ? 1 : 0;
  const x = (/** @type {number} */ index) =>
    Math.round((left + step * (index + 0.5)) * 100) / 100;
  const y = (/** @type {number} */ value) =>
    Math.round(
      (height - ((value - floor) / (ceiling - floor)) * (height - TOP)) * 100,
    ) / 100;
  const axis = categorical
    ? categories.map((label, index) => ({
        label,
        y: TOP + ((index + 0.5) * (height - TOP)) / categories.length,
      }))
    : [0, 1, 2, 3, 4].map((index) => {
        const value = floor + ((ceiling - floor) * index) / 4;
        return { label: number(value), y: y(value) };
      });
  /** @type {string[]} */
  const line = [];
  const marks = points
    .map(({ value }, index) => {
      if (value === null) return "";
      if (Array.isArray(value))
        return value
          .map(
            (category) =>
              `<circle cx="${x(index)}" cy="${axis[categories.indexOf(category)].y}" r="3.2"/>`,
          )
          .join("");
      if (kind === "bar") {
        const top = y(value);
        return value === 0
          ? ""
          : `<rect x="${x(index) - step * 0.36}" width="${step * 0.72}" y="${top}" height="${height - top}"/>`;
      }
      line.push(
        `${index > 0 && points[index - 1].value !== null ? "L" : "M"}${x(index)} ${y(value)}`,
      );
      return `<circle cx="${x(index)}" cy="${y(value)}" r="${points.length > 90 ? 1.8 : 3.2}"/>`;
    })
    .join("");
  const trend = categorical ? [] : linearTrend(points);
  const partialPoints = points.flatMap(({ partial }, index) =>
    partial ? [index] : [],
  );
  const hoverDays = points
    .map(({ day, endDay, value, partial }, index) => {
      const date =
        endDay && endDay !== day
          ? `${formatDay(day)} – ${formatDay(endDay)}`
          : formatDay(day);
      const formattedNumber =
        typeof value === "number"
          ? formatCount(Math.round(value * 100) / 100)
          : "";
      const values = Array.isArray(value)
        ? value
        : value === null
          ? []
          : [
              metric === "resolution"
                ? t("admin.insights.trend.hours", { value: formattedNumber })
                : formattedNumber,
            ];
      const labels = [
        ...(values.length ? values : [t("admin.insights.trend.noValue")]),
        ...(partial
          ? [
              t(
                weekly
                  ? "admin.insights.trend.partialWeek"
                  : "admin.insights.trend.partialDay",
              ),
            ]
          : []),
      ];
      const tooltipWidth = categorical ? 320 : endDay ? 220 : 150;
      const tooltipX = Math.max(
        8,
        Math.min(x(index) - tooltipWidth / 2, W - RIGHT - tooltipWidth),
      );
      return `<g class="trends__day-hover">
      <rect class="trends__day-target" role="img" tabindex="${index === 0 ? 0 : -1}"
        aria-label="${escapeHtml([date, ...labels].join(" · "))}"
        x="${left + index * step}" y="${TOP}" width="${step}" height="${height - TOP}"/>
      <foreignObject class="trends__tooltip" aria-hidden="true" x="${tooltipX}" y="${TOP + 5}"
        width="${tooltipWidth}" height="${height}">
        <div class="trends__tooltip-content">
          <strong>${escapeHtml(date)}</strong>
          ${labels.map((label) => `<div>${escapeHtml(label)}</div>`).join("")}
        </div>
      </foreignObject>
    </g>`;
    })
    .join("");
  const dates = [
    ...new Set([
      0,
      ...[1, 2, 3, 4].map((index) =>
        Math.round(((points.length - 1) * index) / 4),
      ),
    ]),
  ];
  return `<div class="trends__plot">
    <svg viewBox="0 0 ${W} ${height + 30}" role="group" aria-labelledby="trend-${metric}" aria-description="${word(weekly ? "keyboardWeeks" : "keyboardDays")}">
      <g aria-hidden="true">
      ${partialPoints.map((index) => `<rect class="trends__partial-day" x="${left + index * step}" y="${TOP}" width="${step}" height="${height - TOP}"/>`).join("")}
      ${
        categorical
          ? ""
          : `<text class="trends__axis-label" text-anchor="middle"
        transform="translate(15 ${(TOP + height) / 2}) rotate(-90)">${word(`${metric}Axis`)}</text>`
      }
      ${axis
        .map(
          ({
            label,
            y,
          }) => `<line x1="${left}" x2="${W - RIGHT}" y1="${y}" y2="${y}"/>
        <text text-anchor="end" x="${left - 10}" y="${y + 4}">${escapeHtml(label.length > 25 ? label.slice(0, 24) + "…" : label)}<title>${escapeHtml(label)}</title></text>`,
        )
        .join("")}
      ${dates
        .map(
          (index) =>
            `<text text-anchor="middle" x="${x(index)}" y="${height + 21}">${escapeHtml(formatMonthDay(dayInstant(points[index].day)))}</text>`,
        )
        .join("")}
      <g class="trends__marks"><path d="${line.join(" ")}"/>${marks}</g>
      ${
        trend.length
          ? `<clipPath id="trend-clip-${metric}">
        <rect x="${left}" y="${TOP - 1}" width="${W - left - RIGHT}" height="${height - TOP + 2}"/>
      </clipPath><path class="trends__fit" clip-path="url(#trend-clip-${metric})"
        d="${trend.map(({ index, value }, i) => `${i ? "L" : "M"}${x(index)} ${y(value)}`).join(" ")}"/>`
          : ""
      }
      </g>
      ${hoverDays}
    </svg></div>
    ${trend.length ? `<p class="trends__legend"><span aria-hidden="true"></span>${word("linearTrend")}</p>` : ""}
    ${!partialPoints.length ? "" : `<p class="trends__muted">${word(weekly ? "partialWeekNote" : metric === "care" || metric === "complaints" ? "partialActivityDayNote" : "partialDayNote")}</p>`}`;
}

/** @param {Chart} chart */
export function chartData({ metric, kind, points, unavailable }) {
  if (unavailable)
    return `<p class="empty-state">${metric === "care" || metric.startsWith("complaints") ? escapeHtml(t("admin.insights.activity.coverageUnavailable")) : word("olderSnapshot")}</p>`;
  if (
    !points.some(({ value }) =>
      Array.isArray(value) ? value.length : value !== null,
    )
  )
    return `<p class="empty-state">${word("empty")}</p>`;
  return plot(points, kind, metric);
}

/** @param {TrendDay[]} days @param {string} action @param {string} resolutionAction @param {boolean} actionsAvailable @returns {Chart[]} */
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

/** @param {TrendDay[]} days @param {string} careType @param {boolean} available @returns {Chart[]} */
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
