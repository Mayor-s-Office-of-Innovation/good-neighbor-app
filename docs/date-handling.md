# Date and time contracts

Store instants as UTC ISO strings with an explicit `Z`. Use
`America/Los_Angeles` for San Francisco calendar days and user-facing times.
Calendar dates such as compliance period boundaries remain `YYYY-MM-DD` day
keys, rather than being interpreted as UTC-midnight events.

The backend calendar helpers live in `backend/src/lib/pacific-dates.js`.
Frontend and admin displays use `frontend/src/i18n/dates.js`, which also
localizes names and applies the product's 12-hour clock convention. Reports
use a Pacific day even before the server response arrives.

## The 311 HUB

`backend/src/integrations/sf311-dates.js` owns the HUB boundary. Outgoing
`SourceAgencyReceiveDate` and `EffectiveDate` values use Pacific wall time in
`YYYY-MM-DD HH:mm:ss` form. The formatter resolves PST or PDT for the event's
instant; it does not depend on the Lambda process timezone.

Incoming HUB values with an explicit offset or `Z` retain that instant.
Timezone-free HUB date/time values are interpreted as Pacific wall time,
consistent with 311's request for PST/PDT dates. The parser reads ISO-shaped
values with any fractional precision and the US `M/D/YYYY h:mm:ss AM` shape;
a date with no time stays undated. An invalid date, a skipped
spring-forward time, or a repeated fall-back time without an offset does not
identify a unique occurrence and is left undated. Normalization tries the next
available HUB timestamp. Internal task timestamps used as a final fallback
must remain explicit ISO instants.

The HUBWEB single-request lookup has a display-specific exception. It appends
`+00:00` to Pacific clock readings, including our own echoed filing times.
`lookupWallTime` removes that suffix before the normal HUB parser runs.
Other offsets and `Z` retain their instant. Reconciliation compares the original
evidence before this display conversion.

Tickets filed by the old UTC formatter echo a `SourceAgencyReceiveDate` in UTC
wall time. The ticket detail reads that value as UTC only when it lands within
two minutes of a time the task recorded for its own 311 send and the Pacific
reading does not; otherwise it is Pacific. Dates on notes sent by the old
formatter have no recorded send time to compare and display as Pacific.

Note reconciliation compares the feed against the saved payload's clock value.
An offset-bearing feed value matches when either its Pacific or its UTC clock
reads the saved text, so payloads created by the old UTC formatter still
reconcile. Existing saved payloads remain immutable. A code update cannot repair historical City records or already
saved note payloads. Inspect their delivery state and coordinate any correction
with 311; reconcile uncertain delivery before a resend.

## Client event timestamps

`backend/src/lib/instants.js` validates capture times (check artifacts and
task-update media), care-log event times, and check start/finish times.
Supplied values must be real ISO calendar timestamps with seconds and an
explicit offset or `Z`; fractional seconds are kept to milliseconds. Values
normalize to UTC. Date-only strings, timezone-free strings, impossible dates,
blank strings, and null are rejected. An omitted optional field falls back to
server time for older clients.

The permitted future clock lead is five minutes, matching capture guidance.
A valid time further ahead is stored as the server receipt time, not rejected:
the device resends its saved time on every retry, so a rejection would keep a
phone with a fast clock from ever syncing. There is no maximum age for an
otherwise valid event timestamp: offline work may arrive later.

An assessment's `reportedAt` is analyzer output relayed by the client. A value
that is missing or not a valid instant is stored as receipt time, so the
assessment is never lost to a timestamp the client cannot correct. Upload leases, authentication, and other
retention limits still apply independently.

## Care work recorded offline

The durable care queue sends its original `createdAt` when constructing a new
payload. Editing a failed draft preserves that event time, and an uncertain
delivery reuses the exact saved payload. Older queued payloads without a date
continue to use server time.

Care rows use `createdAt` for the event time and timeline index, and
`receivedAt` for server acceptance time. The request fingerprint includes a
supplied, normalized event timestamp so a replay cannot change the date.
Existing rows retain their original values; no historical capture time is
inferred from a receipt timestamp.

## Checks recorded offline

Checks send their original local `startedAt` and the `submittedAt` saved when
the user taps Done as `completedAt`. Retries retain those event times. Headers
store server acceptance as `receivedAt` and scorecard processing as `synthesizedAt`.
Older clients that omit event times keep the server-time fallback. `startedAtSource`
records whether a new header's start came from the client or server. A finish earlier
than the start means the two times came from different clocks; the finish is
stored as the start time, a zero-length check, so the retry succeeds. This
includes legacy and older-client headers, whose upload-time start can be after
an offline finish: reports and capture guidance then credit the same day. A replay of an already
completed check succeeds whatever finish time it carries.
Historical header start times are not reconstructed.

Manager reports, Insights, and capture guidance credit a completed perimeter
check to the Pacific day it **started**, including runs finished or synced on
a later day. Check lists still display the labeled completion time, and daily
filters use the credited day. Completion determines whether a check earns credit. Guidance
includes only checks completed by the new capture's start instant. Its markers
remain indexed by completion date, with the original start stored alongside;
legacy markers read their start from the corresponding header using consistent
batch reads. If those reads stay throttled after three spaced attempts, the
affected checks are credited to their finish day for that request. This needs no new index or rewrite of existing markers. Previously
saved starting-title contexts remain unchanged when a draft resumes.
When a retained legacy header lacks a usable start, its completion time supplies
the fallback day, as in reporting; missing headers are not counted.

Insights records this counting change as rule version `2026-12-04`. Existing
published snapshots and exports retain their rule version and values until the
normal projection rebuild publishes a new snapshot.

## Intentional uses of UTC

Media quota days, the warning digest's completed UTC day, and the raw analytics
catalog's documented UTC partitions keep their existing contracts. Expiry and
retry durations measure elapsed time. These values should not receive a
blanket Pacific conversion. Insights and manager reporting use their explicit
Pacific calendar boundaries.
