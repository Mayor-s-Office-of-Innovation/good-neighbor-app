import { dayInstant } from "../../../../frontend/src/domain/reports-periods.js";
import { formatMonthDay } from "../../../../frontend/src/i18n/dates.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "../../dom.js";
import { formatCount, formatDay } from "./insights.templates.js";

import { linearTrend } from "../../../../frontend/src/domain/trend-series.js";
export {
  trendCharts,
  loggedActivityCharts,
} from "../../../../frontend/src/domain/trend-series.js";
/** @typedef {import("../../../../frontend/src/domain/trend-series.js").Point} Point */
/** @typedef {import("../../../../frontend/src/domain/trend-series.js").Chart} Chart */
const word = (/** @type {string} */ key) =>
  escapeHtml(t(`admin.insights.trend.${key}`));
const number = (/** @type {number} */ value) =>
  formatCount(Math.round(value * 10) / 10);
const W = 540;
const RIGHT = 22;
const TOP = 16;

/** @param {Point[]} points @param {Chart["kind"]} kind @param {string} metric */
function plot(points, kind, metric) {
  const source = t("admin.insights.origin.system");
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
      const tooltipWidth = categorical ? 320 : 220;
      const tooltipX = Math.max(
        8,
        Math.min(x(index) - tooltipWidth / 2, W - RIGHT - tooltipWidth),
      );
      return `<g class="trends__day-hover">
      <rect class="trends__day-target" role="img" tabindex="${index === 0 ? 0 : -1}"
        data-day="${escapeHtml(day)}" data-through="${escapeHtml(endDay ?? day)}" data-date="${escapeHtml(date)}"
        aria-label="${escapeHtml([date, ...labels, source].join(" · "))}"
        x="${left + index * step}" y="${TOP}" width="${step}" height="${height - TOP}"/>
      <foreignObject class="trends__tooltip" aria-hidden="true" x="${tooltipX}" y="${TOP + 5}"
        width="${tooltipWidth}" height="${height}">
        <div class="trends__tooltip-content">
          <strong>${escapeHtml(date)}</strong>
          ${labels.map((label) => `<div>${escapeHtml(label)}</div>`).join("")}
          <div class="trends__tooltip-source">${escapeHtml(source)}</div>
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
