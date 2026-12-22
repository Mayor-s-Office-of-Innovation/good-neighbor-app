# System status reporting

The Compliance dashboard's sidebar link **System → System status** is restricted to
`compliance-supervisor` in both navigation and every reporting/media API handler.
All sites, including inactive sites and sites without a check requirement, are
included. The page refreshes on entry, when the tab becomes visible, and every
60 seconds while visible. Counts are operational observations, not uptime probes.

## 311 recovery

Open **System status → 311 Recovery** to review stored 311 failures. The view
loads on entry and manual refresh. Search by site, category, task or job ID,
service code, City SR number or source request ID. Expand a case for saved
references, the current task state, suggested checks and a history of affected
jobs. Original submissions load on request using the supervisor media endpoint.

The supervisor-only `GET /admin/v1/system-status/recovery` reads five directory
sites per page, including inactive sites. Each site query follows every page of
`SF311_JOB#` rows across all dates. A case groups one site's jobs for one task.
**Unresolved** includes failed, deferred, queued, running and unconfirmed work.
**Resolved** distinguishes a successful retry from a decision recorded in the app.
A later failure puts the task back in Unresolved and preserves prior outcomes.
A linked SR awaiting a closure decision remains unresolved. Search filters both
tabs. Job totals include archived attempts shown in case details.

Expand a case to see the original failure and subsequent attempts. Authorized
operators also see **Recovery decisions** for that site and task, including the
action, operator ID, decision time, affected jobs and recorded worker result.
The site's task status is independent of whether the recovery was resolved.

The full-read timestamp records when the browser finished all pages. Individual
reads are consistent but the directory can change during pagination. Missing
tasks remain visible. Ordinary pending jobs and inline failures without a saved
job are outside this view. A saved retry alone cannot establish queue membership
or City status. See the [311 runbook](sf311.md) before reconciliation.

### Following a retry

The visible inbox checks active recovery jobs in batches of up to 25 every
10 seconds. When a retry finishes, the dashboard rechecks the task and its
other jobs before moving the case to Resolved. A separate failure keeps the
case unresolved. Abandoned jobs no longer block recovery. Use refresh for newly reported cases.
On a read failure, the last known status stays visible with a warning.

| Row status | Persisted evidence |
| --- | --- |
| Awaiting recovery | A failed or retrying job without an active dashboard retry. |
| Retry queued | The new recovery job was committed. Dispatch alone does not confirm delivery. |
| Retrying | The worker reserved its attempt and has no terminal result yet. |
| Resolved by retry | The worker completed with a submitted result for the approved target. Expand the row for the specific outcome, SR and result time in Pacific time. |
| Resolved in the app | A verified local decision finished the affected jobs without another City request. |
| Needs investigation | A job has waited 30 minutes for a reservation or 6 minutes since reservation. Check worker logs and the dead-letter queue. Polling continues because a late result may still arrive. |
| Retry failed | The worker recorded a failure. Review the reason before choosing another action. An unconfirmed send requires City verification. |
| Outcome unavailable | A completed job lacks matching evidence. Check the underlying records before taking action. |

### Review and confirm a decision

Reading the inbox requires supervisor access. Decisions and decision history
also require the `sf311-recovery` group and an authenticated subject. Deploy
the updated worker and API before granting either environment's recovery
group to approved supervisors. Terraform creates the group without members.
The loopback debug supervisor includes both permissions.

1. Expand the case, inspect the original evidence and look up both open and
   closed City records by SR, source request ID, time, location and category.
   A missing feed entry or address match alone cannot establish absence.
2. Choose **Recover** in the case header. If it is absent, expand the case for the reason. The server checks current task, job, lease and filing
   evidence. A busy case must be refreshed later. Mixed, manual, simulated
   or uncertain recovery attempts may have no available actions. Close the dialog
   to leave a case unresolved. Closing records no decision and existing retries
   can continue.
3. Choose the action supported by the evidence. Review the target and effect, then confirm once.
   The app checks the current version before applying the decision. A changed case blocks the write. If the response is lost, check
   **Recovery decisions** in the case details and refresh the list before taking another action.
4. Verify any queued operation separately against job checkpoints and the City.
   History shows the decision and the latest recorded worker outcome separately. Investigate
   `recovery_unconfirmed` with 311 before any further attempt.
   If the final delivery fails before reservation, the worker attempts to
   record `recovery_exhausted` and still allows dead-lettering. Check the
   queue and correct the preflight failure before considering another action.

| Decision | When to use it |
| --- | --- |
| Retire | Confirmed absent and completed or deleted. A rejected open test filing can also be retired only for site IDs explicitly listed in the app module’s `sf311_test_site_ids` (empty by default). Future silent filing is suppressed for that task. |
| Link | If the classifier selected multiple service codes, link only when exactly one pending ticket was recorded and the checkpoints agree. HUB must return a unique match for the SR, original source request ID, recorded service code and both Good Neighbor agency fields. Linking does not file the remaining codes. If the record is missing or ambiguous, contact 311. Completed or deleted tasks need a separate closure review. |
| Retry filing | The issue is active and the original creation was explicitly rejected. Pending creations and multi-code classifications cannot be retried through recovery. Reuses the original service code and source ID. Original photos may be sent. |
| Check photo delivery | A photo submission is pending. Check the original attachment against HUB without resending it. An inconclusive lookup leaves the case unresolved. |
| Retry photo | One photo failed on an active SR and you verified it is missing. Only that photo is eligible. |
| Resolve or cancel | An agency-owned SR is verified open and the issue was completed (reason 1) or deleted (reason 3). |
| Record already closed | The City confirms the SR is closed. Preserves earlier attachment outcomes. |

The recovery POST endpoint supports supervisor-only `status` reads.
`options`, `preview`, `apply` and `history` require recovery permission. The confirmation button runs preview and apply automatically. Only apply writes. Queued actions require submission
and silent filing to be enabled for the task's creation date. The worker
reserves one attempt and checks the approved task snapshot before dispatch.
There is no note replay, bulk redrive, or deletion of SQS messages.

## Global silent filing control

System status has Status, Control and 311 Recovery tabs. Status retains the reporting views.
Control lets Compliance supervisors enable or disable silent 311 filing for all
Sites. The default is Enabled. Both changes require confirmation; disabling uses
a destructive confirmation. Changes use an optimistic revision to prevent stale
overwrites and record the authenticated supervisor on the control row.

Disabling stops background filing, attachments, reconciliation, closure, and
City help notes for silent tickets. Manual user-confirmed filings and their notes
are unaffected. Silent queue jobs are consumed without a City request. Re-enabling
starts a new workflow epoch: only silent workflows for tasks created after that
change are eligible. Old jobs, retries, and tickets never catch up. Previously
filed silent tickets may remain open in 311. A request already sent before the
change may finish; each subsequent City request rechecks the strongly consistent
control and fails closed if it cannot be read. The field app has no disclosure or
additional steps for this global control.

The setting is stored at `SYSTEM#CONTROLS` / `SILENT_311`. The supervisor-only
`GET` and `PUT /admin/v1/system-controls` endpoints work independently of reporting
projection readiness. A failed save retains the draft; a conflicting save asks the
supervisor to reload the current setting before trying again. The Control tab
is not automatically refreshed, so background reporting cannot discard edits.

## Definitions and sources

| View | Source and population | Window |
| --- | --- | --- |
| 311 recovery | Unresolved and resolved site/task groups, including archived jobs. Expand rows to inspect job IDs. | All retained dates, active recovery checks every 10 seconds |
| Network activity | Distinct sites with at least one registered check photo or description, divided by all sites | Since Pacific midnight |
| Analysis health | Final `analyzed` outcomes divided by `analyzed` plus `failed` outcomes for registered submissions; missing results are pending and excluded from the denominator | Submissions received since Pacific midnight |
| Submissions | One registered artifact per photo or description; server `receivedAt`, never client capture time | Since Pacific midnight |
| Checks | Perimeter check headers, grouped by current unfinished/completed status; single-problem reports excluded | Checks started since Pacific midnight |
| Issues | Positive analyzer concerns, once per check/artifact/condition identity, even after amendment, deletion or resolution | First generation since Pacific midnight |
| Actions | User task timeline events and proactive care logs; automatic duplicate-link events and copied/adopted actions excluded | Event time since Pacific midnight |
| Deletions | Immutable receipts written after an explicit card deletion or condition rejection; not automatic supersession | Rejection since Pacific midnight |
| Duplicates | First duplicate link per issue/task, preserving source and directly matched observation references | Detection since Pacific midnight |

Network thresholds are 75%/25%; analysis thresholds are 90%/75%. Comparisons use
unrounded ratios. Display percentages are truncated to one decimal so a displayed
value cannot cross a threshold that the underlying ratio has not met. A zero
denominator is gray, not green or red. Analysis pending counts appear separately.
Complaint artifacts and action-update photos do not become submissions or analysis
requests in this report. Updates still count as actions. Deleting a proactive care log removes its action
projection; delayed stream events cannot restore it. See [care log deletion](../care-log-delete-ramifications.md).

Hourly sparklines use elapsed hours from Pacific midnight (23 or 25 buckets on
DST-change days). Missing analysis samples are gaps, not 0% success. Analysis
charts share a 0–100 scale; submission charts share the largest site/hour count
in the current view. Both health indicators, site counts, and charts use data
since Pacific midnight. Indicator tooltips explain their thresholds.

## Storage and delivery

`STATUS_SITES / <siteId>` contains all site names and lifecycle states.
`STATUS#<siteId> / <ISO time>#<kind>#<identity>` contains reporting snapshots.
Snapshots have 30-day `expiresAt`; they are not an alternate media archive.
`SEEN#issues#<identity>` and `SEEN#duplicates#<identity>` in the same partition
are identifier-only deduplication guards, atomically written with the first event.
`SITE#<siteId> / ISSUE_DELETION#<checkId>:<artifactId>:<conditionId>` is the explicit rejection
journal. A `pending` record preserves attempt identity and `attemptedAt` before
calling the analyzer. Only a confirmed record with `deletedAt` becomes a reporting
event; confirmation uses the analyzer's rejection timestamp when supplied and is
written before local task cleanup. Retries reuse confirmed receipts. No new GSI
is needed. Task-backed card deletions instead commit app-owned confirmed receipts
(`deletionOrigin: app`, `deletedAt` at commit time) with every affected task in one
transaction. Each deleted condition contributes one deletion event; retaining the
analyzer evidence does not make these user-requested deletions automatic supersessions.

A 404 `unknown_condition` permits local task cleanup but does not prove when or
whether a rejection occurred. The upstream API has no rejection-history read
endpoint. If acceptance succeeded but its confirmation write failed, the pending
journal remains uncounted. Reconcile such attempts against the analyzer's stored
rejection records/logs using the analysis/condition identity; only confirm with
verified rejection evidence and its original timestamp, never retry time. Pending
attempts alone are not evidence of deletion. This is an explicit limitation of the
non-transactional upstream API.

The existing outbox DynamoDB Stream consumer also projects relevant site records.
This retains the existing two stream consumers rather than adding a third reader.
Projection writes do not match the source filter. Failures use the worker's
partial-batch response and retry mechanism. Check and site projections reject
older versions; immutable events and transactional guards make retries safe.
The view is eventually consistent with stream processing. Inspect the background
worker errors and DynamoDB stream iterator age if recently recorded events are
missing; do not interpret missing projection data as a healthy pipeline.

Overview reads include all directory/query pages, use bounded concurrency, and fail
instead of publishing partial totals on a read error. Analysis outcomes are read
from current source records, so a successful retry replaces its prior failure.
Submission/duplicate lists page through bounded queries and load as they enter the
viewport. Each entries request reads at most five DynamoDB pages, returns at most
30 matching entries, and preserves a continuation cursor when its budget is reached.
Frontend generation tokens discard obsolete entry responses and errors. Cached
thumbnail URLs are renewed within a minute of expiration without resetting pagination.
Media URLs are short-lived and only minted after supervisor authorization.
Deleted/expired media shows an unavailable message; counts remain intact. Duplicate
previews read the retained detection event, not a potentially changed current link,
and label subsequent human separation. Disabling detection does not erase history.

## Rollout

1. Deploy API, worker, frontend and stream-filter changes through the normal CI
   promotion pipeline. This does not enable duplicate detection.
2. Initialize the reporting directory from the existing table using the backend
   operational runtime and its deployment credentials:

   ```sh
   node backend/scripts/bootstrap-system-status.mjs
   node backend/scripts/bootstrap-system-status.mjs --apply
   ```

   The first command is a read-only dry run. The second populates the reporting
   records and marks `SYSTEM#STATUS / #META` ready only after a complete scan.
   Rerunning is safe. This is a data operation, not a Terraform apply.
3. Verify supervisor access and a manager's 403 response, then submit one photo and
   one description. Check counts, pending-to-terminal analysis, a check completion,
   an explicit deletion, and action history. When separately enabled, verify a
   duplicate pair and its subsequent separation.
4. The first complete reporting day starts at the next Pacific midnight. Legacy artifacts do
   not have a trustworthy server receipt timestamp, so the initializer deliberately
   does not substitute capture time. Before initialization the API returns 503
   rather than a misleading all-zero dashboard.

The local worker maintains the same projections with a loopback-only polling
bridge because DynamoDB Local does not emit Lambda stream events. It initializes
the local reporting directory automatically. It does not enable the duplicate
matcher. Tests can run without AWS or the local data stack:

```sh
npm run test -w backend -- src/domain/system-status.test.js src/handlers/system-status.test.js
npx playwright test -c e2e/system-status.config.js
```

The browser tests use intercepted fixture APIs and local Chrome, exercise role
visibility, navigation, lazy loading, preview dialogs and check pills, and run an
axe WCAG AA check at a narrow viewport. English copy is cataloged in all locales
using the established English fallback pending translation overlays.

## Data-integrity review

The agreed product definitions are the basis for these resolved implementation
findings. The [projection](../../backend/src/domain/system-status.js),
[reporting handlers](../../backend/src/handlers/system-status.js), and
[metric fixtures](../../backend/src/handlers/system-status.test.js) are the
primary sources for the figures; the source/population table above describes each
published row. Drilldowns are live reads with their own visible update timestamps,
so activity arriving between views can change a total.

| # | Finding | Dimension | Severity | Status |
| --- | --- | --- | --- | --- |
| 1 | Active-site or compliance-required-site denominators would overstate network participation. The directory includes inactive and non-required Sites. | Population integrity | High | Resolved |
| 2 | Pending analysis counted as failure, or failed attempts counted after recovery, would distort health. Reports read final outcomes and show pending separately. | Accuracy | High | Resolved |
| 3 | Current task state loses generated issues after edits/deletion and misses rejection before task creation. First-generation records and explicit rejection receipts preserve activity. Legacy analyzer concerns receive the capture UI's fallback identity. | Source integrity | High | Resolved |
| 4 | Stream retries, revisions and automatic duplicate-action adoption could inflate activity. Conditional writes, first-detection guards and exclusion of copied actions prevent this. | Accuracy | High | Resolved |
| 5 | Capture time and device timezone could move activity into the wrong day. Submission time is server receipt, with Pacific day boundaries. | Recency | High | Resolved |
| 6 | A new reporting installation or disabled duplicate matcher could appear to report trustworthy zeroes. Initialization gates and unavailable messages distinguish those states. | Headline fidelity | High | Resolved |
| 7 | Independently scaled percentage charts or filled-in missing samples could mislead. Analysis charts use 0–100; missing samples remain gaps; submission charts share one scale. Color indicators also have text labels and hourly charts expose their values to assistive technology. | Visual clarity | Medium | Resolved |

### Recovery review

| # | Finding | Dimension | Severity | Status |
| --- | --- | --- | --- | --- |
| 1 | The inbox can contain several jobs per task. Separate case and job counts tie back to the [grouping logic](../../backend/src/handlers/system-status.js) and expandable job history. | Population integrity | High | Verified with multi-page fixtures |
| 2 | Retry status alone cannot identify a dead-lettered message. The runbook explains queue and City uncertainty. [Recommendations](../../backend/src/domain/sf311-inbox.js) require verification. | Accuracy | High | Verified |
| 3 | Reading only part of the directory could undercount failures. The view withholds counts on error and shows when the full read finished. | Recency | Medium | Verified in [browser tests](../../e2e/status-tests/system-status.spec.js) |
| 4 | Completing an archived job could imply success. [Outcome checks](../../backend/src/domain/sf311-inbox.js) require a matching worker checkpoint and exclude superseded attempts. | Accuracy | High | Verified with handler and domain tests |
| 5 | A queued decision can precede delivery or fail. Per-case decision and worker states and last-known status warnings preserve visibility. | Recency | High | Verified with browser tests |
