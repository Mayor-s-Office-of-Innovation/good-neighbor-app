# ADR 0023: Structured policy authoring and prepared releases

- Status: Accepted
- Date: 2026-10-28

## Decision

Compliance supervisors author recognition categories and response rules together
in the admin console. The editor uses stable category, question, and rule IDs.
Question wording is independent of boolean answer semantics; category weighting
is authoritative and inherited by rules. Category renames retain their previous
names as aliases. Severity zero continues to mean no actionable concern.

Drafts are shared and revisioned using conditional DynamoDB writes. Incomplete
policy content can be saved. A release is an immutable snapshot with its author,
reason, source revision, and SHA-256 document digest. Preparing a release links
the saved, validated draft revision to its immutable release in the same
transaction. A retry can reuse that link until the draft is saved again.

Release validation uses the production evaluator across severity levels,
boolean answers, weekdays, and every schedule boundary. Schedules retain the
existing inclusive-minute, Pacific-local-day semantics, including overnight
windows. Every rule must win at least one scenario. Unexplained overlaps, gaps,
unreachable rules, invalid references, unsupported configurations, and missing
field-app translations prevent preparation. Explicit higher-priority exceptions
may overlap lower-priority rules only if every rule remains reachable.

## Activation boundary

Preparing a release freezes its content. Publishing verifies the immutable
analyzer artifact against the prepared recognition content and guidance category
contract. After verification the app stores the pairing and atomically updates
the active pointer and activation history. Rollback selects a previously live
pair or the bundled policy. Publishing and rollback require the policy editor
flag and supervisor authorization.

New checks pin the selected analyzer rubric and guidance catalog together at
creation. Workers request that rubric and reject responses reporting a different
version. Guidance and reviewed policy translations resolve against the pinned
release. Existing assessments and tasks retain their versions, including
when revised after rollback. Checks created before this binding was introduced
use bundled defaults when no version is already stored.

## Consequences

The analyzer retains exact published versions, so routine policy changes can
take effect without deploying either application. The app and analyzer still
deploy their runtime code independently. JSON packages preserve editor metadata
and translations. CSV remains a compatibility export. See
[the operations reference](../runbooks/policy-editor.md) for credential
provisioning, release review, and recovery.
