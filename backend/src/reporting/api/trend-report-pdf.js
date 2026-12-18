import { PDFDocument, rgb } from "pdf-lib";
import { addDays, pacificDayStartIso } from "../../lib/pacific-dates.js";
import {
  embedFonts,
  drawUnicodeText,
  unicodeTextWidth,
} from "../../lib/pdf-fonts.js";
import { formatDateTime } from "../../../../frontend/src/i18n/dates.js";
import catalog from "../../../../frontend/src/i18n/catalogs/en.json" with { type: "json" };
import {
  trendCharts,
  loggedActivityCharts,
  linearTrend,
} from "../../../../frontend/src/domain/trend-series.js";

/** @typedef {Awaited<ReturnType<typeof import("./read-model.js").dailyTrends>>} Daily */
/** @typedef {ReturnType<typeof import("../periods.js").comparisonFor>} Comparison */
/** @typedef {import("../../../../frontend/src/domain/trend-series.js").Chart} Chart */
/** @type {Record<string,string>} */
const copy = catalog;
/**
 * @param {string} key
 * @param {Record<string,string|number>} [values]
 */
const word = (key, values = {}) =>
  copy["admin.insights.pdf." + key].replace(/\{(\w+)\}/g, (_, k) =>
    String(values[k]),
  );
/** @param {string} key */
const trend = (key) => copy["admin.insights.trend." + key];
/**
 * @param {string} day
 * @param {boolean} [year]
 */
const date = (day, year = true) =>
  formatDateTime(pacificDayStartIso(day), {
    month: "short",
    day: "numeric",
    ...(year ? { year: "numeric" } : {}),
  });
/** @param {{startDay:string,endDay:string}} interval */
const range = (interval) =>
  date(interval.startDay) + " – " + date(addDays(interval.endDay, -1));
/** @param {number|string} instant */
const time = (instant) =>
  formatDateTime(instant, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const blue = rgb(0.02, 0.36, 0.55),
  navy = rgb(0.04, 0.17, 0.28),
  grid = rgb(0.79, 0.84, 0.87),
  gray = rgb(0.89, 0.91, 0.93),
  gold = rgb(1, 0.91, 0.68);

/** @param {{daily:Daily,prior:Daily|null,comparison:Comparison,settings:Record<string,any>,sites:{siteId:string,name:string}[],generatedAt:number}} data */
export async function trendReportPdf({
  daily,
  prior,
  comparison,
  settings,
  sites,
  generatedAt,
}) {
  const doc = await PDFDocument.create();
  doc.setTitle(settings.title);
  doc.setLanguage("en-US");
  doc.setCreationDate(new Date(generatedAt));
  const fonts = await embedFonts(doc);
  /** @type {import("pdf-lib").PDFPage} */
  let page;
  /**
   * @param {string} value
   * @param {number} x
   * @param {number} y
   * @param {number} [size]
   * @param {boolean} [bold]
   */
  const text = (value, x, y, size = 10, bold = false) =>
    drawUnicodeText(page, value, x, y, size, fonts, bold);
  /**
   * @param {string} value
   * @param {number} size
   * @param {boolean} [bold]
   */
  const width = (value, size, bold = false) =>
    unicodeTextWidth(value, size, fonts, bold);
  /**
   * @param {number} x
   * @param {number} y
   * @param {number} w
   * @param {number} h
   * @param {import("pdf-lib").RGB} color
   */
  const box = (x, y, w, h, color) =>
    page.drawRectangle({ x, y, width: w, height: h, color });
  /**
   * @param {string} value
   * @param {number} size
   * @param {number} limit
   * @param {boolean} [bold]
   */
  function wrap(value, size, limit, bold = false) {
    const lines = [];
    let line = "";
    for (const part of value.split(/\s+/)) {
      const joined = line ? line + " " + part : part;
      if (width(joined, size, bold) <= limit) {
        line = joined;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      for (const letter of part) {
        if (width(line + letter, size, bold) > limit) {
          lines.push(line);
          line = "";
        }
        line += letter;
      }
    }
    return [...lines, line];
  }
  const period = range(settings.interval);
  let y = 0;
  function next() {
    page = doc.addPage([612, 792]);
    box(0, 737, 612, 55, navy);
    page.drawText(word("brand"), {
      font: fonts.latin.bold,
      size: 11,
      color: rgb(1, 1, 1),
      x: 40,
      y: 760,
    });
    box(40, 46, 532, 1, grid);
    text(period, 40, 27, 9);
    y = 700;
  }
  /**
   * @param {string} value
   * @param {number} [size]
   * @param {boolean} [bold]
   */
  function paragraph(value, size = 10, bold = false) {
    for (const line of wrap(value, size, 532, bold)) {
      if (y < 66) next();
      text(line, 40, y, size, bold);
      y -= size * 1.45;
    }
    y -= 7;
  }
  /** @type {Record<string,string>} */
  const filters = {
    actions: trend(settings.action || "allActions"),
    resolution: trend(settings.resolutionAction || "allActions"),
    care: settings.careType
      ? copy[
          "care.kind." +
            String(settings.careType).replace(/_([a-z])/g, (_, c) =>
              c.toUpperCase(),
            )
        ]
      : copy["admin.insights.activity.allTypes"],
  };
  next();
  paragraph(settings.title, 21, true);
  for (const [label, value] of [
    ["period", period],
    ["updated", time(daily.meta.asOf ?? daily.meta.evaluatedAt)],
    ["generated", time(generatedAt)],
  ]) {
    text(word(label), 40, y, 10, true);
    text(value, 175, y);
    y -= 18;
  }
  y -= 18;
  paragraph(word("scope"), 14, true);
  paragraph(
    word(sites.length === 1 ? "selectedOne" : "selected", {
      count: sites.length,
    }),
  );
  for (const [key, value] of Object.entries(filters)) {
    text(trend(key), 40, y, 10, true);
    text(value, 282, y);
    y -= 18;
  }
  y -= 18;
  paragraph(word("compare"), 14, true);
  if (comparison.prior && prior) {
    box(40, y - 9, 532, 26, gray);
    text(word("period"), 49, y, 9, true);
    text(trend("checks"), 267, y, 9, true);
    text(trend("issues"), 468, y, 9, true);
    for (const [interval, source] of /** @type {const} */ ([
      [comparison.current, daily],
      [comparison.prior, prior],
    ])) {
      y -= 27;
      text(range(interval), 49, y);
      const days = source.days.filter(
        (d) => d.day >= interval.startDay && d.day < interval.endDay,
      );
      for (const metric of /** @type {const} */ (["checks", "issues"])) {
        const total =
          days.length && days.every((d) => d[metric] !== null)
            ? number.format(days.reduce((sum, d) => sum + Number(d[metric]), 0))
            : word("missing");
        text(total, metric === "checks" ? 267 : 468, y, 11, true);
      }
      box(40, y - 8, 532, 0.6, grid);
    }
    y -= 28;
    paragraph(
      word(comparison.basis === "complete_period" ? "complete" : "elapsed"),
    );
  } else paragraph(word("noCompare"));
  y -= 13;
  paragraph(word("chartGuide"), 14, true);
  paragraph(word("guide"));
  paragraph(word("guide2"));

  const charts = [
    ...trendCharts(
      daily.days,
      settings.action,
      settings.resolutionAction,
      daily.actionsAvailable,
    ),
    ...loggedActivityCharts(
      daily.days,
      settings.careType,
      Boolean(daily.activityStart),
    ),
  ];
  /**
   * @param {Chart} chart
   * @param {number} top
   * @param {string[]} categories
   */
  function panel({ metric, kind, points, unavailable }, top, categories) {
    const category = kind === "category";
    const values = points.flatMap((p) =>
      typeof p.value === "number" ? [p.value] : [],
    );
    const labels = categories.map((c) => wrap(c, 8, 119, true));
    const heading =
      trend(metric) + (filters[metric] ? "   /   " + filters[metric] : "");
    text(heading, 40, top, 13, true);
    text(trend(metric + "Help"), 40, top - 19, 9);
    if (unavailable || (!values.length && !categories.length)) {
      box(40, top - 220, 532, 160, gray);
      text(word("none"), 55, top - 142, 11);
      return;
    }
    const fit = linearTrend(points);
    const legendY = top - 41;
    box(40, legendY, 10, 8, blue);
    text(word(category ? "leading" : "observed"), 56, legendY, 9);
    if (!category && fit.length) {
      page.drawLine({
        start: { x: 148, y: legendY + 3 },
        end: { x: 172, y: legendY + 3 },
        color: rgb(0.65, 0.24, 0.03),
        thickness: 1.6,
        dashArray: [5, 3],
      });
      text(word("fit"), 178, legendY, 9);
    }
    box(244, legendY, 10, 8, gray);
    text(word("empty"), 260, legendY, 9);
    box(332, legendY, 10, 8, gold);
    text(word("partial"), 348, legendY, 9);
    const left = category ? 173 : 96,
      bottom = top - 238,
      height = 155,
      w = 565 - left,
      step = w / points.length;
    const min = metric === "severity" ? 1 : 0;
    const max =
      metric === "severity"
        ? 5
        : kind === "bar"
          ? Math.max(4, Math.ceil(Math.max(...values) / 4) * 4)
          : Math.max(1, ...values);
    /** @param {number} i */
    const x = (i) => left + (i + 0.5) * step;
    /** @param {number} value */
    const ordinate = (value) =>
      bottom +
      (height * (Math.max(min, Math.min(max, value)) - min)) / (max - min);
    const rowHeight = height / Math.max(1, categories.length);
    /** @param {number} i */
    const row = (i) => bottom + height - (i + 0.5) * rowHeight;
    points.forEach((p, i) => {
      const missing = category
        ? daily.days[i].issues === null
        : p.value === null;
      if (missing || p.partial)
        box(left + i * step, bottom, step, height, missing ? gray : gold);
    });
    if (!category) text(trend(metric + "Axis"), 40, top - 66, 9, true);
    for (let i = 0; i < (category ? categories.length : 5); i++) {
      const value = min + (i * (max - min)) / 4;
      const at = category ? row(i) : ordinate(value);
      box(left, at, w, 0.55, grid);
      if (category)
        labels[i].forEach((line, j) =>
          text(
            line,
            40,
            at - 3 + ((labels[i].length - 1) / 2 - j) * 10,
            8,
            true,
          ),
        );
      else {
        const label = number.format(value);
        text(label, left - width(label, 8) - 7, at - 3, 8);
      }
    }
    points.forEach(({ value }, i) => {
      const cx = x(i);
      if (Array.isArray(value)) {
        for (const name of value) {
          const index = categories.indexOf(name);
          if (index >= 0)
            page.drawCircle({
              x: cx,
              y: row(index),
              size: Math.min(3, Math.max(1, step * 0.36)),
              color: blue,
            });
        }
      } else if (typeof value === "number") {
        const cy = ordinate(value);
        if (kind === "bar") {
          const bar = Math.min(28, step * 0.75);
          box(cx - bar / 2, bottom, bar, Math.max(1.4, cy - bottom), blue);
        } else {
          const prev = points[i - 1]?.value;
          if (typeof prev === "number")
            page.drawLine({
              start: { x: x(i - 1), y: ordinate(prev) },
              end: { x: cx, y: cy },
              thickness: 1.3,
              color: blue,
            });
          page.drawCircle({
            x: cx,
            y: cy,
            size: Math.min(2.6, Math.max(1, step * 0.25)),
            color: blue,
          });
        }
      }
    });

    if (fit.length === 2) {
      const [a, b] = fit;
      page.drawLine({
        start: { x: x(a.index), y: ordinate(a.value) },
        end: { x: x(b.index), y: ordinate(b.value) },
        color: rgb(0.65, 0.24, 0.03),
        thickness: 1.6,
        dashArray: [5, 3],
      });
    }
    const ticks = Math.min(6, points.length);
    for (let i = 0; i < ticks; i++) {
      const index = Math.round(
        (i * (points.length - 1)) / Math.max(1, ticks - 1),
      );
      const label = date(points[index].day, false);
      text(
        label,
        Math.min(572 - width(label, 8), x(index) - width(label, 8) / 2),
        bottom - 16,
        8,
      );
    }
    text(
      word(metric === "complaintsWeekly" ? "week" : "day"),
      40,
      bottom - 16,
      8,
      true,
    );
    const summary = category
      ? word("categorySummary", {
          count: points.filter((p) => Array.isArray(p.value) && p.value.length)
            .length,
          total: points.length,
          ties: points.filter(
            (p) => Array.isArray(p.value) && p.value.length > 1,
          ).length,
        })
      : word("summary", {
          count: values.length,
          total: points.length,
          min: number.format(Math.min(...values)),
          max: number.format(Math.max(...values)),
          zero: values.filter((v) => v === 0).length,
        });
    text(summary, 40, bottom - 42, 10, true);
  }
  // Keep each plot intact. Split a large category key across aligned plots.
  let slot = 0;
  for (const chart of charts) {
    const categories = [
      ...new Set(
        chart.points.flatMap((p) => (Array.isArray(p.value) ? p.value : [])),
      ),
    ].sort();
    const rows = Math.max(
      1,
      Math.floor(
        15 /
          Math.max(1, ...categories.map((c) => wrap(c, 8, 119, true).length)),
      ),
    );
    for (
      let offset = 0;
      offset < Math.max(1, categories.length);
      offset += rows
    ) {
      if (slot % 2 === 0) next();
      else box(40, 394, 532, 1, grid);
      panel(
        chart,
        slot % 2 === 0 ? 702 : 363,
        categories.slice(offset, offset + rows),
      );
      slot++;
    }
  }
  next();
  paragraph(word("metrics"), 18, true);
  for (const chart of charts) {
    paragraph(trend(chart.metric), 11, true);
    paragraph(trend(chart.metric + "Help"));
  }
  paragraph(word("calculated"));
  paragraph(word("response"));
  for (const key of ["minor", "moderate", "severe"])
    paragraph(copy["admin.insights.severityHelp." + key]);
  next();
  paragraph(word("sites") + "   /   " + sites.length, 18, true);
  const groups = Object.entries(
    /** @type {Record<string,string[]>} */ (settings.scope.groups),
  ).filter(([, values]) => values.length);
  const selected = new Set(settings.scope.siteIds);
  if (!groups.length && !selected.size) paragraph(trend("allSites"));
  else paragraph(word("union"));
  for (const [key, values] of groups) {
    const title =
      key === "neighborhood" ? trend(key) : copy["admin.insights.field." + key];
    // Directory lookups may fall back to an ID, including in older queued requests.
    const names =
      key === "programId" || key === "providerId"
        ? values.map((id, i) => {
            const name = settings.labels?.[key]?.[i]?.trim();
            return name && name !== id ? name : "";
          })
        : values;
    const list =
      key === "managerId" || names.includes("")
        ? trend("reportSelection").replace("{count}", String(values.length))
        : names.join(", ");
    paragraph(title + "   /   " + list, 10, true);
  }
  y -= 10;
  for (const { name, siteId } of [...sites].sort((a, b) =>
    a.name.localeCompare(b.name, "en"),
  )) {
    const lines = wrap((selected.has(siteId) ? "*  " : "") + name, 10, 520);
    if (y - lines.length * 14 < 50) {
      next();
      paragraph(word("sites") + "   /   " + word("continued"), 14, true);
    }
    box(40, y + 13, 532, 0.5, grid);
    for (const line of lines) {
      text(line, 46, y);
      y -= 14;
    }
    y -= 7;
  }
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    page = p;
    const label = word("page", { number: i + 1, count: pages.length });
    text(label, 572 - width(label, 9), 27, 9);
  });
  return Buffer.from(await doc.save());
}
