// Only list filters may be persisted in an admin account.
export const filterPages = new Set([
  "administrators",
  "policies",
  "insights-reports",
  "status-checks",
  "training-progress",
  "sites",
  "providers",
  "programs",
  "managers",
  "provider-managers",
  "insights",
  "insights-issues",
  "insights-checks",
  "proactive-care",
  "complaints",
  "insights-trends",
  "insights-site",
]);
export const filterFields = new Set(
  "q manager department system program site managerId providerId programId siteIds period from to show sort dir group issueStatus category severityBand responseState state activityType reportType userStatus userRole concern".split(
    " ",
  ),
);
