# ADR 0016: Provider-wide Manager enrollment

## Status

Accepted (2026-10-13). Extends
[ADR 0015](./0015-device-bindings-and-manager-enrollment.md).

## December 2026 amendment

This amendment supersedes the transaction size limit and fixed Site list below.
Redemption creates the enrollment and initial Site session together. Online discovery
checks current ownership and exposes the Provider’s other active Sites on startup and
when the app returns to the foreground. Existing enrollments use the same path without
a migration. A live binding on the enrolled device is required.

First selection persists the additional binding with the original expiration and a
stable ID for that enrollment and Site. Conditional writes prevent replacing a revoked
or suspended binding. The original Site list protects older random binding IDs from
being recreated. Revocation of the enrollment root invalidates every derived session,
including those created after redemption. Grant history retains the count at redemption.
The device list and training checks use Device activity, including token refreshes.
A live sibling on that same enrollment can open a fresh session for a previously idle
Site or one that returned to the Provider. The replacement invalidates old sessions
and keeps the original expiration. Site credential resets still require re-enrollment.
Revocation closes the root before retiring all linked records in retryable batches.
First selection writes a separate record under the enrollment in the same transaction
as the binding. Reassignment leaves this record intact. New roots start with
`selectionIndexVersion: 1`. The deployment assignment-pointer migration uses its
existing scan to rebuild older selections from canonical Site bindings, then marks
each root once its selection records are complete. It reopens cleanup for revoked
roots with active later bindings. Until the marker exists, revocation still blocks
access and leaves cleanup pending for retry. Cleanup reads the original bindings,
the device pointers, and the enrollment's selections, then verifies ownership
against canonical records. It does not depend on a reporting directory.

## Original context

Some Provider Managers work across every Site operated by one Provider. Issuing
and redeeming a separate Site link is error-prone, while granting access from a
stale Site list could retain access after a Site changes Provider. Compliance
Managers may administer assigned Sites, but provider-wide authority crosses
those Site boundaries.

## Decision

- Compliance Managers and Compliance Supervisors may create, update, transfer,
  deactivate, reinstate, or enroll a Provider Manager. This provider-wide
  permission is independent of assigned Site administration.
- A provider enrollment link is valid for 24 hours and is single use. Its
  redemption resolves the Provider's active Sites at redemption time, not at
  issuance time.
- A membership may have only one unexpired provider link. Issuing another link
  returns a conflict until the first is cancelled or expires, preventing a
  concurrent request from emailing a link that replacement has invalidated.
- Redemption creates one independently selectable Site binding per active Site
  in a single DynamoDB transaction. It succeeds completely or writes nothing.
  Providers with more than 21 active Sites are rejected before issuance and at
  redemption; 21 Sites require 92 transaction operations, below DynamoDB's
  100-operation transaction limit.
- Every provider-derived binding records the Provider membership ID and
  generation. Authorization, refresh, binding discovery, and binding selection
  revalidate the membership and the Site's current Provider relationship. A
  Site that leaves the Provider therefore stops authorizing immediately.
- Deactivation advances the Provider membership generation, invalidating every
  derived binding. Reinstatement does not restore old bindings. Either compliance role
  may also revoke one provider enrollment, atomically revoking all of its Site
  binding projections.
- Enrollment history uses a directly addressable root for revocation. Admin
  display state is derived from live physical-device and canonical binding rows
  so other revocation paths cannot leave a device falsely shown as active.
- Enrollment and security emails identify the Provider and Site count but do
  not enumerate Site names.

## Consequences

Provider access follows current organizational ownership without copying
Provider authority into a long-lived static Site list. The fixed 21-Site limit
keeps redemption and enrollment revocation all-or-nothing. A larger Provider
will require a different design, such as generation invalidation plus durable
asynchronous reconciliation, before its links can be issued.
