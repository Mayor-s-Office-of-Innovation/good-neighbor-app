# Support chat

Get help opens from the top-right Settings menu as the full-screen `/help` route.
The Back arrow returns to the preceding screen (or Home on a direct load) and reopens Settings. It answers
independent questions using the reviewed FAQ v2, the supplied final Good Neighbor Policy, and a small public app guide.
No conversation is stored; leaving Help clears responses and aborts pending requests. The UI keeps at most ten
exchanges in memory and sends only the current question and selected language.
Canonical source entries are shown in English; model answers use the app locale.

## Content and grounding

`backend/src/support/faq.js` contains the 64 approved FAQ v2 entries, identified
by `FAQ-01` through `FAQ-64`, plus guidance on marking graffiti as “not an issue”
in `FAQ-65` through `FAQ-68`. Preserve these IDs when revising an entry; allocate
a new ID for a new question. `knowledge.js` adds reviewed, public-safe behavior
explanations. The Word source's checksum and code evidence are recorded in
`knowledge-provenance.json`; that internal provenance is not imported at runtime.

Help can explain “Mark as not an issue” at any site. Only participating sites
offer it for graffiti in photos. The team marks an item and the app will try
not to flag the same markings again. Use Settings → Site management →
Marked as not an issue to review items or choose “Start flagging this again.”

The product owner's clarifications govern this bundle: one photo or saved
description permits completion (three photos recommended); duplicate detection
is enabled in production; silent informational tickets are excluded from user
help; FAQ retention and data-use statements are approved. Do not confuse photos
per check with checks per day; site-specific daily requirements belong to the
compliance manager. The older architecture and duplicate handoff are stale on
these points and must not override the approved content.

When the provenance check fails, inspect the affected code and its tests, revise
the corresponding FAQ or guide if behavior changed, and update the SHA-256 after
review. Never import raw code, configuration, credentials, internal URLs, private
records, document comments or metadata into the model bundle. The bundle has a
55,000-character ceiling. Run `npm run support:check -w backend` after changes.

System instructions constrain scope and require citations. Server validation
rejects unknown IDs, absent citations, tool outputs, malformed JSON, truncation,
HTML, URLs and excessive answers. Validation cannot prove semantic grounding;
valid source IDs can still accompany unsupported claims. The evaluation and
human review below remain release gates.

`policy.js` contains full text from all 13 pages of
`Good_Neighbor_Policy_FINAL_08.19.2026.pdf`, with page footers removed and
stable `POLICY-01` through `POLICY-13` IDs. Citation titles name the policy,
page, and topics. The original PDF hash is in `knowledge-provenance.json`.
These are reference materials supplied at inference time, not model training.
The 55,000-character budget accommodates the complete policy without dropping
qualifications; this increases per-question input tokens. Review latency and cost
with the expanded bundle before production rollout.

Use policy text for policy requirements and the FAQ for app mechanics. Do not
infer app functionality from a policy requirement or determine an individual
site's compliance. Three checks daily are a best practice; mandatory documented
checks depend on the funding department's written requirements and thresholds.
Page 4 describes app documentation of community concerns as optional, whereas
page 8 requires it: answers must disclose this ambiguity and refer clarification
to the funding department. Other unresolved conflicts use the unknown fallback.

## Runtime and privacy

`POST /v1/support` uses the existing device authorizer and a dedicated Lambda.
The support role has no DynamoDB, S3, account, email or queue access, and can
read exactly one secret: the origin token (plus decrypt with that secret's own
KMS key). It can invoke one regional foundation model, inspect Bedrock
invocation logging, decrypt its encrypted environment and emit logs. There are
no model tools.

CloudFront injects a generated origin token held in Secrets Manager. The Lambda
environment holds only the secret's ARN and version id, never the token. On its
first request, each Lambda instance reads the token (3-second timeout, counted
against the 15-second support deadline) and keeps it for the instance's life.
Direct API calls without the header are rejected before inference. The token,
device authorization and request context never enter the prompt. The api
Lambda reads the same secret to trust CloudFront's viewer-IP header for
enrollment-code rate limits.

Before every inference, the service reads regional Bedrock invocation logging
configuration. If text logging is enabled, ambiguous, or unreadable, it fails
closed without sending the question. Do not enable regional text invocation
logging for this service. This check is not atomic with administrative changes:
coordinate logging changes with disabling support first.

Application logs contain only fixed markers, outcome, latency, token counts and
knowledge version. Exceptions and request/response bodies are never logged.
The existing API Gateway access logs contain request metadata, not bodies.
WAF sampled requests are disabled across the field-app ACL because managed-rule
sampling can otherwise retain support bodies. Keep any future WAF logging from
capturing support request data. The UI has no transcript analytics or persistence.

Limits: at least 20 UTF-16 code units after trimming surrounding whitespace and
at most 1,000 UTF-16 code units per question, 8 KiB decoded body, 400 model output
tokens, 1,500 answer characters, three sources, 15-second backend deadline and
20-second UI deadline. Requests contain no history. WAF limits the exact route
to approximately 30 requests per viewer IP per five minutes. API Gateway limits
support to 2 requests/second with burst 5; Lambda reserves 5 executions. Shared
site IPs share the WAF allowance. These limits bound traffic, not a hard dollar
budget. Model and network errors are not automatically retried; an authentication
rejection can refresh the existing app session and retry once before inference.

## Validation and release

1. Run unit tests, type checks, lint, `support:check`, translation checks, frontend
   build and Lambda bundling. Run `npm run test:support:ui` for the isolated
   browser/accessibility suite and the main `support.e2e.spec.js` with the local
   app harness. The isolated suite mocks all model responses.
2. Terraform defaults `enable_support_chat` to false. Enable it in the dev module
   through the normal CI plan/apply workflow. Confirm the configured regional
   model is available and allowed in that account; the initial candidate is
   `amazon.nova-lite-v1:0`. No production model-quality claim is implied by unit
   tests. Model access failures leave the email link available.
3. In the dev account, run `AWS_REGION=<region> SUPPORT_MODEL_ID=<model>
   node backend/scripts/evaluate-support.mjs --live`. It makes 90 synthetic
   requests across all five languages and prints only synthetic evaluations.
   Review every answer for factual support, appropriate refusals, clear language,
   preserved exceptions and no claims of actions. Test direct-origin rejection
   and WAF limiting in dev. Check observed latency and token usage.
4. Enable production only after that evaluation and normal release review. To
   disable answers, set `enable_support_chat = false` via CI. Help and the fixed
   email link remain available. Never apply Terraform from a developer laptop.

For local manual inference, explicitly set `SUPPORT_ENABLED=true`,
`SUPPORT_MODEL_ID`, `AWS_REGION`, and a nonempty `SUPPORT_ORIGIN_TOKEN` in the local
environment. The local harness injects that header; it does not disable the
privacy check. Tests never require AWS credentials or live inference.

For the local harness, set `SUPPORT_AWS_PROFILE` to an authenticated development
AWS profile. This selects real credentials only for support's Bedrock calls;
keep the dummy `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` values used by the
emulators, and do not set a global `AWS_PROFILE` for the harness. Restart the
backend after changing `.env.local`. Leave `SUPPORT_AWS_PROFILE` unset in Lambda
so it uses its isolated execution role.

## Monitoring

`SupportResponse` records outcome, latency and token counts. `SupportUnavailable`
counts failures without exposing their messages. `OriginTokenUnavailable` (in the
support and api Lambda logs) means a Lambda instance couldn't read the origin
secret; that instance retries after a minute. Meanwhile support answers 503, and
enrollment-code limits fall back to API Gateway's source IP, which is a
CloudFront edge address, so unrelated users can share a limit. CloudWatch aggregates input and
output tokens and alarms on repeated unavailability or Lambda throttles. Inspect
model permissions, regional logging configuration and quotas when unavailable;
do not enable transcript logging to troubleshoot. Review shared-IP false positives
before changing the rate limit. Email support remains the handoff for every failure.

## Origin token rotation

Terraform copies the origin token into CloudFront's origin header. The support
and api Lambdas read it from Secrets Manager and keep it for each instance's
life. Terraform also puts the secret's version id in both Lambdas' environment
(`SUPPORT_ORIGIN_TOKEN_VERSION`, `SHORT_CODE_ORIGIN_TOKEN_VERSION`), so a new
version changes their configuration and Lambda replaces every running instance.
Rotating only the Secrets Manager value, outside Terraform, would leave
CloudFront and the running Lambdas on the old token, so automatic standalone
secret rotation is not configured (`CKV2_AWS_57` exception). Rotate through the
CI Terraform deployment workflow:

1. Set both `enable_support_chat` and `enable_dashboard_support_chat` to false and deploy.
2. Request replacement of `module.app.aws_secretsmanager_secret_version.support_origin`
   in the CI plan/apply run. This generates a new token, updates CloudFront's
   header, and changes both Lambdas' version variable; `ignore_changes`
   otherwise intentionally keeps the existing token stable. Do not print or copy
   token values into logs, commands, or source files.
3. CloudFront takes several minutes to deploy the new header, while the Lambdas
   switch within seconds. Until CloudFront finishes, requests carry the old
   header: support answers 403 (it is disabled anyway), and enrollment-code
   limits briefly use edge addresses. Rotate at a quiet time. Wait for the
   distribution to show Deployed before step 4.
4. Restore the previous settings through CI. Verify an authorized request on
   each enabled frontend succeeds and a direct request without the origin header
   is rejected. If propagation
   fails, leave support disabled and complete the coordinated update.

Rotate immediately on suspected exposure, and include this secret in the regular
credential review. The dedicated encryption key has automatic KMS key rotation
and an explicit account-administration policy. Of the app's Lambda roles, only
support and api can read the secret.

## Signing dependency and local credentials

`@smithy/signature-v4` supplies AWS Signature Version 4 canonicalization and
request signing for direct Bedrock HTTPS calls. Native `fetch` and cryptographic
primitives do not implement that AWS protocol. Using AWS's maintained signer
avoids maintaining a custom signing implementation; hashing still uses Node's
native crypto. The package was already present transitively and is declared as
a direct dependency because support imports it directly.

The installed AWS SDK's `defaultProvider({ profile })` skips environment
credentials when an explicit profile is supplied. Support uses that option for
`SUPPORT_AWS_PROFILE`, leaving the emulator credentials unchanged. The offline
credential regression test uses temporary fake profile files and the actual SDK
provider and signer to verify this behavior, including when another global
`AWS_PROFILE` is present. Keep that regression check when updating the SDK.

## Resource tagging coverage

All tag-capable support resources use the seven CCSF tags through `var.tags`.
The installed AWS provider schema does not accept `tags` for
`aws_apigatewayv2_integration`, `aws_apigatewayv2_route`, `aws_lambda_permission`,
or `aws_cloudwatch_log_metric_filter`. Adding that argument would fail Terraform
validation. These child resources are associated with the tagged HTTP API,
support Lambda, or support log group; the metric alarms are separately tagged.
Record this provider limitation in resource-inventory reviews rather than
claiming those child objects are directly tagged. This documents technical
coverage, not a separate compliance approval.

## Compliance dashboard help

The authenticated dashboard opens a small chat dialog from **How can I help?**.
Each question stands on its own. The latest ten exchanges are kept in the page
session and cleared when the dashboard signs out or unloads. The chatbot cites
the dashboard FAQ and verified workflow descriptions, maintained in
[`dashboard-faq.js`](../../backend/src/support/dashboard-faq.js) and
[`dashboard-workflows.js`](../../backend/src/support/dashboard-workflows.js). Update the
relevant stable `DASH-*` or `WORKFLOW-*` entry when a dashboard workflow, metric or permission
changes. The field-app knowledge bundle stays independent.

`POST /admin/v1/support` uses the admin Cognito JWT authorizer, requires a
Compliance dashboard role in the Lambda, and shares the isolated model Lambda,
origin verification and logging checks described above. Each route has its own per-IP WAF allowance and API Gateway throttle. Both routes share the Lambda concurrency limit.
The model receives the question, locale, Pacific calendar date and curated
dashboard help sources. For data questions it can propose a structured plan for
counts of issues, perimeter checks, complaints, or proactive care logs, with a
reporting period and optional exact Site name. Issues and checks also support
allowlisted filters and breakdowns. Comparisons reuse one set of filters across
two periods and use counts only when both responses came from the same snapshot.
The chat and the reporting API validate the
plan independently. The browser resolves Site names and queries the existing
authenticated reporting APIs. Grouping runs in DuckDB over the filtered result
set and returns up to 12 groups plus the overall count. Model prompts contain no
dashboard records, and the model supplies neither SQL nor results. The System
status shortcut continues to require a Compliance supervisor. Responses show the
actual reporting period, snapshot time and coverage notes when applicable.

`enable_dashboard_support_chat` enables FAQ inference independently. It is
enabled in dev. The admin session reports the same flag to the dashboard;
when it is off, the chat offers available data shortcuts without a text composer.
Undated data questions use the dashboard reporting default; explicitly asking
for the latest available data selects the newest represented month.
Evaluate representative FAQ questions, ambiguous or unsupported
data scopes, both roles, all supported locales, and direct-origin rejection
before enabling production through CI. The data shortcuts use the existing
dashboard APIs independently of inference. For the local harness, use
`DASHBOARD_SUPPORT_ENABLED=true` alongside the model, region, origin and profile
settings above. The dashboard browser specs mock inference and reporting.
