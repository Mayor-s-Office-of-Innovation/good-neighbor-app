# Site graffiti exceptions

The existing delete dialog accepts an optional site-wide exception on a photo
question or open task. All graffiti cards with a linked photo qualify for manual
flagging regardless of severity, safety flags or description. A combined save has no Undo delay. Ordinary deletion keeps
its previous behavior. The second screen shows the selected scope and the number
of linked cards in progress and history. A changed group requires a fresh review.

## Local comparison service

For a checkout alongside `street-conditions-analysis` with dependencies installed,
set `LOCAL_COMPARISON_AWS_PROFILE=default` in the ignored `.env.local` file.
Use a development profile with Bedrock access. Run `aws login --profile default`
when its session expires, then start `npm run dev`. The worker starts the sibling
comparison server on loopback port 4189 with a fresh temporary key. Local storage
credentials stay in the worker. The API and worker default to active locally.

Alternatively configure `EXCEPTION_BASE_URL` and `EXCEPTION_API_KEY` together.
When neither method is configured the local worker can reuse a configured
`DUPLICATE_ANALYZER_BASE_URL` and `DUPLICATE_ANALYZER_API_KEY` pair. The regular
photo analysis key cannot authorize comparisons. Without comparison credentials,
saving remains available but automatic matching leaves findings visible.
If the optional service fails to start, checks continue. Verify the sibling
checkout, installed packages and availability of port 4189, then restart the worker.

## Deployment and rollback

Deploy the analyzer comparison contract first. The app uses the existing
comparison credential and endpoint. A DynamoDB stream dispatches pending photo reviews to the encrypted
site-rules queue. Its dedicated Lambda runs up to four photos concurrently. Capacity at the comparison
service is shared. The Terraform app module input `exception_mode` controls rollout
through the normal CI promotion process. Both environments use `active`. Dev enables all sites. Production restricts access to the sites listed in `infra/environments/prod/terraform.tfvars`.
Set `exception_site_ids` in the environment to restrict creation, management and
matching to exact site IDs, for example `["site-a", "site-b"]`. Omitting the
list or setting it to `[]` enables all sites. Removing a site from the rollout
does not delete stored references or change published decisions.

| Mode | Creation | Matching | Existing references |
| --- | --- | --- | --- |
| off | Hidden | Disabled | Authorized management API remains available |
| manage | Disabled | Disabled | Settings, details and removal |
| shadow | Enabled with evaluation notice | Proposals only | Settings, details and removal |
| active | Enabled | Verified suppressions | Settings, details and removal |

Use **manage** to stop new matches and creation while keeping removal in the app.
Existing published decisions stay in place. Let in-flight workers drain. Do not
replay or regrade completed checks. Never enable active mode solely on the basis
of unit tests. Verify retention approval before real reference capture.

## Data and consistency

The API derives the site and actor from authentication. Actor labels are scoped
aliases of the authenticated device subject. A new device may have a different
alias. The combined action uses a read-only preview and a subsequent POST to
`/v1/exceptions` with a stable operation ID and a source version. The transaction
includes the active lookup, metadata, image item, original deletion receipts and
all affected task or question changes. A retry checks the saved fingerprint.
Conflicts never downgrade to deletion alone. No analyzer rejection is sent for
a combined save. Ordinary rejection is unchanged.

The site partition contains these records.

| Sort key prefix | Contents |
| --- | --- |
| EXCEPTION# | Creation, audit, status, version and counters |
| EXCEPTION_ACTIVE#Graffiti# | Chronological lookup for active candidates |
| EXCEPTION_IMAGE# | Oriented JPEG up to 320,000 bytes and a thumbnail |
| EXCEPTION_MATCH# | Immutable application per condition with model and policy versions |
| EXCEPTION_SHADOW# | Proposed matches excluded from published counts |
| EXCEPTION_ORIGINAL# | Original suppressed findings for revision checks |

The active image has no TTL. For boxed exceptions, saving prepares an encrypted crop in a separate
item. Removal deletes it. Older entries and oversized crops use on-demand cropping. Only markings fully inside
the crop qualify. The full reference supplies location context only. An invalid
crop never falls back to whole-photo matching. New, overlaid, ambiguous or mixed
findings stay actionable. No additional photo is stored. In Lambda the AWS
Encryption SDK encrypts both derivatives under the application KMS key with
site, exception, purpose and derivative bound in the context. Only loopback
DynamoDB outside Lambda permits synthetic unencrypted media. Active references
survive the 30-day check media lifetime. Removal atomically deletes the image
and active lookup and marks the metadata removed. No S3 reference copies,
cleanup queue or orphan recovery are needed. Historical match photos remain
ordinary check media. Backups, streams and raw exports follow their separate
retention schedules. The analytics entity allowlist excludes exception items.
After a database restore reconcile removals before enabling reference access.

## Matching and monitoring

Automatic matching remains limited to single-photo graffiti findings with a
stable ID, severity 1–3 and no safety warnings.
The initial analysis checks for active graffiti entries and publishes read-only
previews. Unrelated findings can enter duplicate matching immediately. The rule
worker compares groups of up to six eligible findings against all active graffiti
references in batches of three, with up to three requests in flight per photo.
Every HTTP attempt shares the [duplicate comparison gate](duplicate-detection.md#shared-comparison-pacing-and-throttling-recovery).
Dev and prod each allow five starts per second across both workers
for the same endpoint and table. The local default remains three. The 90-second photo budget includes pacing,
backoff and one retry per batch for throttling or transient gateway errors. The worker retries transaction conflicts up to three times while
rechecking the deadline. The shared stream allows two seconds per batch for
optional site rule delivery. After 120 seconds a check read or completion
releases unresolved findings, updates counts and requests translations.
Check for `site_rules_enqueue_failed`, queue age and the site-rules DLQ alarm
if this recurs.
Only retained findings enter guidance and duplicate matching. A positive
requires separate marking and fixed landmark evidence, high confidence and no material change. Publication
guards active versions and the analysis generation. A failed guard keeps the
ordinary result. The published concerns drive check summaries, duplicate matching,
questions, actions and filing. Grades are preserved.

Compare worker events `exception_verification` and `exception_verification_failed`
with analyzer `image_comparison` events for purpose `exception_verification`.
Inspect candidate volume, proposals, elapsed time, timeouts, failures, model
invocations and input/output tokens. Use provider pricing to calculate cost.
Do not log images, descriptions or explanations. Count actual applications from
match records, never from proposed matches. Review false suppressions, near misses,
altered artwork and site isolation with field staff before activation. Compare
single and independent reverse verification on labeled examples. Require a
measured latency and precision decision before expanding access.

## Local verification

Run `node backend/scripts/test-site-exceptions.mjs` with the repository's
DynamoDB Local runtime installed. It uses an isolated in-memory table and a
synthetic loopback image. Run the worker and deletion suites with `npm test`.
The synthetic tests exercise decision handling and atomicity. They do not measure
visual model accuracy, KMS permissions or live service latency.
