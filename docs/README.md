# Docs index

> **Start here.** This is the map of the repo's reference docs. Plans, tasks, and anything
> time-bound live in the **GitHub issue tracker**, not here — these docs are accurate,
> perpetually useful references. Decision records live in [adr/](./adr/). If you're an agent
> getting your bearings, read [AGENTS.md](../AGENTS.md) first.

## Core reference

- **[date-handling.md](./date-handling.md)** — UTC instants, Pacific calendar and
  display rules, HUB date formats, client clock validation, and offline event times.

- **[capture-media.md](./capture-media.md)** — perimeter photo storage lifetime, server thumbnails, stable rendering, recovery, and performance checks.

- **[today-load-requests.md](./today-load-requests.md)** — initial Today page request
  totals, asset/API sequence diagram, DynamoDB fanout, third-party calls and duplicate polling.
- **[architecture.md](./architecture.md)** — the built system: container view, async analyze
  flow, the guidance workflow (rule-driven tasks), single-table pointer, security boundaries,
  idempotency/offline posture.
- **[Good Neighbor provisioning API](./architecture.md#good-neighbor-provisioning-api)** — integration authentication, record lookup and creation, and invitation recovery.

- **[dynamodb-data-model.md](./dynamodb-data-model.md)** — the authoritative item shapes,
  keys, GSIs, access patterns, identity model, and metric definitions for the single-table
  store.
- **[dynamodb-sample-records.md](./dynamodb-sample-records.md)** — one check's records as
  JSON: header, artifact, analysis, assessment, condition, and task, with the keys that
  tie them together.
- **[perimeter-check-data-flow.md](./perimeter-check-data-flow.md)** — a worked end-to-end
  walkthrough of one perimeter check: user actions, the analyzer call and what we do with
  its response, the DynamoDB record at each write point (with realistic sample data), the
  UI gates, and the final records.
- **[ADR directory](./adr/)** — every significant decision and its "why" (numbered,
  immutable; superseded ADRs point forward). Start with
  [ADR 0001](./adr/0001-architecture-stack.md) → [ADR 0002](./adr/0002-datastore-dynamodb.md)
  for the stack + datastore story.
- **[ADR 0010](./adr/0010-device-token-auth.md)** — the device-token auth
  decision now wired into the API (amends the identity decision in
  [security-review.md](./security-review.md)).
- **[ADR 0012](./adr/0012-sharp-downscale.md)** — sharp downscale in the analyze
  worker (the 413 `input_too_large` fix) and its Lambda packaging choice.
- **[ADR 0013](./adr/0013-analytics-read-plane.md)** — the analytics read plane: scheduled
  DynamoDB PITR exports → entity-split Parquet in S3 → DuckDB (supersedes the Glue/Athena
  sketch in the data-model doc; Athena remains a future add-on over the same Parquet), plus
  the dedicated analytics-query Lambda, which now serves Insights in place of the admin
  Analytics page.
- **[ADR 0014](./adr/0014-remove-places-photo-roll.md)** — the perimeter check as a flat
  photo roll: no per-site places setup, completion at one live photo or one description (three photos recommended)
  (client-side rule), text as a full alternative to photos.
- **[ADR 0015](./adr/0015-compliance-admin-roles.md)** — Compliance manager and
  Compliance supervisor authorization, Cognito lifecycle safeguards, and the
  retirement of legacy setup-code contacts.
- **[ADR 0016](./adr/0016-provider-manager-enrollment.md)** — supervisor-only
  Provider Manager lifecycle and all-or-nothing enrollment across the Provider's
  active Sites.

- **[ADR 0017](adr/0017-independent-people-and-site-affiliations.md)** — stable people, independent affiliations, site assignments, provider transfers, and migration.

- **[ADR 0018](./adr/0018-provider-issued-site-invitations.md)** — Provider Manager invitations for named Site Managers and Site Team Members, with Site-scoped authority checks.

- **[ADR 0019](./adr/0019-home-screen-session-continuity.md)** — Home Screen cookie bootstrap, grouped Browser and Home Screen sessions, bookmark restoration, and cross-tab refresh coordination.
- **[ADR 0020](./adr/0020-retryable-refresh-recovery.md)** — durable refresh attempts and bounded encrypted recovery after interrupted rotation.

## Incident runbooks

Start with incident response. Each page has the same sections: when to use it,
how you would know, the first five minutes, steps, how to confirm it worked,
what it does not fix, who to tell, and the last drill.

- **[Incident response](./runbooks/incident-response.md)** — severity levels, where to look, and which runbook to use next.
- **[Rollback](./runbooks/rollback.md)** — put the pages back in minutes, or redeploy an older release in full.
- **[Terraform failure](./runbooks/terraform-failure.md)** — a deploy that stopped partway, a stuck state lock, a damaged state.
- **[Database restore](./runbooks/database-restore.md)** — make an earlier copy of the table, then repair from it or replace the live table.
- **[Bad build recovery](./runbooks/bad-build-recovery.md)** — phones stuck on a broken app, and the self-removing service worker.
- **[Runbook template](./runbooks/_template.md)** — the sections and rules for a new incident runbook.

## Operations

- **[Policy authoring](./runbooks/policy-editor.md)** — supervisor drafts, reachability validation, inactive release packages, and the coordinated activation boundary ([ADR 0023](./adr/0023-policy-authoring-and-prepared-releases.md)).
- **[Omni deployment permissions](./runbooks/deploy-cloudwatch-omni.md)** — external
  deployment-role permissions for SSO role discovery, the Omni stack and Dataset integration.

- **[Shared Site details](./runbooks/site-details.md)** — public contacts, assigned manager profiles, perimeter edits, migration, and propagation checks.

- **[Deployment quota permissions](./runbooks/deploy-service-quotas.md)** — repair externally owned deployment-role permissions for API Gateway quota reads.

- **[Support chat](./runbooks/support-chat.md)** — FAQ sources, isolated model access, privacy, evaluation and rollout.

- **[Alert delivery](./runbooks/observability.md)** — production responders, both regional SNS confirmations, isolated alarm-delivery drills, and diagnosis, plus the CloudWatch Omni scope and sign-in notes.
- **[Recovery drills](./runbooks/recovery.md)** — controlled DLQ diagnosis/redrive, isolated DynamoDB PITR restore, recovery limits, and cleanup.

- **[System status](./runbooks/system-status.md)** — supervisor dashboard metric definitions, reporting projections, initialization, and verification.

- **[People migration](./runbooks/people-migration.md)** — deployment gate, conflict recovery, and manual verification for historical contact links.
- **[Completion guidance migration](./runbooks/check-completion-guidance.md)** — atomic completion records, bounded capture-title counts, and historical backfill.
- **[dev-commands.md](./dev-commands.md)** — developer command reference (setup, CI checks,
  local harness).
- **[runbooks/](./runbooks/)** — operational runbooks (source of truth; the `~/dev/notes/`
  folder is plans + history, see AGENTS.md).
- **[Client analytics events](./runbooks/client-events.md)** — page views + device facts
  to PostHog without an SDK: events, allowlists, kill switches, CloudWatch markers.
- **[SES sender operations](./runbooks/ses.md)** — setup-code sender identity, DNS ownership,
  Terraform adoption, and sending-readiness checks.
- **[City SMTP relay operations](./runbooks/city-smtp.md)** — Proofpoint credentials,
  SES Mail Manager bootstrap, connectivity verification, rotation, and failure triage.

- **[Cognito admin access](./runbooks/cognito-admin.md)** — admin login, invitations, MFA,
  and deployment troubleshooting.
- **[Site Manager access recovery](./runbooks/manager-access.md)** — public recovery abuse,
  delivery-failure, and WAF alarm triage without exposing email addresses or grant secrets.
- **[Device revocation](./runbooks/device-revocation.md)** — individual, selected, and
  Site-wide credential invalidation, partial reconciliation, and recovery checks.
- **[Media safeguards](./runbooks/media-safeguards.md)** — upload validation, quota and
  rejection alarms, retention, and incident triage without inspecting private media.

- **[Duplicate detection](./runbooks/duplicate-detection.md)** — isolated matching, deployment order, reversible links, CloudWatch metrics, and media retention.

## Domain & policy reference

- **[duplicate-evaluation.md](duplicate-evaluation.md)** — local duplicate-detection
  experiment: replay dataset, baseline and model comparisons, and recall-focused metrics.
- **[duplicate-detection-handoff.md](duplicate-detection-handoff.md)** — user-requested
  cross-machine handoff: agreed scope, completed work, next user actions, and remaining plan.

- **[guidance-policy-changelog.md](./guidance-policy-changelog.md)** — policy operations log
  for the action/escalation rulebase (versions, update process). The workflow itself is
  described in [architecture.md](./architecture.md); the rule catalog lives in
  `backend/src/analysis/guidance/`.
- **[localization.md](./localization.md)** — how the five-language UI works: catalogs,
  `t()`, the language switch, date rules, translated rulebook/311 text, the i18n scripts,
  and the translation glossary.
- **[frontend-design-system.md](./frontend-design-system.md)** — living reference for
  building a screen to spec from the token/class system (`tokens.css` / `base.css` plus each
  component's `.css` are the source of truth).
- **[design-tokens.md](./design-tokens.md)** — the token values (light/dark) as a
  Figma ↔ code mapping: theme stack, swatches, button metrics, and the WCAG rules
  the palette encodes.
- **[design-system.html](../frontend/design-system.html)** — self-demonstrating visual
  reference (dev-only: `npm run dev:frontend` → http://127.0.0.1:5173/design-system.html).
  Renders every button state, all tokens with live values (light + dark), and the
  deliberate divergences from off-the-shelf Web Awesome — using the real `tokens.css` /
  `base.css` and component sheets, so it can't drift from the app.

- **[runbooks/sf311.md](./runbooks/sf311.md)** — dedicated 311 queue and alarms, safe diagnosis, metric definitions, legacy jobs and rollout/recovery.

## Process & security

- **[sdlc-level-2-checklist.md](./sdlc-level-2-checklist.md)** — the CCSF SDLC standard,
  Level 2, as a checklist.
- **[security-review.md](./security-review.md)** — the written security review: threat model,
  auth postures (demo deterrence-grade vs Option 3 real), hardening checklist, and the
  pre-launch TODOs.

## Where plans live

Implementation plans are **working documents, not living references** — they are not
tracked in this folder. A plan lives on the **GitHub issue tracker** (or an external
notes dir) while the work is underway; once the work is fully built and reviewed, the
plan is **deleted**: decisions get an ADR, durable facts are folded into the reference
docs above, and the rest is dropped. Historical plans are not kept up to date and don't
earn a place in the repo.

## ADRs — `adr/`

**A**rchitecture **D**ecision **R**ecords: short, numbered, immutable notes capturing a
significant architecture decision, its context, and the alternatives weighed — one file per
decision (`NNNN-title.md`). They're the durable "why" behind the current design. We **supersede,
never rewrite or delete**: a decision that changes gets a new ADR, and the old one's Status is
marked superseded with a pointer forward (see [ADR 0001](./adr/0001-architecture-stack.md) →
[ADR 0002](./adr/0002-datastore-dynamodb.md), the Postgres/Prisma → DynamoDB pivot).
