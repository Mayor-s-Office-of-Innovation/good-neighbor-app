# Policy authoring

System → Categories and rules (`/policies`) is restricted to Compliance
supervisors. Every API handler enforces the role; navigation is not the authority
boundary. Only publication and rollback change the running policy.

The editor defaults off. For local testing, set `POLICY_EDITOR_ENABLED=true`
in `.env.local` and restart the local API. In deployed dev, enable
`enable_policy_editor` through Terraform to turn on the API and its WAF body-size
exceptions together. Production inherits the module default and keeps the editor
off. When disabled, the session omits `managePolicies`, the admin route redirects
to Sites, and the policy API returns 404.

## Draft workflow

The editor opens on the read-only live rubric. Select **Draft** to open the
shared draft. If there is no draft, select **Start new draft** to create it.
**Draft rubric** shows the next release number. Release numbers keep increasing
after a rollback. Autosaves preserve the displayed number. The four draft screens
are **Edit**, **Check translations**, **Validate draft**, and **Publish**.

Edits autosave after a short pause. **Done** returns from a category or rule
form to its table. Cancel and the editor's Back control can discard changes
since the last accepted save. **Restore from saved version** discards local
edits and pending suggestions after confirmation and reloads the shared draft.
**Delete draft** removes the shared draft for all supervisors after confirmation
and returns to the live rubric. The live release and history are preserved.

Every editable field has an independent, keyboard-operable information button
using the existing `circle-info` icon. It toggles a plain-language explanation
below the label and above the control. Explanations describe the field's purpose,
its effect on staff advice, and relevant pitfalls; opening help never changes the
draft. The same pattern covers translations and scenario testing.

Each autosave checks the expected shared draft revision. The draft may
contain incomplete policy text. Invalid numeric input or a malformed document
cannot be saved. When a save conflicts, the editor retains local work until the
supervisor restores the latest saved version.

The editor supports category details and rule conditions and actions. IDs are
generated; weighting is inherited; questions have independent IDs and explicit
Yes/No branches. Existing agency/contact and 311 presets reduce retyping.
Integration code validation checks
format and the two supported classifier commands, not the City's live service
directory. Contacts and policy wording still require supervisor review.

The current authoring grammar supports one boolean question per rule, matching
the supplied policy. Arbitrary executable expressions and unsupported action or
classifier types are not authorable. A shared question's wording changes every
rule referencing that question. A new question is used when meaning differs.

Category renames add the old name to aliases when saving. Changed source text
clears unchanged stale translations, while newly supplied translations are
retained. Categories, questions, task instructions, button wording, supporting
guidance, and agency names use stable translation keys. Recognition-only prompt
fields remain English. The admin console remains English by design.

Once the draft differs from live, **Check translations** saves pending edits
and shows changed text and translations, grouped by category and response rule.
The editor reuses exact catalog matches and requests suggestions only for the
remaining changed text. Use **Update translations** to retry, or enter missing
translations manually. Suggestions stay out of the draft until you select
**Confirm translations**. An edit that does not affect translatable text shows
an empty review. The local API uses the same analyzer configuration as the
translation worker.

Validation reports actionable paths and example scenarios, with links to the
affected category/rule. It checks all severities 1–5, boolean combinations, all
weekdays, and the boundaries of every time window. Outcomes cannot change inside
a partition, so these checks cover the entire minute-based weekly decision space.
Each scenario must match exactly one rule. If two rules match, validation names
both so supervisors can narrow the severity ranges, schedules, or answers to a
shared question. Every rule must match a scenario. The UI also provides an
unanswered question preview, before/after scenario outcomes, working examples,
semantic rule and category changes, and a bounded coverage table.

Schedules use `America/Los_Angeles`. End times include the entire end minute.
An overnight weekday filter applies to the observation's local weekday, preserving
the existing evaluator semantics. DST-repeat instants use the same local rule;
the publication checks cover the local minute even when it is absent on one
particular spring-transition date.
Scenario previews interpret the date and time in the device's time zone. The
picker rejects nonexistent local times and asks which occurrence to use when
the same local time occurs twice.

## Prepared releases and operational limits

Selecting **Check translations** finishes saving pending edits, reuses exact
catalog matches, and requests suggestions for untranslated or changed text. The
map shows the changed English source or translations in context. **Confirm translations**
saves the reviewed values and starts validation. Once the saved revision passes,
select **Get ready to publish**, enter a change reason, and select **Publish to
app**. The server requires the same validated revision and live baseline. If
activation fails after preparation, retrying uses the same immutable release.

Packages store the structured document, document digest, compiled guidance
catalog, and activation prerequisites. Validation checks the full package size
and reserves space for the change reason. The compiled catalog and analyzer-base
metadata are frozen at preparation. Downloads preserve any legacy CSVs and
generate CSVs for newer releases from their frozen document. JSON is the full
backup and import format. CSV loses stable category identity, aliases,
translations, and exception relationships; it is a compatibility export, not a
replacement for the structured document. Leading spreadsheet formula characters
are escaped in CSV exports only. Import accepts the exact current headers and
returns a preview; it never persists automatically.

The app backend can publish the recognition artifact at the deterministic
analyzer version `release-<UUID>`. It uses the analyzer publisher credential
to fetch the prepared release's exact base rubric and publish the mapped JSON
artifact. It verifies the stored artifact digest, base, release provenance, and
category contract before recording the verified binding. Retrying the same
release after a failed local write uses the same analyzer version and content.

Enter a change reason and select **Publish to app** in the draft workflow. The
server verifies the analyzer artifact before atomically switching the active
pointer. Select **Roll back** beside a previously live release, or **Restore
bundled policy**, to switch the pointer back. New checks use the selected pair.
Existing checks use their pinned analyzer rubric, guidance catalog, and policy
translations. Disabling the editor flag removes the controls and API access
while the selected release continues to serve checks.

An unchanged shared draft follows the live release. If a different draft is
already saved, activation preserves it. Review any edits you want to keep before
replacing a stale draft. Select **Start from live policy** to replace it with the
current release, then reapply those edits. This action
checks both the draft revision and the active release revision before writing.

Before using Publish in dev, provision the analyzer's dedicated stage
publisher key in the app-created `<prefix>-analyzer-publisher-api-key` Secrets
Manager secret. Terraform manages the container, and operations supplies its
value out of band. For local testing, use `ANALYZER_PUBLISHER_API_KEY` in the
ignored `.env.local`. Analysis and translation continue to use the existing
analysis credential.

Bounds: 50 categories, 100 questions, 250 rules, 8 distinct questions per category,
and 50,000 decision scenarios per document. Requests/items are capped at 280,000
UTF-8 JSON bytes, below DynamoDB's 400 KB item limit. Text fields have an 8,000
character limit. Excess complexity blocks validation. The coverage response is
limited to 1,000 displayed scenarios; checks and rule witnesses cover all supported
scenarios.

Use **Releases** beside **Live** and **Draft** to see the current version, past
releases, and packages awaiting activation. **View release** opens the frozen
rubric for inspection. To restore a previously live release or the bundled
rubric, choose **Make this version live**, then confirm the version. The change
applies to new checks immediately. The confirmation warns if there are saved
draft edits to carry forward. Use **Load older releases** to page through the
history.

On a revision conflict, copy any edits you want to keep before selecting
**Restore from saved version**. Reapply the edits to the latest shared draft.

## Storage and routes

The existing single table stores `POLICY_EDITOR / DRAFT`,
`POLICY_EDITOR / RELEASE#<UUID>`, and `POLICY_EDITOR / PUBLICATION#<UUID>`.
The publication record stores the analyzer reference and artifact digest, base
rubric, source document digest, and policy version. A lookup by
`policy-<UUID>` joins it to the immutable prepared release for the compiled
catalog and reviewed translations. A prepared release alone does not resolve
as a verified publication. `ACTIVE` stores the active release and pointer
revision. `ACTIVATION#<revision>` records each change and `LIVE#<UUID>` records
rollback eligibility. Those records are written atomically.

| Method | Path | Purpose |
| --- | --- | --- |
| GET / PUT / DELETE | `/admin/v1/policy/draft` | Read, conditionally save, or conditionally delete the shared draft |
| POST | `/admin/v1/policy/draft/start` | Create or open the shared draft |
| POST | `/admin/v1/policy/draft/review-translations` | Mark all four locales reviewed for this saved revision |
| POST | `/admin/v1/policy/draft/reset` | Replace a stale draft with the live release at the expected revisions |
| POST | `/admin/v1/policy/validate` | Validate and review submitted content |
| POST | `/admin/v1/policy/translations` | Suggest translations for a batch of missing policy text |
| POST | `/admin/v1/policy/preview` | Evaluate a scenario without side effects |
| POST | `/admin/v1/policy/import` | Preview two CSV sources |
| GET / POST | `/admin/v1/policy/releases` | List / prepare immutable releases |
| GET | `/admin/v1/policy/releases/{releaseId}` | Read package and CSV exports |
| POST | `/admin/v1/policy/publish` | Verify and activate a prepared release at the expected pointer revision |
| POST | `/admin/v1/policy/rollback` | Activate a previously live release or the bundled policy at the expected pointer revision |

## Maintaining the initial recognition source

When updating the reviewed `backend/src/analysis/guidance/sources/GNP-categories-v3.csv`,
run `npm run policy:categories -w backend` to regenerate the bundled source.
The consistency test detects drift. If the recognition source filename changes,
update the generator and its consistency test together. Action rules always seed
from `activeCatalog()` rather than a separate uploaded snapshot. Current source
conflicts are not corrected by the authoring feature.

Verification: `npm run typecheck`, `npm run lint -w backend`,
`npm run test -w backend`, `npm run test:admin`, `npm run i18n:check -w frontend`,
`npm run build:admin`, and
`npx playwright test -c e2e/system-status.config.js policy-editor.spec.js`.
Browser tests mock the API and exercise draft editing, save/preview/validation,
role exclusion, keyboard focus, and automated accessibility checks. Backend tests
cover the conditional writes and release transactions without live AWS calls.
