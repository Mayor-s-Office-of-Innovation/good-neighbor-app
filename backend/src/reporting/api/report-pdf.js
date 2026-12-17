import {
  issuesWithDuePeriods,
  roundedOverduePercent,
} from "../../../../frontend/src/domain/reporting-metrics.js";
import { PDFDocument, rgb } from "pdf-lib";
import { addDays, pacificDayStartIso } from "../../lib/pacific-dates.js";
import {
  drawUnicodeText,
  embedFonts,
  unicodeTextWidth,
} from "../../lib/pdf-fonts.js";
import catalog from "../../../../frontend/src/i18n/catalogs/en.json" with { type: "json" };
import { formatDateTime } from "../../../../frontend/src/i18n/dates.js";

/** @typedef {Awaited<ReturnType<typeof import("./read-model.js").reportDataset>>} Report */
/** @typedef {Report["sites"][number]} Site */

// PDF summaries are generated in English independently of the browser locale.
/** @type {Record<string, string>} */
const reportCopy = {
  "report.pdf.activity":
    "Completed perimeter checks: {checks}  |  Reported issues: {issues}  |  Severe: {severe}",
  "report.pdf.category": "Category",
  "report.pdf.checkRate": "Avg. checks/day / required",
  "report.pdf.comparison": "Comparison: {current} vs. {prior}",
  "report.pdf.comparisonCounts":
    "Completed checks: {checks} vs. {priorChecks}  |  Reported issues: {issues} vs. {priorIssues}",
  "report.pdf.concerns": "Concerns: {concerns}",
  "report.pdf.coverage": "Data through {time}  |  Last updated {asOf}",
  "report.pdf.details": "Site details",
  "report.pdf.footerId": "Report ID {id}",
  "report.pdf.generated": "Generated {time}  |  Report ID {id}",
  "report.pdf.overdue": "{percent}% ({count} of {total})",
  "report.pdf.overdueNote":
    "Overdue percentage includes only issues with known due periods.",
  "report.pdf.page": "Page {page} of {total}",
  "report.pdf.period": "Reporting period: {range}",
  "report.pdf.range": "{start} to {end}",
  "report.pdf.reported": "Reported at",
  "report.pdf.response":
    "Overdue: {overdue}  |  Responded late: {late}  |  Long unresolved: {unresolved}",
  "report.pdf.responseStatus": "Response status",
  "report.pdf.severeIssues": "Severe issues",
  "report.pdf.siteCount":
    "Selected sites: {count}  |  Sites with concerns: {concerns}",
  "report.pdf.summary": "Selected-site summary",
  "report.pdf.title": "Good Neighbor Compliance Summary",
};

/** @param {string} key @param {Record<string, string | number>} [values] */
function copy(key, values = {}) {
  const template =
    reportCopy[key] ??
    /** @type {Record<string, string>} */ (catalog)[`admin.insights.${key}`];
  return template.replace(/\{(\w+)\}/g, (token, name) =>
    String(values[name] ?? token),
  );
}

const title = copy("report.pdf.title");
const pageWidth = 612;
const pageHeight = 792;
const margin = 42;
const width = pageWidth - 2 * margin;
const bottom = 55;
const lineColor = rgb(0.78, 0.78, 0.78);
const headerFill = rgb(0.94, 0.94, 0.94);
const dayOptions = /** @type {const} */ ({
  month: "short",
  day: "numeric",
  year: "numeric",
});

/** @param {string} day */
const dayLabel = (day) => formatDateTime(pacificDayStartIso(day), dayOptions);
/** @param {{ startDay: string, endDay: string }} period */
const range = (period) =>
  copy("report.pdf.range", {
    start: dayLabel(period.startDay),
    end: dayLabel(addDays(period.endDay, -1)),
  });
/** @param {string | number | null | undefined} value */
const instant = (value) =>
  value == null
    ? copy("unavailable")
    : formatDateTime(value, {
        ...dayOptions,
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }) || copy("unavailable");
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

/** @param {Site} entry */
function missingData(entry) {
  if (entry.site.status === "inactive") return copy("none");
  const reasons = [
    entry.publicContact.state === "unknown" &&
      copy("unknownReason.publicContact"),
    entry.siteContact.state === "unknown" && copy("unknownReason.siteContact"),
    entry.hasTerms === false && copy("noTerms"),
    entry.noPublicContact && copy("noPublicContact"),
    entry.siteContact.state === "missing" &&
      copy("unknownReason.noSiteContact"),
  ].filter(Boolean);
  return reasons.join("\n") || copy("none");
}

// The English PDF has no Chinese font. Keep a stable identifier for such sites.
const chineseText =
  /[\p{Script=Han}\p{Script=Bopomofo}\u3000-\u303f\uff01-\uff60]/u;
/** @param {Site} entry */
const sitePrintName = ({ site }) =>
  site.name && !chineseText.test(site.name) ? site.name : site.siteId;

/** @param {Site} entry */
function summaryRow(entry) {
  const { activity, response } = entry.totals;
  const timed = issuesWithDuePeriods(activity.issuesCreated, response.notTimed);
  const severity = entry.maxSeverity;
  return [
    sitePrintName(entry),
    [entry.checksPerDay, entry.checksOwedPerDay]
      .map((n) => (n == null ? copy("unavailable") : number.format(n)))
      .join(" / "),
    timed > 0
      ? copy("report.pdf.overdue", {
          percent: number.format(
            roundedOverduePercent(response.overdue, timed),
          ),
          count: number.format(response.overdue),
          total: number.format(timed),
        })
      : copy("none"),
    severity == null
      ? copy(activity.issuesCreated ? "severity.unknown" : "none")
      : copy(
          `severity.${severity >= 4 ? "severe" : severity === 3 ? "moderate" : "minor"}`,
        ),
    missingData(entry),
  ];
}

/** @param {Report} report @param {{ jobId: string, generatedAt: number }} metadata */
export async function reportPdf(report, { jobId, generatedAt }) {
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  doc.setLanguage("en-US");
  doc.setCreationDate(new Date(generatedAt));
  doc.setModificationDate(new Date(generatedAt));
  const fonts = await embedFonts(doc);
  const id = jobId.slice(0, 8).toUpperCase();
  const { meta } = report;
  const { interval } = meta;
  if (!interval) throw new Error("Report period is required");
  const sites = [...report.sites].sort(
    (a, b) =>
      Number(!!b.concerns.length) - Number(!!a.concerns.length) ||
      String(a.site.name ?? a.site.siteId).localeCompare(
        String(b.site.name ?? b.site.siteId),
        "en-US",
      ) ||
      a.site.siteId.localeCompare(b.site.siteId),
  );
  let page = doc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  /** @param {string} text @param {number} maxWidth @param {number} size @param {boolean} bold */
  function wrap(text, maxWidth, size, bold) {
    const lines = [];
    const fits = (/** @type {string} */ value) =>
      unicodeTextWidth(value, size, fonts, bold) <= maxWidth;
    for (const paragraph of text.split(/\r?\n/)) {
      let line = "";
      for (const word of paragraph.trim().split(/\s+/)) {
        const next = line ? `${line} ${word}` : word;
        if (fits(next)) {
          line = next;
          continue;
        }
        if (line) lines.push(line);
        line = "";
        for (const character of word) {
          if (line && !fits(line + character)) {
            lines.push(line);
            line = "";
          }
          line += character;
        }
      }
      lines.push(line);
    }
    return lines;
  }

  /** @param {string} value @param {number} [size] @param {boolean} [bold] */
  function text(value, size = 10, bold = false) {
    for (const line of wrap(value, width, size, bold)) {
      drawUnicodeText(page, line, margin, y - size, size, fonts, bold);
      y -= size + 4;
    }
  }

  /** @param {string} heading */
  function newPage(heading) {
    page = doc.addPage([pageWidth, pageHeight]);
    y = pageHeight - margin;
    text(title, 11, true);
    y -= 9;
    text(heading, 15, true);
    y -= 6;
  }

  /** @param {string[]} cells @param {number[]} widths @param {boolean} [header] */
  function tableRow(cells, widths, header = false) {
    const lines = cells.map((cell, i) =>
      wrap(String(cell), widths[i] - 14, 9, header),
    );
    const height = Math.max(...lines.map((cell) => cell.length)) * 13 + 12;
    return {
      height,
      draw() {
        if (header)
          page.drawRectangle({
            x: margin,
            y: y - height,
            width,
            height,
            color: headerFill,
          });
        let x = margin;
        lines.forEach((cell, i) => {
          cell.forEach((line, j) =>
            drawUnicodeText(
              page,
              line,
              x + 7,
              y - 15 - 13 * j,
              9,
              fonts,
              header,
            ),
          );
          x += widths[i];
        });
        y -= height;
        page.drawLine({
          start: { x: margin, y },
          end: { x: margin + width, y },
          color: lineColor,
          thickness: 0.5,
        });
      },
    };
  }

  text(title, 23, true);
  y -= 8;
  text(copy("report.pdf.period", { range: range(interval) }), 12, true);
  text(copy("report.pdf.generated", { time: instant(generatedAt), id }));
  text(
    copy("report.pdf.coverage", {
      time: instant(interval.observedTo),
      asOf: instant(meta.asOf),
    }),
  );
  text(
    copy("report.pdf.siteCount", {
      count: sites.length,
      concerns: sites.filter((site) => site.concerns.length).length,
    }),
  );
  const reasons = new Set(meta.dataQuality.reasons);
  const notices = [
    interval.incomplete &&
      copy("period.incomplete", { time: instant(interval.observedTo) }),
    reasons.has("stale_snapshot") && copy("quality.stale"),
    reasons.has("before_coverage") &&
      (meta.dataQuality.coverageStart
        ? copy("quality.beforeCoverage", {
            day: dayLabel(meta.dataQuality.coverageStart),
          })
        : copy("quality.noCoverage")),
    (reasons.has("undated_checks") || reasons.has("undated_issues")) &&
      copy("quality.undated"),
    reasons.has("no_export_time") && copy("dataAsOfUnknown"),
  ].filter((note) => typeof note === "string");
  if (notices.length) {
    y -= 6;
    text(copy("quality.label"), 10, true);
    notices.forEach((notice) => text(notice));
  }
  y -= 14;
  const summaryTitle = copy("report.pdf.summary");
  text(summaryTitle, 15, true);
  text(copy("checkAttribution"), 9);
  text(copy("checkClosure"), 9);
  text(copy("report.pdf.overdueNote"), 9);
  y -= 4;
  const summaryHeader = tableRow(
    [
      copy("col.site"),
      copy("report.pdf.checkRate"),
      copy("col.response"),
      copy("col.severity"),
      copy("col.missingData"),
    ],
    [150, 93, 90, 75, 120],
    true,
  );
  summaryHeader.draw();
  for (const entry of sites) {
    const row = tableRow(summaryRow(entry), [150, 93, 90, 75, 120]);
    if (y - row.height < bottom) {
      newPage(summaryTitle);
      summaryHeader.draw();
    }
    row.draw();
  }

  if (sites.length) newPage(copy("report.pdf.details"));
  for (const entry of sites) {
    const siteName = sitePrintName(entry);
    const { activity, response } = entry.totals;
    const concerns = entry.concerns.map((reason) => copy(`concern.${reason}`));
    const { comparison } = entry;
    const comparisonRows =
      comparison.priorCoverage === "full" &&
      comparison.current &&
      comparison.prior &&
      comparison.change &&
      meta.dataQuality.coverageStart &&
      comparison.current.startDay >= meta.dataQuality.coverageStart
        ? [
            copy("report.pdf.comparison", {
              current: range(comparison.current),
              prior: range(comparison.prior),
            }),
            copy("report.pdf.comparisonCounts", {
              checks: comparison.change.completedPerimeterChecks?.current ?? 0,
              priorChecks:
                comparison.change.completedPerimeterChecks?.prior ?? 0,
              issues: comparison.change.issuesCreated?.current ?? 0,
              priorIssues: comparison.change.issuesCreated?.prior ?? 0,
            }),
          ]
        : [];
    const facts = [
      copy("report.pdf.concerns", {
        concerns: concerns.join(", ") || copy("none"),
      }),
      copy("report.pdf.activity", {
        checks: activity.completedPerimeterChecks,
        issues: activity.issuesCreated,
        severe: activity.severeIssues,
      }),
      copy("report.pdf.response", {
        overdue: response.overdue,
        late: response.late,
        unresolved: entry.longUnresolved,
      }),
      ...comparisonRows,
    ];
    const needed =
      wrap(siteName, width, 14, true).length * 18 +
      facts.reduce(
        (sum, line) => sum + wrap(line, width, 10, false).length * 14,
        0,
      ) +
      77;
    if (y - needed < bottom) newPage(copy("report.pdf.details"));
    text(siteName, 14, true);
    facts.forEach((line) => text(line));
    y -= 6;
    text(copy("report.pdf.severeIssues"), 10, true);
    if (entry.severeIssues.length) {
      const widths = [220, 170, 138];
      const header = tableRow(
        [
          copy("report.pdf.category"),
          copy("report.pdf.reported"),
          copy("report.pdf.responseStatus"),
        ],
        widths,
        true,
      );
      header.draw();
      for (const issue of entry.severeIssues) {
        const status = [
          "awaiting",
          "overdue",
          "onTime",
          "late",
          "notTimed",
        ].includes(issue.responseState)
          ? issue.responseState
          : "unknown";
        const row = tableRow(
          [
            issue.category
              ? chineseText.test(issue.category)
                ? copy("unavailable")
                : issue.category
              : copy("issue.categoryUnknown"),
            instant(issue.createdAt),
            copy(`response.${status}`),
          ],
          widths,
        );
        if (y - row.height < bottom) {
          newPage(copy("report.pdf.details"));
          text(siteName, 14, true);
          text(copy("report.pdf.severeIssues"), 10, true);
          header.draw();
        }
        row.draw();
      }
    } else {
      text(copy("none"));
    }
    y -= 16;
  }

  const pages = doc.getPages();
  pages.forEach((sheet, index) => {
    sheet.drawLine({
      start: { x: margin, y: 43 },
      end: { x: pageWidth - margin, y: 43 },
      color: lineColor,
      thickness: 0.5,
    });
    drawUnicodeText(
      sheet,
      copy("report.pdf.footerId", { id }),
      margin,
      28,
      9,
      fonts,
      false,
    );
    const pageNumber = copy("report.pdf.page", {
      page: index + 1,
      total: pages.length,
    });
    drawUnicodeText(
      sheet,
      pageNumber,
      pageWidth - margin - unicodeTextWidth(pageNumber, 9, fonts, false),
      28,
      9,
      fonts,
      false,
    );
  });
  return Buffer.from(await doc.save());
}
