import { addDays } from "../lib/pacific-dates.js";
import {
  activeCompliancePeriod,
  periodEndExclusive,
} from "../lib/site-compliance.js";
import { complianceTermsExpiryGsi } from "../handlers/keys.js";

/** @typedef {Record<string, any>} Term */

/** A later edit can replace the pending schedule, but never restore beyond the original end.
 * @param {Term[]} periods
 * @param {Term} request
 * @param {string} today
 * @param {string} start
 * @param {string} endExclusive
 * @param {string} latest
 */
export function planChange(
  periods,
  request,
  today,
  start,
  endExclusive,
  latest,
) {
  const active = activeCompliancePeriod(periods, today);
  const future = periods.filter(
    (p) => p.status !== "cancelled" && !p.endedAt && p.effectiveStart > today,
  );
  if (
    !active ||
    active.termsVersionId !== request.replaceVersionId ||
    latest !== request.expectedLatestVersionId ||
    !latest ||
    !periods.some(
      (p) => p.termsVersionId === latest && p.status !== "cancelled",
    ) ||
    future.some(
      (p) => p.termsVersionId !== latest && p.scheduleVersionId !== latest,
    )
  )
    return { error: "terms_write_conflict" };
  const limit = active.originalExpiryExclusive ?? periodEndExclusive(active);
  if (!start || start <= today || (limit && start > limit))
    return { error: "invalid_terms_range" };
  if (
    request.returnToPrevious === true &&
    (!endExclusive || (limit && endExclusive >= limit))
  )
    return { error: "invalid_return_range" };
  return {
    active,
    future,
    limit,
    resume: request.returnToPrevious === true ? endExclusive : "",
  };
}

/**
 * @param {Term} previous
 * @param {Term} replacement
 * @param {string} version
 * @param {string} start
 * @param {string} limit
 */
export function resumedTerm(previous, replacement, version, start, limit) {
  const {
    siteId,
    pk,
    createdAt,
    createdBy,
    termsVersionId,
    email,
    letterInputs,
  } = replacement;
  return {
    pk,
    sk: `COMPLIANCE_TERMS#${start}#${version}`,
    type: "complianceTerms",
    entityType: "COMPLIANCE_TERMS",
    siteId,
    termsVersionId: version,
    scheduleVersionId: termsVersionId,
    resumedFrom: previous.termsVersionId,
    reasons: previous.reasons ?? [],
    underEnhancedMonitoring:
      previous.underEnhancedMonitoring === true ||
      (previous.reasons ?? []).includes("6"),
    requiredChecksPerDay: previous.requiredChecksPerDay,
    effectiveStart: start,
    status: "scheduled",
    createdAt,
    createdBy,
    email,
    letterInputs,
    ...(limit
      ? {
          expiresOnExclusive: limit,
          periodEnd: addDays(limit, -1),
          ...complianceTermsExpiryGsi(siteId, limit, version),
        }
      : {}),
  };
}

/**
 * @param {string} TableName
 * @param {Term[]} future
 * @param {string} now
 */
export function cancelFuture(TableName, future, now) {
  return future.map((p) => ({
    Update: {
      TableName,
      Key: { pk: p.pk, sk: p.sk },
      UpdateExpression:
        "SET #status = :cancelled, updatedAt = :now REMOVE gsi3pk, gsi3sk",
      ConditionExpression:
        "attribute_exists(pk) AND attribute_not_exists(endedAt) AND #status <> :cancelled",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: { ":cancelled": "cancelled", ":now": now },
    },
  }));
}
