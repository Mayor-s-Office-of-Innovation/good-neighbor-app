import catalog from "../../../frontend/src/i18n/catalogs/en.json" with { type: "json" };
import { trendReportPdf } from "../reporting/api/trend-report-pdf.js";
import { ACTIONS } from "../../../frontend/src/domain/trend-series.js";
import { CARE_WORK_TYPES } from "../../../frontend/src/domain/care-types.js";
import { comparisonFor } from "../reporting/periods.js";
import { breakdownFields } from "../../../frontend/src/domain/dashboard-data-query.js";
// Served from one in-memory snapshot, so every number on a page agrees. The
// analytics-query Lambda answers the routes; the insights-jobs Lambda runs the jobs.

import { createHash } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { SQSClient } from "@aws-sdk/client-sqs";
import { jsonResponse, readJsonBody } from "../http.js";
import { addDays, pacificDateKey } from "../lib/pacific-dates.js";
import { adminPrincipal } from "../lib/admin-auth.js";
import { logServerError } from "../lib/log-server-error.js";
import { toCsv } from "../reporting/api/csv.js";
import { reportPdf } from "../reporting/api/report-pdf.js";
import {
  inProcessStarter,
  s3JobStore,
  sqsStarter,
} from "../reporting/api/job-store.js";
import { createJobs } from "../reporting/api/jobs.js";
import {
  checkDetail,
  exportRowCount,
  exportRows,
  issueDetail,
  listChecks,
  listIssues,
  summarizeRecords,
  listLoggedActivity,
  countActivityExport,
  activityExport,
  overview,
  reportDataset,
  scopeOptions,
  scopeSites,
  siteDetail,
  trends,
  dailyTrends,
} from "../reporting/api/read-model.js";
import {
  LIMITS,
  SITE_DIMENSIONS,
  isRequestError,
  parseIdList,
  parseListQuery,
  parsePeriodParams,
  parseSiteFilter,
  requestError,
  withDefaultMonth,
} from "../reporting/api/requests.js";
import {
  createSnapshotStore,
  dirSource,
  s3Source,
} from "../reporting/api/snapshot.js";
import { S3_TIMEOUTS } from "../reporting/contract.js";

/** @typedef {import("aws-lambda").APIGatewayProxyEventV2} Event */

// Counted from the base64 length, so a large body isn't decoded just to be refused.
/**
 * @param {string} body
 * @param {boolean | undefined} base64
 * @returns {number}
 */
function bodyBytes(body, base64) {
  if (!base64) return Buffer.byteLength(body, "utf8");
  const padding = body.endsWith("==") ? 2 : body.endsWith("=") ? 1 : 0;
  return Math.floor((body.length * 3) / 4) - padding;
}
/** @typedef {import("../reporting/api/snapshot.js").Snapshot} Snapshot */

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,128}$/;
const JOB_ID = /^[a-f0-9]{32}$/;
// How long a request waits on a snapshot refresh before it answers from the old
// one, well inside the gateway's 29 s.
const LAMBDA_REFRESH_WAIT_MS = 3000;
const FRESH_ONLY_REFRESH_WAIT_MS = 20_000;
// A Lambda's first load answers 503 past this, leaving the report time inside 29 s.
const LAMBDA_FIRST_LOAD_WAIT_MS = 20_000;
const EXPORT_DATASETS = ["issues", "checks", "sites"];
// The WAF skips these routes. Sized for LIMITS' most values at 200 characters,
// each written as a 6-byte \u escape: 50 Sites and 6 groups of 50 for Trends.
export const MAX_TRENDS_BODY_BYTES = 512 * 1024;
// 2,000 Site IDs for a report.
export const MAX_REPORT_BODY_BYTES = 2560 * 1024;
// Params a request may carry; anything else is dropped before it's stored.
const PERIOD_PARAMS = [
  "period",
  "month",
  "quarter",
  "year",
  "startYear",
  "from",
  "to",
];
const LIST_PARAMS = [
  "siteIds",
  "q",
  ...SITE_DIMENSIONS,
  "severityBand",
  "responseState",
  "source",
  "issueStatus",
  "concern",
  "category",
  "state",
  "show",
  "publicContact",
  "siteContact",
  "sort",
  "dir",
];

/**
 * @param {Record<string, unknown>} params
 * @param {string[]} keys
 */
const pick = (params, keys) =>
  Object.fromEntries(
    keys.filter((k) => params[k] !== undefined).map((k) => [k, params[k]]),
  );

/**
 * @param {Snapshot} snap
 * @param {Record<string, unknown>} params
 */
const intervalFor = (snap, params) =>
  parsePeriodParams(params, snap.manifest.evaluatedAt, snap.dataDays);

/**
 * @param {Snapshot} snap
 * @param {Record<string, unknown>} params
 */
function activityRequest(snap, params) {
  const { dataset, activityType } = params;
  if (dataset !== "proactive-care" && dataset !== "complaints")
    throw requestError("invalid_dataset");
  if (
    activityType !== undefined &&
    (dataset !== "proactive-care" ||
      typeof activityType !== "string" ||
      !/^[a-z_]{1,64}$/.test(activityType))
  )
    throw requestError("invalid_activity_type");
  return {
    dataset,
    activityType,
    interval: intervalFor(snap, params),
    filter: parseSiteFilter(params),
  };
}

/** @param {unknown} value */
const isActivity = (value) =>
  value === "proactive-care" || value === "complaints";

/**
 * @param {Snapshot} snap
 * @param {Record<string, unknown>} params
 */
function exportRequest(snap, params) {
  const dataset = String(params.dataset ?? "");
  if (!EXPORT_DATASETS.includes(dataset)) throw requestError("invalid_dataset");
  const kind = /** @type {"issues" | "checks" | "sites"} */ (dataset);
  return {
    dataset: kind,
    interval: intervalFor(snap, params),
    filter: parseSiteFilter(params),
    list: parseListQuery(kind, {
      ...params,
      limit: undefined,
      cursor: undefined,
    }),
  };
}

/**
 * @param {Snapshot} snap
 * @param {Record<string, unknown>} params
 */
function reportRequest(snap, params) {
  const siteIds = parseIdList(params.siteIds ?? [], LIMITS.maxReportSites);
  if (siteIds.some((id) => !snap.sitesById.has(id)))
    throw requestError("unknown_site");
  return {
    siteIds,
    interval: intervalFor(snap, params),
  };
}

/**
 * @param {Snapshot} snap
 * @param {Record<string,unknown>} params
 */
function trendScope(snap, params) {
  const raw = /** @type {Record<string, any>} */ (params.scope ?? {});
  if (typeof raw !== "object" || Array.isArray(raw))
    throw requestError("invalid_scope");
  /** @type {Record<string, string[]>} */
  const groups = {};
  for (const [dim, values] of Object.entries(raw.groups ?? {})) {
    if (
      !SITE_DIMENSIONS.includes(dim) &&
      !(params.daily === true && dim === "neighborhood")
    )
      throw requestError("invalid_group");
    if (
      !Array.isArray(values) ||
      values.length > LIMITS.maxGroupValues ||
      values.some(
        (v) => typeof v !== "string" || v.length > LIMITS.maxFilterLength,
      )
    )
      throw requestError("invalid_group");
    groups[dim] = values;
  }
  const siteIds =
    raw.siteIds === undefined
      ? undefined
      : parseIdList(raw.siteIds, LIMITS.maxTrendSites);
  // A typo'd or removed Site would otherwise chart as a quiet one.
  if (siteIds?.some((id) => !snap.sitesById.has(id)))
    throw requestError("unknown_site");

  return { siteIds, groups };
}

/**
 * @param {Snapshot} snap
 * @param {Record<string,any>} params
 */
function trendReportRequest(snap, params) {
  if (params.snapshotId !== snap.snapshotId)
    throw requestError("snapshot_changed", 409);
  const title = params.title;
  if (
    typeof title !== "string" ||
    !title.trim() ||
    title.length > 100 ||
    /[\p{Cc}\p{Cf}]/u.test(title)
  )
    throw requestError("invalid_title");
  const groups = params.scope?.groups;
  if (
    !groups ||
    typeof groups !== "object" ||
    Array.isArray(groups) ||
    Object.keys(groups).some(
      (key) =>
        ![
          "neighborhood",
          "department",
          "programId",
          "providerId",
          "managerId",
        ].includes(key),
    )
  )
    throw requestError("invalid_scope");
  const scope = trendScope(snap, { scope: params.scope, daily: true });
  const sites = scopeSites(snap, scope);
  if (!sites.length || sites.length > LIMITS.maxReportSites)
    throw requestError("invalid_scope");
  const { action = "", resolutionAction = "", careType = "" } = params;
  if (
    !["", ...ACTIONS].includes(action) ||
    !["", ...ACTIONS].includes(resolutionAction) ||
    !["", "other", ...CARE_WORK_TYPES].includes(careType)
  )
    throw requestError("invalid_filter");
  // Only display names of selected organizations may supplement the snapshot.
  const labels = Object.fromEntries(
    ["providerId", "programId"].map((dim) => {
      const selected = scope.groups[dim] ?? [];
      const values = params.labels?.[dim] ?? [];
      if (
        !Array.isArray(values) ||
        values.length !== selected.length ||
        values.some(
          (v) =>
            typeof v !== "string" ||
            v.length > 200 ||
            /[\p{Cc}\p{Cf}]/u.test(v),
        )
      )
        throw requestError("invalid_filter");
      return [dim, values];
    }),
  );
  return {
    scope,
    sites,
    title: title.trim(),
    labels,
    action,
    resolutionAction,
    careType,
    interval: intervalFor(snap, params),
  };
}

/**
 * @param {"export" | "report"} kind
 * @param {Record<string, any>} params
 * @param {Snapshot} snap
 * @param {number} now
 * @param {number} maxExportRows
 * @param {{ jobId: string }} job
 * @returns {Promise<import("../reporting/api/jobs.js").JobOutput>}
 */
async function renderJob(kind, params, snap, now, maxExportRows, job) {
  const stamp = snap.snapshotId.replace(/[^A-Za-z0-9-]/g, "-");
  // endDay is exclusive; a name ending on it would claim one day too many.
  const span = (/** @type {{ startDay: string, endDay: string }} */ i) =>
    `${i.startDay}-to-${addDays(i.endDay, -1)}`;
  const periodMetadata = (
    /** @type {import("../reporting/periods.js").Interval} */ interval,
  ) => {
    const { startDay, endDay, observedTo, incomplete } = interval;
    return { startDay, endDay, observedTo, incomplete };
  };
  if (kind === "export") {
    const req = isActivity(params.dataset)
      ? activityRequest(snap, params)
      : exportRequest(snap, params);
    const { columns, rows } =
      "list" in req
        ? await exportRows(snap, req)
        : await activityExport(snap, req, maxExportRows);
    if (rows.length > maxExportRows)
      throw requestError("export_too_large", 413);
    return {
      body: toCsv(columns, rows),
      contentType: "text/csv; charset=utf-8",
      filename: `insights-${req.dataset}-${span(req.interval)}-${stamp}.csv`,
      rows: rows.length,
      reportPeriod: periodMetadata(req.interval),
    };
  }
  if (params.reportType === "trends") {
    const req = trendReportRequest(snap, params);
    const daily = await dailyTrends(snap, {
      interval: req.interval,
      scope: req.scope,
      includeActivity: true,
      now,
    });
    const comparison = comparisonFor(req.interval, snap.manifest.evaluatedAt);
    const prior = comparison.prior
      ? await dailyTrends(snap, {
          interval: comparison.prior,
          scope: req.scope,
          now,
        })
      : null;
    const reportSites = req.sites.map((s) => ({
      siteId: String(s.siteId),
      name:
        s.name && s.name !== s.siteId
          ? String(s.name)
          : catalog["admin.insights.pdf.unnamed"],
    }));
    return {
      body: await trendReportPdf({
        daily,
        prior,
        comparison,
        settings: req,
        sites: reportSites,
        generatedAt: now,
      }),
      contentType: "application/pdf",
      filename: `trend-analysis-${span(req.interval)}.pdf`,
      rows: daily.days.length,
      reportPeriod: periodMetadata(req.interval),
      reportSites,
      dataQuality: daily.meta.dataQuality,
    };
  }
  const req = reportRequest(snap, params);
  const dataset = await reportDataset(snap, { ...req, now });
  return {
    body: await reportPdf(dataset, { jobId: job.jobId, generatedAt: now }),
    contentType: "application/pdf",
    filename: `insights-report-${span(req.interval)}-${stamp}-${job.jobId.slice(0, 8)}.pdf`,
    rows: dataset.sites.reduce(
      (total, site) => total + 1 + site.severeIssues.length,
      0,
    ),
    dataQuality: dataset.meta.dataQuality,
    reportPeriod: periodMetadata(req.interval),
    reportSites: dataset.sites.map(({ site }) => ({
      siteId: site.siteId,
      name: site.name ?? site.siteId,
    })),
  };
}

/**
 * @param {{
 *   snapshots: ReturnType<typeof createSnapshotStore>,
 *   jobStore: import("../reporting/api/jobs.js").JobStore | null,
 *   starter: (ref: { ownerKey: string, jobId: string }) => Promise<void>,
 *   now?: () => number,
 *   maxExportRows?: number,
 * }} deps
 */
export function createReportingHandlers({
  snapshots,
  jobStore,
  starter,
  now = Date.now,
  maxExportRows = LIMITS.maxExportRows,
}) {
  const jobs =
    jobStore &&
    createJobs({
      store: jobStore,
      snapshots,
      starter,
      now,
      render: async (kind, params, snap, job) =>
        renderJob(kind, params, snap, now(), maxExportRows, job),
      onError: (err, ref) =>
        logServerError("admin-reporting", /** @type {Error} */ (err), {
          extra: { jobId: ref.jobId },
        }),
    });
  const needJobs = () => {
    if (!jobs) throw requestError("jobs_unavailable", 503);
    return jobs;
  };

  // One gate for every route, so none can skip the capability check.
  /**
   * @param {number} maxBodyBytes
   * @returns {(event: Event, work: (ctx: { params: Record<string, unknown>, ownerKey: string }) => Promise<{ statusCode?: number, body: unknown }>) => Promise<import("aws-lambda").APIGatewayProxyResult>}
   */
  const guardedUpTo = (maxBodyBytes) => async (event, work) => {
    const principal = adminPrincipal(event);
    if (!principal.capabilities.viewInsights)
      return jsonResponse(403, { error: "forbidden" });
    const owner = principal.subject || principal.username || principal.email;
    if (!owner) return jsonResponse(403, { error: "forbidden" });
    // Hashed, so the job store's keys don't carry a person's identifier.
    const ownerKey = createHash("sha256")
      .update(owner)
      .digest("hex")
      .slice(0, 32);
    try {
      /** @type {Record<string, unknown>} */
      let params = { ...(event.queryStringParameters ?? {}) };
      if (event.body) {
        // Decoded bytes, checked before JSON.parse, like the assessment route.
        if (
          Number.isFinite(maxBodyBytes) &&
          bodyBytes(event.body, event.isBase64Encoded) > maxBodyBytes
        )
          throw requestError("request_too_large", 413);
        let body;
        try {
          body = readJsonBody(event);
        } catch {
          throw requestError("invalid_json");
        }
        if (!body || typeof body !== "object" || Array.isArray(body))
          throw requestError("invalid_json");
        params = {
          ...params,
          .../** @type {Record<string, unknown>} */ (body),
        };
      }
      const { statusCode = 200, body } = await work({ params, ownerKey });
      return jsonResponse(statusCode, body);
    } catch (err) {
      if (isRequestError(err)) {
        // A missing latest.json would trip the error alarm before the first build, and
        // the snapshot store logs an expired file once itself; any other 503 is ours to fix.
        if (
          err.statusCode >= 500 &&
          !(/** @type {any} */ (err).missing) &&
          !(/** @type {any} */ (err).expiredKey)
        )
          logServerError("admin-reporting", err, {
            extra: { routeKey: /** @type {any} */ (event).routeKey },
          });
        return jsonResponse(err.statusCode, { error: err.code });
      }
      logServerError("admin-reporting", /** @type {Error} */ (err), {
        extra: { routeKey: /** @type {any} */ (event).routeKey },
      });
      return jsonResponse(502, { error: "reporting_failed" });
    }
  };
  const guarded = guardedUpTo(Infinity);
  const guardedTrends = guardedUpTo(MAX_TRENDS_BODY_BYTES);
  const guardedReport = guardedUpTo(MAX_REPORT_BODY_BYTES);

  /**
   * @param {Event} event
   * @param {string} name
   */
  const pathParam = (event, name) => {
    const value = event.pathParameters?.[name];
    if (!value) throw requestError(`invalid_${name}`);
    return value;
  };

  // A detail link carries the Site when two Sites share an Issue or Check ID.
  /** @param {Record<string, unknown>} params */
  const optionalSiteId = (params) => {
    if (params.siteId === undefined || params.siteId === "") return undefined;
    const value = params.siteId;
    if (typeof value !== "string" || value.length > LIMITS.maxFilterLength)
      throw requestError("invalid_siteId");
    return value;
  };

  /** @param {Event} event */
  const jobIdParam = (event) => {
    const value = pathParam(event, "jobId");
    if (!JOB_ID.test(value)) throw requestError("job_not_found", 404);
    return value;
  };

  /** @param {Event} event */
  const idempotencyKey = (event) => {
    const value = event.headers?.["idempotency-key"] ?? "";
    if (!IDEMPOTENCY_KEY.test(value))
      throw requestError("idempotency_key_required");
    return value;
  };

  /**
   * @param {"sites" | "issues" | "checks"} kind
   * @param {Snapshot} snap
   * @param {Record<string, unknown>} params
   */
  const listArgs = (kind, snap, params) => ({
    interval: intervalFor(snap, params),
    filter: parseSiteFilter(params),
    list: parseListQuery(kind, params),
    now: now(),
  });

  // "latest" is a live read selector. Jobs and exported reports require a
  // concrete period so retries cannot silently select a different month.
  /**
   * @param {Snapshot} snap
   * @param {Record<string, unknown>} params
   */
  const readPeriodParams = (snap, params) =>
    params.month === "latest" &&
    (params.period === undefined || params.period === "month")
      ? {
          ...params,
          month: (
            snap.dataDays.at(-1) ?? pacificDateKey(snap.manifest.evaluatedAt)
          ).slice(0, 7),
        }
      : params;

  /**
   * @param {"issues" | "checks"} kind
   * @param {Snapshot} snap
   * @param {Record<string, unknown>} params
   */
  const readRecords = (kind, snap, params) => {
    const args = listArgs(kind, snap, readPeriodParams(snap, params));
    if (params.groupBy === undefined)
      return kind === "issues"
        ? listIssues(snap, args)
        : listChecks(snap, args);
    if (
      typeof params.groupBy !== "string" ||
      !breakdownFields[kind].includes(params.groupBy)
    )
      throw requestError("invalid_group_by");
    return summarizeRecords(snap, kind, params.groupBy, args);
  };

  return {
    /** @param {Event} event */
    getOverview: (event) =>
      guarded(event, async ({ params }) => {
        const snap = await snapshots.current();
        return { body: await overview(snap, listArgs("sites", snap, params)) };
      }),

    /** @param {Event} event */
    getSite: (event) =>
      guarded(event, async ({ params }) => {
        const snap = await snapshots.current();
        return {
          body: await siteDetail(snap, pathParam(event, "siteId"), {
            includeActivity: params.includeActivity === "1",
            interval: intervalFor(snap, params),
            now: now(),
          }),
        };
      }),

    /** @param {Event} event */
    listIssues: (event) =>
      guarded(event, async ({ params }) => {
        const snap = await snapshots.current();
        return {
          body: await readRecords("issues", snap, params),
        };
      }),

    /** @param {Event} event */
    getIssue: (event) =>
      guarded(event, async ({ params }) => {
        const snap = await snapshots.current();
        return {
          body: await issueDetail(snap, pathParam(event, "issueId"), {
            siteId: optionalSiteId(params),
            now: now(),
          }),
        };
      }),

    /** @param {Event} event */
    listActivity: (event) =>
      guarded(event, async ({ params }) => {
        const snap = await snapshots.current();
        return {
          body: await listLoggedActivity(snap, {
            ...activityRequest(snap, readPeriodParams(snap, params)),
            list: parseListQuery("checks", params),
            now: now(),
          }),
        };
      }),

    /** @param {Event} event */
    listChecks: (event) =>
      guarded(event, async ({ params }) => {
        const snap = await snapshots.current();
        return {
          body: await readRecords("checks", snap, params),
        };
      }),

    /** @param {Event} event */
    getCheck: (event) =>
      guarded(event, async ({ params }) => {
        const snap = await snapshots.current();
        return {
          body: await checkDetail(snap, pathParam(event, "checkId"), {
            siteId: optionalSiteId(params),
            now: now(),
          }),
        };
      }),

    /** @param {Event} event */
    getScopeOptions: (event) =>
      guarded(event, async ({ params }) => ({
        body: await scopeOptions(await snapshots.current(), {
          now: now(),
          include: typeof params.include === "string" ? params.include : "",
        }),
      })),

    /** @param {Event} event */
    postTrends: (event) =>
      guardedTrends(event, async ({ params }) => {
        const snap = await snapshots.current();
        const scope = trendScope(snap, params);
        const breakdown =
          params.breakdown === undefined ? undefined : String(params.breakdown);
        if (breakdown !== undefined && !SITE_DIMENSIONS.includes(breakdown))
          throw requestError("invalid_breakdown");
        return {
          body: await (params.daily === true ? dailyTrends : trends)(snap, {
            interval: intervalFor(snap, params),
            scope,
            includeActivity: params.includeActivity === true,
            breakdown,
            now: now(),
          }),
        };
      }),

    /** @param {Event} event */
    postExport: (event) =>
      guarded(event, async ({ params, ownerKey }) => {
        const queue = needJobs();
        const key = idempotencyKey(event);
        const stored = pick(params, [
          "dataset",
          "activityType",
          ...PERIOD_PARAMS,
          ...LIST_PARAMS,
        ]);
        const { statusCode, job } = await queue.create(ownerKey, {
          kind: "export",
          params: stored,
          idempotencyKey: key,
          // Refused before it is queued, on the snapshot the job will read.
          check: async (snap, asked) => {
            const resolved = withDefaultMonth(asked, snap.manifest.evaluatedAt);
            const rows = isActivity(resolved.dataset)
              ? await countActivityExport(snap, activityRequest(snap, resolved))
              : await exportRowCount(snap, exportRequest(snap, resolved));
            if (rows > maxExportRows)
              throw requestError("export_too_large", 413);
            return resolved;
          },
        });
        return { statusCode, body: { job } };
      }),

    /** @param {Event} event */
    postReport: (event) =>
      guardedReport(event, async ({ params, ownerKey }) => {
        const queue = needJobs();
        const key = idempotencyKey(event);
        const stored = pick(
          params,
          params.reportType === "trends"
            ? [
                "reportType",
                "snapshotId",
                "scope",
                "labels",
                "title",
                "action",
                "resolutionAction",
                "careType",
                ...PERIOD_PARAMS,
              ]
            : ["siteIds", ...PERIOD_PARAMS],
        );
        const { statusCode, job } = await queue.create(ownerKey, {
          kind: "report",
          params: stored,
          idempotencyKey: key,
          check: (snap, asked) => {
            const resolved = withDefaultMonth(asked, snap.manifest.evaluatedAt);
            if (resolved.reportType === "trends") {
              const { scope, title, labels } = trendReportRequest(
                snap,
                resolved,
              );
              return { ...resolved, scope, title, labels };
            }
            reportRequest(snap, resolved);
            return resolved;
          },
        });
        return { statusCode, body: { job } };
      }),

    /** @param {Event} event */
    listReports: (event) =>
      guarded(event, async ({ ownerKey }) => ({
        body: { reports: await needJobs().listReports(ownerKey) },
      })),

    /** @param {Event} event */
    getJob: (event) =>
      guarded(event, async ({ ownerKey }) => ({
        body: {
          job: await needJobs().get(ownerKey, jobIdParam(event)),
        },
      })),

    /** @param {Event} event */
    cancelJob: (event) =>
      guarded(event, async ({ ownerKey }) => ({
        body: {
          job: await needJobs().cancel(ownerKey, jobIdParam(event)),
        },
      })),

    // Kept off the request, so a large file can't hit the gateway's 29 s cap.
    /** @param {{ ownerKey: string, jobId: string }} ref */
    runJob: (ref) => needJobs().run(ref),

    // For tests and scripts, so their snapshot copies don't outlive them.
    close: () => snapshots.close(),
  };
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ refreshMs?: number, refreshWaitMs: number, firstLoadWaitMs: number }}
 */
export function snapshotTimings(env) {
  // The emulator E2E sets 0, so each spec sees the lake it has just set up.
  const refreshMs = env.INSIGHTS_REFRESH_MS
    ? Number(env.INSIGHTS_REFRESH_MS)
    : NaN;
  const freshOnly = Number.isFinite(refreshMs);
  const lambda = Boolean(env.AWS_LAMBDA_FUNCTION_NAME);
  return {
    refreshMs: freshOnly ? refreshMs : undefined,
    // 20 s outlasts a slow CI runner's reload but stops a hung one holding every request.
    refreshWaitMs:
      refreshMs === 0
        ? FRESH_ONLY_REFRESH_WAIT_MS
        : lambda || freshOnly
          ? LAMBDA_REFRESH_WAIT_MS
          : 0,
    firstLoadWaitMs: lambda ? LAMBDA_FIRST_LOAD_WAIT_MS : 0,
  };
}

/** @type {ReturnType<typeof createReportingHandlers> | null} */
let fromEnv = null;

// Built on first use, so the module loads where the env isn't set; later calls
// get the first build, whatever env they pass.
/** @param {NodeJS.ProcessEnv} [env] */
export function reportingHandlers(env = process.env) {
  if (fromEnv) return fromEnv;
  const lakeBucket = env.LAKE_BUCKET ?? "";
  // The lake is read-only here and a Lambda stops after replying, so jobs get their own bucket and queue.
  const jobsReady =
    Boolean(env.INSIGHTS_JOBS_BUCKET) &&
    Boolean(env.INSIGHTS_JOBS_QUEUE_URL || !env.AWS_LAMBDA_FUNCTION_NAME);
  const s3 = new S3Client({
    ...(env.AWS_ENDPOINT_URL_S3 ? { forcePathStyle: true } : {}),
    requestHandler: S3_TIMEOUTS,
  });
  const presignClient = env.S3_PUBLIC_PRESIGN_ENDPOINT
    ? new S3Client({
        endpoint: env.S3_PUBLIC_PRESIGN_ENDPOINT,
        forcePathStyle: true,
      })
    : s3;
  const source = env.INSIGHTS_PROJECTION_DIR
    ? dirSource(env.INSIGHTS_PROJECTION_DIR)
    : s3Source({ s3, bucket: lakeBucket });
  /** @type {ReturnType<typeof createReportingHandlers>} */
  let handlers;
  const starter = env.INSIGHTS_JOBS_QUEUE_URL
    ? sqsStarter({
        sqs: new SQSClient({}),
        queueUrl: env.INSIGHTS_JOBS_QUEUE_URL,
      })
    : inProcessStarter(() => handlers.runJob);
  handlers = createReportingHandlers({
    snapshots: createSnapshotStore({
      source,
      ...snapshotTimings(env),
      onError: (err) =>
        logServerError("admin-reporting", /** @type {Error} */ (err), {
          extra: { step: "snapshot-refresh" },
        }),
      // A load past refreshWaitMs may stall while Lambda is frozen, so dev logs show how close it runs.
      onLoad: ({ snapshotId, ms }) =>
        console.info(
          JSON.stringify({
            level: "INFO",
            route: "admin-reporting",
            step: "snapshot-load",
            snapshotId,
            ms,
          }),
        ),
    }),
    jobStore: jobsReady
      ? s3JobStore({
          s3,
          presignClient,
          bucket: /** @type {string} */ (env.INSIGHTS_JOBS_BUCKET),
        })
      : null,
    starter,
  });
  fromEnv = handlers;
  return handlers;
}

/**
 * @param {keyof ReturnType<typeof createReportingHandlers>} name
 * @returns {(event: any) => Promise<any>}
 */
const route = (name) => (event) =>
  /** @type {any} */ (reportingHandlers())[name](event);

export const getReportingOverview = route("getOverview");
export const getReportingSite = route("getSite");
export const listReportingIssues = route("listIssues");
export const getReportingIssue = route("getIssue");
export const listReportingActivity = route("listActivity");
export const listReportingChecks = route("listChecks");
export const getReportingCheck = route("getCheck");
export const getReportingScopeOptions = route("getScopeOptions");
export const postReportingTrends = route("postTrends");
export const postReportingExport = route("postExport");
export const postInsightsReport = route("postReport");
export const listInsightsReports = route("listReports");
export const getReportJob = route("getJob");
export const cancelReportJob = route("cancelJob");
export const runReportJob = route("runJob");

/** insights-mock-shape.test.js holds the admin E2E mock to this list. */
export const reportingRoutes = Object.freeze({
  "GET /admin/v1/reporting/overview": getReportingOverview,
  "GET /admin/v1/reporting/sites/{siteId}": getReportingSite,
  "GET /admin/v1/reporting/issues": listReportingIssues,
  "GET /admin/v1/reporting/issues/{issueId}": getReportingIssue,
  "GET /admin/v1/reporting/activity": listReportingActivity,
  "GET /admin/v1/reporting/checks": listReportingChecks,
  "GET /admin/v1/reporting/checks/{checkId}": getReportingCheck,
  "GET /admin/v1/reporting/scope-options": getReportingScopeOptions,
  "POST /admin/v1/reporting/trends": postReportingTrends,
  "POST /admin/v1/reporting/exports": postReportingExport,
  "POST /admin/v1/reports/insights": postInsightsReport,
  "GET /admin/v1/reports/insights": listInsightsReports,
  "GET /admin/v1/reports/{jobId}": getReportJob,
  "DELETE /admin/v1/reports/{jobId}": cancelReportJob,
});
