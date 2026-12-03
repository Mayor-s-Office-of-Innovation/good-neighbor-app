import { addDays } from "../../lib/pacific-dates.js";
import { toCsv } from "./csv.js";

const counts = {
  completedPerimeterChecks: "Completed perimeter checks",
  singleIssueReports: "Single issue reports",
  unfinishedChecks: "Unfinished checks",
  issuesCreated: "Reported issues",
  severeIssues: "Severe issues",
  awaiting: "Awaiting response",
  overdue: "Overdue",
  onTime: "Responded on time",
  late: "Responded late",
  unknown: "Unknown response timing",
  notTimed: "Issues without a response deadline",
};

const comparisonColumns = Object.values(counts).flatMap((label) => [
  `Comparison current: ${label}`,
  `Comparison prior: ${label}`,
  `Comparison change: ${label}`,
]);

const issueColumns = {
  issueId: "Issue ID",
  checkId: "Issue check ID",
  category: "Issue category",
  severity: "Issue severity",
  source: "Issue source",
  status: "Issue status",
  responseState: "Issue response state",
  createdAt: "Issue reported at",
  deadlineAt: "Issue response deadline",
  firstResponseAt: "Issue first response at",
  resolvedAt: "Issue resolved at",
  reopened: "Issue reopened",
  sightings: "Issue sightings",
  followUpTasks: "Issue follow-up tasks",
};

const columns = [
  "Row type",
  "Site",
  "Site ID",
  "Site status",
  "Site type",
  "Provider ID",
  "Program ID",
  "Department",
  "Manager ID",
  "Period type",
  "Period start",
  "Period end",
  "Data as of",
  "Data through",
  "Snapshot ID",
  "Time zone",
  "Data quality",
  "Data quality notes",
  ...Object.values(counts),
  "Minor issues",
  "Moderate issues",
  "Issues with unknown severity",
  "Average checks per day",
  "Required checks per day",
  "Average checks per required day",
  "Issues per 30 days",
  "Long unresolved issues",
  "Concerns",
  "Public contact status",
  "Public contact email",
  "Public contact phone",
  "Public contact extension",
  "Public contact notes",
  "Site contact status",
  "Site contact notes",
  "Comparison basis",
  "Comparison current start",
  "Comparison current end",
  "Comparison prior start",
  "Comparison prior end",
  "Comparison prior coverage",
  ...comparisonColumns,
  ...Object.values(issueColumns),
];

/** @param {Awaited<ReturnType<typeof import("./read-model.js").reportDataset>>} report */
export function reportCsv(report) {
  const { meta } = report;
  const period = {
    "Period type": meta.interval?.kind,
    "Period start": meta.interval?.startDay,
    "Period end": meta.interval && addDays(meta.interval.endDay, -1),
    "Data as of": meta.asOf,
    "Data through": meta.interval?.observedTo,
    "Snapshot ID": meta.snapshotId,
    "Time zone": meta.timezone,
    "Data quality": meta.dataQuality.state,
    "Data quality notes": meta.dataQuality.reasons.join("; "),
  };
  const rows = report.sites.flatMap((entry) => {
    const { site, totals, publicContact, siteContact, comparison } = entry;
    const identity = { Site: site.name ?? site.siteId, "Site ID": site.siteId };
    const activity = { ...totals.activity, ...totals.response };
    const summary = {
      "Row type": "Site summary",
      ...identity,
      ...period,
      "Site status": site.status,
      "Site type": site.siteType,
      "Provider ID": site.providerId,
      "Program ID": site.programId,
      Department: site.department,
      "Manager ID": site.managerId,
      ...Object.fromEntries(
        Object.entries(counts).map(([key, label]) => [
          label,
          activity[/** @type {keyof typeof activity} */ (key)],
        ]),
      ),
      "Minor issues": totals.severity.minor,
      "Moderate issues": totals.severity.moderate,
      "Issues with unknown severity": totals.severity.unknown,
      "Average checks per day": entry.checksPerDay,
      "Required checks per day": entry.checksOwedPerDay,
      "Average checks per required day": entry.checksPerOwedDay,
      "Issues per 30 days": entry.issuesPer30Days,
      "Long unresolved issues": entry.longUnresolved,
      Concerns: entry.concerns.join("; "),
      "Public contact status": publicContact.state,
      "Public contact email": publicContact.email,
      "Public contact phone": publicContact.phone,
      "Public contact extension": publicContact.phoneExtension,
      "Public contact notes": publicContact.reasonCodes.join("; "),
      "Site contact status": siteContact.state,
      "Site contact notes": siteContact.reasonCodes.join("; "),
      "Comparison basis": comparison.basis,
      "Comparison current start": comparison.current?.startDay,
      "Comparison current end":
        comparison.current && addDays(comparison.current.endDay, -1),
      "Comparison prior start": comparison.prior?.startDay,
      "Comparison prior end":
        comparison.prior && addDays(comparison.prior.endDay, -1),
      "Comparison prior coverage": comparison.priorCoverage,
      ...Object.fromEntries(
        Object.entries(counts).flatMap(([key, label]) => {
          const value = comparison.change?.[key];
          return [
            [`Comparison current: ${label}`, value?.current],
            [`Comparison prior: ${label}`, value?.prior],
            [`Comparison change: ${label}`, value?.change],
          ];
        }),
      ),
    };
    return [
      summary,
      ...entry.severeIssues.map((issue) => ({
        "Row type": "Severe issue",
        ...identity,
        ...period,
        ...Object.fromEntries(
          Object.entries(issueColumns).map(([key, label]) => [
            label,
            issue[key],
          ]),
        ),
      })),
    ];
  });
  return { body: toCsv(columns, rows), rows: rows.length };
}
