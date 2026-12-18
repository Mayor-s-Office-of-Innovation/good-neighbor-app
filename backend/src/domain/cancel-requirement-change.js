import { randomUUID } from "node:crypto";
import { complianceTermsExpiryGsi } from "../handlers/keys.js";
import {
  activeCompliancePeriod,
  projectSiteCompliance,
} from "../lib/site-compliance.js";
import { addDays } from "../lib/pacific-dates.js";
import { cancelFuture } from "./requirement-schedule.js";

/** @typedef {Record<string,any>} Row */

/**
 * Undo only a replacement that has not started. The original row owns its
 * pre-change boundary, even if the pending change was edited several times.
 * @param {string} TableName
 * @param {Row} site
 * @param {Row[]} periods
 * @param {string} expected
 * @param {string} today
 * @param {string} now
 * @param {string} actor
 * @returns {import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"] | null}
 */
export function cancelChangeWrites(
  TableName,
  site,
  periods,
  expected,
  today,
  now,
  actor,
) {
  const active = activeCompliancePeriod(periods, today);
  const future = periods.filter(
    (p) => p.status !== "cancelled" && !p.endedAt && p.effectiveStart > today,
  );
  const change = future.find((p) => p.termsVersionId === expected);
  if (
    !expected ||
    !active ||
    !change ||
    site.latestComplianceTermsVersionId !== expected ||
    change.replaces !== active.termsVersionId ||
    active.expiresOnExclusive !== change.effectiveStart ||
    typeof active.originalExpiryExclusive !== "string" ||
    future.some((p) => p !== change && p.scheduleVersionId !== expected)
  )
    return null;

  const limit = active.originalExpiryExclusive;
  if (limit && limit <= today) return null;
  const { pk, siteId } = change;
  const version = active.scheduleVersionId ?? active.termsVersionId;
  const restored = { ...active };
  delete restored.originalExpiryExclusive;
  delete restored.periodEnd;
  delete restored.expiresOnExclusive;
  if (limit)
    Object.assign(restored, {
      expiresOnExclusive: limit,
      periodEnd: addDays(limit, -1),
      ...complianceTermsExpiryGsi(siteId, limit, active.termsVersionId),
    });
  // An edit made during a dated change can have displaced its scheduled return.
  const previousReturn =
    active.resume &&
    periods.find(
      (p) =>
        p.scheduleVersionId === active.termsVersionId &&
        p.effectiveStart === limit &&
        p.status === "cancelled",
    );
  if (active.resume && !previousReturn) return null;
  const letters = site.complianceLetters;
  const history = [letters?.current, ...(letters?.past ?? [])].filter(Boolean);
  const current = history.find((l) => l.termsVersionId === version) ?? null;
  // A replacement can supersede an in-flight letter before it reaches history.
  // Only restore a missing letter when the original inputs are still available.
  const original = periods.find((p) => p.termsVersionId === version);
  const recovery = !current && original?.letterInputs ? randomUUID() : "";
  const past = history.filter(
    (l) => l !== current && l.termsVersionId !== expected,
  );
  const { compliance } = projectSiteCompliance(site, [restored], today);
  const auditId = randomUUID();
  return [
    ...cancelFuture(TableName, future, now),
    ...(recovery && original
      ? [
          {
            Put: {
              TableName,
              Item: {
                pk,
                sk: `LETTER_JOB#${now}#${recovery}`,
                type: "complianceLetterGenerationJob",
                entityType: "COMPLIANCE_LETTER_OUTBOX",
                siteId,
                letterJobId: recovery,
                termsVersionId: version,
                termsSk: original.sk,
                status: "pending",
                createdAt: now,
                createdBy: actor,
              },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
        ]
      : []),
    ...(previousReturn
      ? [
          {
            Put: {
              TableName,
              Item: {
                ...previousReturn,
                status: "scheduled",
                updatedAt: now,
                ...(previousReturn.expiresOnExclusive
                  ? complianceTermsExpiryGsi(
                      siteId,
                      previousReturn.expiresOnExclusive,
                      previousReturn.termsVersionId,
                    )
                  : {}),
              },
              ConditionExpression: "#s = :cancelled",
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: { ":cancelled": "cancelled" },
            },
          },
        ]
      : []),
    {
      Put: {
        TableName,
        Item: { ...restored, updatedAt: now },
        ConditionExpression:
          "expiresOnExclusive = :start AND originalExpiryExclusive = :limit AND attribute_not_exists(endedAt) AND (attribute_not_exists(#s) OR #s <> :cancelled)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":start": change.effectiveStart,
          ":limit": limit,
          ":cancelled": "cancelled",
        },
      },
    },
    {
      Update: {
        TableName,
        Key: { pk, sk: "#META" },
        UpdateExpression:
          "SET latestComplianceTermsVersionId = :version, complianceTermsUpdatedAt = :now, updatedAt = :now, compliance = :compliance, complianceLetters = :letters, letterState = :state" +
          (recovery ? ", letterJobId = :job" : " REMOVE letterJobId"),
        ConditionExpression:
          "latestComplianceTermsVersionId = :expected AND (attribute_not_exists(#s) OR #s <> :inactive) AND " +
          (letters
            ? "complianceLetters = :observed"
            : "attribute_not_exists(complianceLetters)"),
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":expected": expected,
          ":inactive": "inactive",
          ":version": version,
          ":now": now,
          ":compliance": compliance,
          ":letters": { current, past },
          ":state": current ? "generated" : recovery ? "draft_pending" : "none",
          ...(recovery ? { ":job": recovery } : {}),
          ...(letters ? { ":observed": letters } : {}),
        },
      },
    },
    {
      Put: {
        TableName,
        Item: {
          pk,
          sk: `AUDIT#${now}#${auditId}`,
          type: "siteAuditEvent",
          eventType: "compliance_change_cancelled",
          siteId,
          termsVersionId: expected,
          restoredVersionId: active.termsVersionId,
          createdAt: now,
          actor,
        },
      },
    },
  ];
}
