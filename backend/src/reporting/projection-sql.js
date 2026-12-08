// The Insights counting rules, run once per snapshot so screens, CSVs and
// reports never recount. Reads the in_* inputs, rule_hours and
// category_names; snapshot_at() is the evaluation time. Every rule judges
// records as of that time, never the reader's clock.

import { DEFAULT_REQUIRED_CHECKS_PER_DAY } from "../domain/check-compliance.js";
import { PACIFIC_TIME_ZONE } from "../lib/pacific-dates.js";
import { RESPONSE_STATES } from "./contract.js";

// Staff taps that start work on an Issue, so they time the first response.
const RESPONSE_TYPES = `('task_completed', 'escalation_action_taken',
  '311_ticket_filed', 'custom_action_taken', 'action_taken', 'issue_resolved')`;
// Only possible after a response, so they prove one happened but not when.
const LATER_TYPES = `('note_photo_update', 'resolution_proof',
  'presence_resolved', 'presence_still_present', 'additional_action',
  'additional_action_resolved', 'additional_action_still_present')`;
const CLOSED_TYPES = `('task_completed', 'issue_resolved', 'presence_resolved',
  'additional_action_resolved')`;
const RESPONDED_STATUSES = `('in_progress', 'completed', 'resolving', 'completing')`;

/**
 * @param {string} evaluatedAt ISO instant, already checked
 * @returns {string}
 */
export function snapshotMacrosSql(evaluatedAt) {
  return `
-- Reads ISO-8601, plus times without seconds and a lowercase z, which
-- Date.parse also takes. A bare date is UTC midnight, as Date.parse reads it.
CREATE OR REPLACE TEMP MACRO cast_time(v) AS
  TRY_CAST(CASE WHEN regexp_full_match(v, '\\d{4}-\\d{2}-\\d{2}')
    THEN v || 'T00:00:00Z'
    ELSE regexp_replace(regexp_replace(v,
      '^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2})([zZ]|[+-]\\d{2}:\\d{2})?$', '\\1:00\\2'),
      '(\\d)z$', '\\1Z') END AS TIMESTAMPTZ);
-- Infinity isn't a time.
CREATE OR REPLACE TEMP MACRO parse_time(v) AS
  CASE WHEN isfinite(cast_time(v)) THEN date_trunc('millisecond', cast_time(v)) END;
CREATE OR REPLACE TEMP MACRO iso_time(t) AS
  strftime(timezone('UTC', t), '%Y-%m-%dT%H:%M:%S.%gZ');
CREATE OR REPLACE TEMP MACRO pacific_day(t) AS
  CAST(timezone('${PACIFIC_TIME_ZONE}', t) AS DATE);
CREATE OR REPLACE TEMP MACRO snapshot_at() AS TIMESTAMPTZ '${new Date(Date.parse(evaluatedAt)).toISOString()}';
-- A record after the snapshot hadn't happened yet at that time.
CREATE OR REPLACE TEMP MACRO by_snapshot(t) AS CASE WHEN t <= snapshot_at() THEN t END;
`;
}

export const RULES_SQL = `
-- Rule 1: replaced, deleted, undated and future tasks never count. Read
-- status, not the assessment: a refresh keeps acted-on tasks under the old
-- assessment ID (guidance-store.js).
CREATE OR REPLACE TEMP TABLE task_states AS
SELECT *, parse_time(createdAt) AS createdTs,
  CASE WHEN status = 'deleted' THEN 'deleted'
    WHEN status = 'superseded' THEN 'superseded'
    WHEN parse_time(createdAt) IS NULL THEN 'undated'
    WHEN parse_time(createdAt) > snapshot_at() THEN 'afterSnapshot'
    ELSE 'live' END AS state
FROM in_tasks;

CREATE OR REPLACE TEMP TABLE condition_orders AS
SELECT siteId, assessmentId, conditionId, min(taskIds) AS taskIds
FROM in_conditions GROUP BY ALL;

-- Rule 2: one condition is one Issue, led by the task the app lists first,
-- then the earliest; its follow-up tasks join it.
CREATE OR REPLACE TEMP TABLE live_tasks AS
SELECT t.*, CASE WHEN coalesce(t.conditionId, '') = '' THEN t.taskId
  ELSE first_value(t.taskId) OVER (
    PARTITION BY t.siteId, t.assessmentId, t.conditionId
    ORDER BY coalesce(list_position(c.taskIds, t.taskId), len(c.taskIds) + 1, 0),
      t.createdTs, t.taskId) END AS primaryId
FROM task_states t
LEFT JOIN condition_orders c ON c.siteId = t.siteId
  AND c.assessmentId IS NOT DISTINCT FROM t.assessmentId
  AND c.conditionId = t.conditionId
WHERE t.state = 'live';

-- Rule 3: a linked duplicate joins its original's Issue unless staff
-- separated it; a link to a follow-up task means that task's Issue.
CREATE OR REPLACE TEMP TABLE task_links AS
SELECT l.siteId, l.taskId,
  min(coalesce(o.primaryId, l.originalTaskId, '')) AS nextId
FROM in_links l
LEFT JOIN live_tasks o ON o.siteId = l.siteId AND o.taskId = l.originalTaskId
WHERE NOT EXISTS (SELECT 1 FROM in_overrides x
  WHERE x.siteId = l.siteId AND x.taskId = l.taskId)
GROUP BY l.siteId, l.taskId;

-- Rule 3, continued: follow links past replaced sightings to the last
-- original (duplicates/group.js). A cycle, or a chain ending at a dropped
-- task, leaves the sighting as its own Issue.
CREATE OR REPLACE TEMP TABLE issue_roots AS
WITH RECURSIVE walk(siteId, startId, cur, seen, cycle) AS (
  SELECT DISTINCT p.siteId, p.primaryId, p.primaryId, []::VARCHAR[], false
  FROM live_tasks p
  SEMI JOIN task_links k ON k.siteId = p.siteId AND k.taskId = p.primaryId
  UNION ALL
  SELECT w.siteId, w.startId,
    CASE WHEN list_contains(w.seen, w.cur) THEN w.cur ELSE k.nextId END,
    list_append(w.seen, w.cur), list_contains(w.seen, w.cur)
  FROM walk w JOIN task_links k ON k.siteId = w.siteId AND k.taskId = w.cur
  WHERE NOT w.cycle),
ends AS (
  SELECT siteId, startId, bool_or(cycle) AS cycle,
    arg_max(cur, len(seen)) AS lastId
  FROM walk GROUP BY ALL)
SELECT e.siteId, e.startId,
  CASE WHEN NOT e.cycle AND x.taskId IS NOT NULL THEN e.lastId
    ELSE e.startId END AS rootId
FROM ends e
LEFT JOIN live_tasks x ON x.siteId = e.siteId AND x.taskId = e.lastId;

CREATE OR REPLACE TEMP TABLE issue_members AS
SELECT t.*, coalesce(r.rootId, t.primaryId) AS rootId
FROM live_tasks t
LEFT JOIN issue_roots r ON r.siteId = t.siteId AND r.startId = t.primaryId;

-- Rule 4: timeline events up to the snapshot; one with no readable time
-- still proves a response.
CREATE OR REPLACE TEMP TABLE issue_events AS
SELECT m.siteId, m.rootId, m.taskId, u.type,
  CASE
    WHEN u.propagatedAction THEN NULL
    WHEN u.type = '311_ticket_filed' THEN 'file311'
    WHEN u.type IN ('custom_action_taken', 'action_taken') OR (u.type = 'task_completed' AND u.hasText) THEN 'otherAction'
    WHEN u.type IN ('task_completed', 'escalation_action_taken') THEN
      CASE WHEN regexp_replace(coalesce(m.phoneNumber, ''), '[^0-9]', '', 'g') = '911' THEN 'call911'
        WHEN right(regexp_replace(coalesce(m.phoneNumber, ''), '[^0-9]', '', 'g'), 10) = '4155549400' THEN 'callSfacc'
        WHEN right(regexp_replace(coalesce(m.phoneNumber, ''), '[^0-9]', '', 'g'), 10) = '4155530123' THEN 'callSfpd'
        WHEN coalesce(m.phoneNumber, '') <> '' THEN 'otherCall'
        WHEN m.kind = 'action' OR m.type = 'onsite' THEN 'onsite'
        ELSE 'otherAction' END
  END AS actionType,
  parse_time(u.occurredAt) AS occurredTs
FROM issue_members m
JOIN in_updates u ON u.siteId = m.siteId AND u.taskId = m.taskId
WHERE NOT coalesce(parse_time(u.occurredAt) > snapshot_at(), false);

-- Rule 5: the first response is the earliest staff tap, or the task's own
-- times for filings whose event isn't written yet and pre-event records.
CREATE OR REPLACE TEMP TABLE issue_timing AS
WITH events AS (
  SELECT siteId, rootId,
    min(occurredTs) FILTER (WHERE type IN ${RESPONSE_TYPES}) AS firstEventTs,
    bool_or(type IN ${RESPONSE_TYPES} OR type IN ${LATER_TYPES}) AS anyEvent,
    max(occurredTs) AS lastEventTs,
    -- Reopened means the Issue's own task was closed, not a follow-up.
    bool_or(taskId = rootId AND type IN ${CLOSED_TYPES}) AS rootClosed
  FROM issue_events GROUP BY ALL),
records AS (
  SELECT siteId, rootId,
    least(min(parse_time(inProgressAt)), min(parse_time(completedAt))
      FILTER (WHERE status IN ${RESPONDED_STATUSES})) AS firstRecordTs,
    coalesce(bool_or(status IN ${RESPONDED_STATUSES}), false) AS anyRespondedStatus,
    max(greatest(by_snapshot(parse_time(updatedAt)),
      by_snapshot(parse_time(inProgressAt)),
      by_snapshot(parse_time(completedAt)))) AS lastRecordTs,
    count(*) FILTER (WHERE taskId = primaryId) AS sightings,
    count(*) FILTER (WHERE taskId <> primaryId) AS followUpTasks
  FROM issue_members GROUP BY ALL)
SELECT r.*, e.firstEventTs, e.lastEventTs,
  coalesce(e.anyEvent, false) AS anyEvent,
  coalesce(e.rootClosed, false) AS rootClosed,
  least(e.firstEventTs, r.firstRecordTs) AS earliestTs
FROM records r LEFT JOIN events e USING (siteId, rootId);

CREATE OR REPLACE TEMP TABLE issue_facts AS
WITH timed AS (
  SELECT *,
    -- A first response after the snapshot hadn't happened yet.
    coalesce(earliestTs > snapshot_at(), false) AS notYet
  FROM issue_timing),
flows AS (
  SELECT siteId, checkId, min(flowType) AS flowType
  FROM in_checks GROUP BY ALL)
SELECT t.taskId AS issueId, t.siteId, t.checkId,
  -- The app treats any flow type but single-problem as perimeter.
  CASE WHEN f.siteId IS NULL THEN 'unknown'
    WHEN f.flowType = 'single-problem' THEN 'single-problem'
    ELSE 'perimeter' END AS source,
  t.createdAt, t.createdTs, pacific_day(t.createdTs) AS createdDay,
  -- Older rulebooks used other names for some categories; one name each
  -- keeps their counts together.
  CASE WHEN coalesce(t.category, '') <> ''
    THEN coalesce(n.reportCategory, t.category) END AS category,
  CASE WHEN t.severity = trunc(t.severity)
    THEN TRY_CAST(t.severity AS INTEGER) END AS severity,
  CASE WHEN t.severity IN (4, 5) THEN 'severe'
    WHEN t.severity = 3 THEN 'moderate'
    WHEN t.severity IN (1, 2) THEN 'minor'
    ELSE 'unknown' END AS severityBand,
  t.kind, t.type, t.status,
  -- Rule 6: the Issue's first task is the one staff saw, so its window
  -- applies. Older tasks get their rule's current window, as
  -- handlers/tasks.js does, else the plan's 72 hours. A window of a
  -- million hours or more is bad data, and would overflow the deadline.
  CASE WHEN t.maxAcceptableResponseHours >= 0
      AND t.maxAcceptableResponseHours < 1e6 THEN t.maxAcceptableResponseHours
    WHEN starts_with(t.policyVersion, 'policy-') AND t.maxAcceptableResponseHours IS NULL THEN NULL
    WHEN h.hours >= 0 AND h.hours < 1e6 THEN h.hours
    ELSE 72 END AS hours,
  CASE WHEN m.notYet THEN NULL ELSE m.earliestTs END AS firstResponseTs,
  m.firstEventTs,
  -- Events are already cut at the snapshot, so they still prove a response.
  m.anyEvent OR (NOT m.notYet AND m.anyRespondedStatus) AS responded,
  -- Resolved only once the task completed, by the snapshot.
  CASE WHEN t.status = 'completed' THEN coalesce(t.resolvedAt, t.completedAt)
    END AS resolvedCandidate,
  coalesce(t.status IN ('open', 'in_progress'), false) AND m.rootClosed AS reopened,
  m.sightings, m.followUpTasks,
  greatest(t.createdTs, m.lastRecordTs, m.lastEventTs) AS latestActivityTs
FROM timed m
JOIN live_tasks t ON t.siteId = m.siteId AND t.taskId = m.rootId
LEFT JOIN flows f ON f.siteId = t.siteId AND f.checkId = t.checkId
LEFT JOIN category_names n ON n.category = t.category
LEFT JOIN rule_hours h ON h.ruleId = t.ruleId;

-- Rule 7: response state as of the snapshot. 0 hours turns the overdue
-- check off, as the app does for "Call 911" rules (domain/task-updates.js).
CREATE OR REPLACE TEMP TABLE p_issues AS
WITH actions AS (
  SELECT siteId, rootId, to_json(list(struct_pack(occurredAt := iso_time(occurredTs), actionType := actionType))) AS firstTierActions
  FROM issue_events WHERE actionType IS NOT NULL AND occurredTs IS NOT NULL
  GROUP BY siteId, rootId
), deadlines AS (
  SELECT *, CASE WHEN hours > 0 THEN createdTs
    + to_milliseconds(CAST(trunc(hours * 3600000) AS BIGINT)) END AS deadlineTs
  FROM issue_facts)
SELECT issueId, deadlines.siteId, checkId, source, createdAt, createdTs, createdDay,
  category, severity, severityBand, kind, type, status,
  iso_time(deadlineTs) AS deadlineAt,
  iso_time(firstResponseTs) AS firstResponseAt,
  CASE WHEN firstResponseTs IS NULL THEN NULL
    WHEN firstEventTs = firstResponseTs THEN 'timeline'
    ELSE 'task_record' END AS responseBasis,
  CASE WHEN hours IS NULL OR hours = 0 THEN 'notTimed'
    WHEN firstResponseTs IS NOT NULL THEN
      CASE WHEN firstResponseTs <= deadlineTs THEN 'onTime' ELSE 'late' END
    -- A response with no time can't be judged on time or late.
    WHEN responded THEN 'unknown'
    WHEN snapshot_at() > deadlineTs THEN 'overdue'
    ELSE 'awaiting' END AS responseState,
  CASE WHEN by_snapshot(parse_time(resolvedCandidate)) IS NOT NULL
    THEN resolvedCandidate END AS resolvedAt,
  reopened, sightings, followUpTasks,
  iso_time(latestActivityTs) AS latestActivityAt,
  actions.firstTierActions
FROM deadlines LEFT JOIN actions ON actions.siteId = deadlines.siteId AND actions.rootId = deadlines.issueId;

-- Rule 8: credit a Check to its Pacific start day, matching manager reports.
-- Completion determines whether credit is earned as of the snapshot. Older
-- headers without a start time fall back to their finish time.
CREATE OR REPLACE TEMP TABLE check_days AS
WITH times AS (
  SELECT siteId, checkId, flowType, status,
    coalesce(parse_time(completedAt), parse_time(synthesizedAt)) AS finishedTs,
    parse_time(startedAt) AS startedTs
  FROM in_checks),
judged AS (
  SELECT *, coalesce(status = 'completed', false)
    AND NOT coalesce(finishedTs > snapshot_at(), false) AS done
  FROM times)
SELECT siteId, checkId, flowType, done, startedTs,
  CASE WHEN done THEN finishedTs END AS completedTs,
  coalesce(startedTs, CASE WHEN done THEN finishedTs END) AS countedTs
FROM judged;

-- One row per Check the day totals count, so the list and totals agree.
CREATE OR REPLACE TEMP TABLE p_checks AS
WITH raised AS (
  SELECT siteId, checkId, count(*) AS issues
  FROM p_issues WHERE checkId <> '' GROUP BY ALL)
SELECT c.checkId, c.siteId,
  CASE WHEN c.flowType = 'single-problem' THEN 'single-problem'
    ELSE 'perimeter' END AS source,
  CASE WHEN c.done THEN 'completed' ELSE 'unfinished' END AS state,
  iso_time(c.startedTs) AS startedAt, iso_time(c.completedTs) AS completedAt,
  -- Lists label/sort by completion time, while day filters and totals credit start.
  iso_time(CASE WHEN c.done THEN coalesce(c.completedTs, c.startedTs)
    ELSE c.startedTs END) AS activityAt,
  pacific_day(c.countedTs) AS day,
  coalesce(r.issues, 0) AS issues
FROM check_days c
LEFT JOIN raised r ON r.siteId = c.siteId AND r.checkId = c.checkId
WHERE c.countedTs <= snapshot_at();

-- Checks count as activity only; nothing here knows how many were expected.
CREATE OR REPLACE TEMP TABLE p_site_days AS
WITH activity AS (
  SELECT siteId, pacific_day(countedTs) AS day,
    CASE WHEN NOT done THEN 'unfinished'
      WHEN flowType = 'single-problem' THEN 'single'
      ELSE 'perimeter' END AS checkKind,
    NULL AS severityBand, NULL AS responseState
  FROM check_days WHERE countedTs <= snapshot_at()
  UNION ALL
  SELECT siteId, createdDay, NULL, severityBand, responseState FROM p_issues)
SELECT siteId, day,
  count(*) FILTER (WHERE checkKind = 'perimeter') AS completedPerimeterChecks,
  count(*) FILTER (WHERE checkKind = 'single') AS singleIssueReports,
  count(*) FILTER (WHERE checkKind = 'unfinished') AS unfinishedChecks,
  count(responseState) AS issuesCreated,
  count(*) FILTER (WHERE severityBand = 'severe') AS severeIssues,
  ${RESPONSE_STATES.map((s) => `count(*) FILTER (WHERE responseState = '${s}') AS "${s}"`).join(",\n  ")}
FROM activity GROUP BY siteId, day;

-- Rule 9: what a Site owed each Pacific day, by the Check report's rule
-- (requiredOnResolver), so Few Checks agrees with it. A term with no number
-- of its own owes the default, so a new term doesn't change past months.
CREATE OR REPLACE TEMP TABLE term_versions AS
WITH typed AS (
  SELECT *, TRY_CAST(requiredChecksPerDay AS DOUBLE) AS perDayValue
  FROM in_terms)
SELECT siteId, termsVersionId, effectiveStart, createdAt,
  nullif(expiresOnExclusive, '') AS expiresOn,
  coalesce(status = 'cancelled', false) AS cancelled,
  -- A million or more a day is bad data, and would overflow the INTEGER cast.
  CASE WHEN perDayValue > 0 AND perDayValue = trunc(perDayValue)
      AND perDayValue < 1e6
    THEN perDayValue ELSE ${DEFAULT_REQUIRED_CHECKS_PER_DAY} END AS perDay
FROM typed;

-- Owing runs from a Site's first term to the snapshot. Closing a Site leaves
-- its terms open, so owing stops at the close. Sites closed before the app
-- recorded deactivatedAt fall back to their last update.
CREATE OR REPLACE TEMP TABLE p_checks_owed AS
WITH spans AS (
  -- A cancelled or unreadable start never applied, so it can't move the first day.
  SELECT s.siteId,
    strftime(min(TRY_CAST(t.effectiveStart AS DATE))
      FILTER (WHERE NOT t.cancelled), '%Y-%m-%d') AS firstDay,
    CASE WHEN s.status = 'inactive'
      THEN strftime(pacific_day(parse_time(
        coalesce(nullif(s.deactivatedAt, ''), s.updatedAt))), '%Y-%m-%d')
      ELSE strftime(pacific_day(snapshot_at()), '%Y-%m-%d') END AS lastDay
  FROM in_sites s
  JOIN term_versions t ON t.siteId = s.siteId
  GROUP BY s.siteId, s.status, s.deactivatedAt, s.updatedAt),
-- No days for a close before the first term; a close time that can't be read
-- compares false, so that Site owes nothing rather than owing forever.
days AS (
  SELECT siteId, CAST(unnest(generate_series(TRY_CAST(firstDay AS DATE),
    least(TRY_CAST(lastDay AS DATE), pacific_day(snapshot_at())),
    INTERVAL 1 DAY)) AS DATE) AS day
  FROM spans WHERE lastDay >= firstDay),
-- The latest live version started by the day applies; a cancelled one
-- never did.
applicable AS (
  SELECT d.siteId, d.day, t.expiresOn, t.perDay
  FROM days d JOIN term_versions t ON t.siteId = d.siteId AND NOT t.cancelled
    AND t.effectiveStart <= strftime(d.day, '%Y-%m-%d')
  -- Of two versions that start the same day, the later-made one wins, as on
  -- the Site's own page; the ID only makes the pick repeatable.
  QUALIFY row_number() OVER (PARTITION BY d.siteId, d.day
    ORDER BY t.effectiveStart DESC, t.createdAt DESC NULLS LAST,
      t.termsVersionId) = 1)
SELECT siteId, day, CAST(perDay AS INTEGER) AS checksOwed
FROM applicable
WHERE NOT coalesce(strftime(day, '%Y-%m-%d') >= expiresOn, false);

-- Counts of left-out records, so a drop in totals can be explained.
CREATE OR REPLACE TEMP TABLE p_data_quality AS
SELECT
  (SELECT count(*) FILTER (WHERE state = 'superseded') FROM task_states) AS superseded,
  (SELECT count(*) FILTER (WHERE state = 'deleted') FROM task_states) AS deleted,
  (SELECT count(*) FILTER (WHERE taskId <> primaryId) FROM issue_members) AS followUp,
  (SELECT count(*) FILTER (WHERE taskId = primaryId AND rootId <> taskId)
    FROM issue_members) AS duplicate,
  (SELECT count(*) FILTER (WHERE state = 'afterSnapshot') FROM task_states) AS afterSnapshot,
  (SELECT count(*) FILTER (WHERE state = 'undated') FROM task_states) AS undated,
  (SELECT count(*) FILTER (WHERE countedTs IS NULL) FROM check_days) AS undatedChecks,
  -- Open Sites with no terms owe nothing, so Few Checks can't fire for them;
  -- counted so terms missing from the lake show.
  (SELECT count(*) FROM in_sites s WHERE s.status IS DISTINCT FROM 'inactive'
    AND NOT EXISTS (SELECT 1 FROM in_terms t WHERE t.siteId = s.siteId))
    AS openSitesWithoutTerms;
`;

// Fixed row order, so the same lake always writes the same files. Day first,
// so a period's query skips the row groups of other days.
/** @type {Record<string, string>} */
export const TABLE_ORDER = {
  site_days: "day, siteId",
  issues: "createdDay, siteId, createdTs, issueId",
  site_contacts: "siteId",
  sites: "siteId",
  checks: "day, siteId, checkId",
  checks_owed: "day, siteId",
};

// Small enough that a month's query reads few groups at 1,000 Sites.
export const ROW_GROUP_SIZE = 16_384;
