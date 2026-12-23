// Backfill and repair the program-staff assignment pointers
// (backend/src/lib/assignment-pointers.js). Every `SITE#<site>/ASSIGNED_USER#<user>`
// row should have a `PROGRAM#<program>/USER_SITE#<user>#<site>` pointer, and no
// pointer should outlive its assignment. Runs in the deploy workflow:
//   node backend/scripts/migrate-assignment-pointers.mjs          # report only
//   node backend/scripts/migrate-assignment-pointers.mjs --apply  # write fixes
// Safe to repeat. Prints counts only: no ids, names or contact details.

import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  ScanCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
  TransactGetCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { ddb } from "../src/db.js";
import { getDynamoTableName } from "../src/config.js";
import { assignmentPointerKey } from "../src/lib/assignment-pointers.js";
import {
  providerBindingId,
  providerSelectionPartition,
} from "../src/lib/provider-enrollment.js";

const MAX_ATTEMPTS = 5;

/** @param {{ pk: string, sk: string }} key */
const id = (key) => `${key.pk}|${key.sk}`;

/** @param {any} error */
function isConcurrentChange(error) {
  const reasons = error.CancellationReasons;
  return (
    error.name === "TransactionCanceledException" &&
    reasons?.some((/** @type {any} */ reason) =>
      ["ConditionalCheckFailed", "TransactionConflict"].includes(reason.Code),
    ) &&
    reasons.every((/** @type {any} */ reason) =>
      ["None", "ConditionalCheckFailed", "TransactionConflict"].includes(
        reason.Code,
      ),
    )
  );
}

/**
 * A scan only identifies candidates: even a consistent scan is not a snapshot.
 * Read each assignment/pointer pair atomically, including in verification mode.
 * Each repair checks the assignment again in the same transaction as the write.
 * @param {{ send: (command: any) => Promise<any> }} client
 * @param {string} tableName
 * @param {{ pk: string, sk: string }} key
 * @param {boolean} apply
 * @param {string} now
 * @returns {Promise<"missing" | "orphaned" | null>}
 */
async function reconcilePointer(client, tableName, key, apply, now) {
  // The keys identify the relationship even for historical pointers without
  // redundant programId/userId/siteId attributes.
  const programId = key.pk.slice("PROGRAM#".length);
  const [, userId, siteId] = key.sk.split("#");
  if (!programId || !userId || !siteId)
    throw new Error("invalid_assignment_pointer_key");
  const assignmentKey = { pk: `SITE#${siteId}`, sk: `ASSIGNED_USER#${userId}` };
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const { Responses } = await client.send(
        new TransactGetCommand({
          TransactItems: [
            {
              Get: {
                TableName: tableName,
                Key: assignmentKey,
                ProjectionExpression: "programId",
              },
            },
            {
              Get: {
                TableName: tableName,
                Key: key,
                ProjectionExpression: "pk",
              },
            },
          ],
        }),
      );
      const assigned = Responses[0].Item?.programId === programId;
      const exists = Boolean(Responses[1].Item);
      if (assigned === exists) return null;
      const mismatch = assigned ? "missing" : "orphaned";
      if (!apply) return mismatch;
      await client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: tableName,
                Key: assignmentKey,
                ConditionExpression: assigned
                  ? "programId = :program"
                  : "attribute_not_exists(programId) OR programId <> :program",
                ExpressionAttributeValues: { ":program": programId },
              },
            },
            assigned
              ? {
                  Put: {
                    TableName: tableName,
                    Item: {
                      ...key,
                      type: "programUserSitePointer",
                      programId,
                      userId,
                      siteId,
                      createdAt: now,
                    },
                    // Preserve a pointer created by a concurrent writer.
                    ConditionExpression: "attribute_not_exists(pk)",
                  },
                }
              : { Delete: { TableName: tableName, Key: key } },
          ],
        }),
      );
      return mismatch;
    } catch (error) {
      if (!isConcurrentChange(error) || attempt === MAX_ATTEMPTS - 1)
        throw error;
      // Re-read both records before retrying; the needed repair may have changed.
      await delay(10 * 2 ** attempt);
    }
  }
  throw new Error("assignment_pointer_retry_exhausted");
}

// The last selection write can succeed even if restoring the dashboard retry
// fails. Reconcile this independently on every pass, including verification.
// A scan can straddle completed cleanup, so confirm the binding is still active.
async function restoreCleanupRetry(
  client,
  TableName,
  root,
  sites,
  enrollmentId,
  apply,
  marker,
) {
  if (root.status !== "revoked" || root.cleanupPending === true) return false;
  for (const row of sites) {
    if (row.status !== "active") continue;
    const Key = { pk: row.pk, sk: row.sk };
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const { Item } = await client.send(
        new GetCommand({ TableName, Key, ConsistentRead: true }),
      );
      if (
        Item?.status !== "active" ||
        Item.providerEnrollmentId !== enrollmentId
      )
        break;
      if (!apply) return true;
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                ConditionCheck: {
                  TableName,
                  Key,
                  ConditionExpression:
                    "#s = :active AND providerEnrollmentId = :id",
                  ExpressionAttributeNames: { "#s": "status" },
                  ExpressionAttributeValues: {
                    ":active": "active",
                    ":id": enrollmentId,
                  },
                },
              },
              {
                Update: {
                  TableName,
                  Key: { pk: root.pk, sk: root.sk },
                  UpdateExpression: marker
                    ? marker.UpdateExpression + ", cleanupPending = :pending"
                    : "SET cleanupPending = :pending",
                  ConditionExpression:
                    (marker?.ConditionExpression ?? "enrollmentId = :id") +
                    " AND #s = :revoked",
                  ExpressionAttributeNames: { "#s": "status" },
                  ExpressionAttributeValues: {
                    ...marker?.ExpressionAttributeValues,
                    ":id": enrollmentId,
                    ":revoked": "revoked",
                    ":pending": true,
                  },
                },
              },
            ],
          }),
        );
        return true;
      } catch (error) {
        if (!isConcurrentChange(error) || attempt === MAX_ATTEMPTS - 1)
          throw error;
        await delay(10 * 2 ** attempt);
      }
    }
  }
  return false;
}

// Share the deployment scan with assignment repair. The canonical binding
// persists across transfers even when the physical-device pointer is lost.
// First selections made during the scan already write their index atomically.
async function backfillSelections(
  client,
  TableName,
  roots,
  bindings,
  indexed,
  apply,
) {
  let missingSelections = 0,
    unindexedEnrollments = 0,
    missingCleanupRetries = 0;
  for (const root of roots) {
    const enrollmentId = root.sk.slice("PROVIDER_MANAGER_ENROLLMENT#".length);
    const pk = providerSelectionPartition(enrollmentId);
    const sites = bindings.get(enrollmentId) ?? [];
    const missing = [];
    for (const row of sites) {
      const key = { pk, sk: row.pk };
      if (indexed.has(id(key))) continue;
      // A scan may see a newly committed binding after passing its index key.
      const { Item } = await client.send(
        new GetCommand({ TableName, Key: key, ConsistentRead: true }),
      );
      if (Item?.siteId !== row.pk.slice("SITE#".length)) missing.push(row);
    }
    missingSelections += missing.length;
    const legacy = root.selectionIndexVersion == null;
    if (legacy) unindexedEnrollments++;
    if (apply)
      for (const row of missing) {
        const siteId = row.pk.slice("SITE#".length);
        if (
          row.sk !==
          "DEVICE_BINDING#" + providerBindingId(enrollmentId, siteId)
        )
          throw new Error("invalid_provider_selection_key");
        await client.send(
          new PutCommand({
            TableName,
            Item: {
              pk,
              sk: row.pk,
              type: "providerEnrollmentSelection",
              siteId,
            },
            ConditionExpression: "attribute_not_exists(pk) OR siteId = :site",
            ExpressionAttributeValues: { ":site": siteId },
          }),
        );
      }
    // Publish a legacy marker with the retry only while a current binding
    // still needs cleanup. Otherwise leave the existing cleanup flag alone.
    const marker = legacy
      ? {
          TableName,
          Key: { pk: root.pk, sk: root.sk },
          UpdateExpression: "SET selectionIndexVersion = :version",
          ConditionExpression:
            "enrollmentId = :id AND (attribute_not_exists(selectionIndexVersion) OR selectionIndexVersion = :version)",
          ExpressionAttributeValues: { ":id": enrollmentId, ":version": 1 },
        }
      : undefined;
    if (
      await restoreCleanupRetry(
        client,
        TableName,
        root,
        sites,
        enrollmentId,
        apply,
        marker,
      )
    ) {
      missingCleanupRetries++;
    } else if (apply && marker) {
      await client.send(new UpdateCommand(marker));
    }
  }
  return { missingSelections, unindexedEnrollments, missingCleanupRetries };
}

/**
 * @param {{ apply?: boolean, client?: { send: (command: any) => Promise<any> }, now?: string }} [options]
 */
export async function migrateAssignmentPointers({
  apply = false,
  client = ddb,
  now = new Date().toISOString(),
} = {}) {
  const tableName = getDynamoTableName();
  /** @type {Array<Record<string, any> & { pk: string, sk: string }>} */
  const assignments = [];
  /** @type {Array<Record<string, any> & { pk: string, sk: string }>} */
  const pointers = [];
  const roots = [],
    bindings = new Map(),
    indexed = new Set();
  let cursor;
  do {
    const page = await client.send(
      new ScanCommand({
        TableName: tableName,
        ExclusiveStartKey: cursor,
        ConsistentRead: true,
        ProjectionExpression:
          "pk, sk, programId, userId, siteId, providerEnrollmentId, selectionIndexVersion, cleanupPending, #status",
        ExpressionAttributeNames: { "#status": "status" },
      }),
    );
    for (const row of page.Items || []) {
      const pk = String(row.pk || "");
      const sk = String(row.sk || "");
      if (pk.startsWith("SITE#") && sk.startsWith("ASSIGNED_USER#"))
        assignments.push(row);
      else if (pk.startsWith("PROGRAM#") && sk.startsWith("USER_SITE#"))
        pointers.push(row);
      else if (
        pk.startsWith("PROVIDER#") &&
        sk.startsWith("PROVIDER_MANAGER_ENROLLMENT#")
      )
        roots.push(row);
      else if (
        pk.startsWith("PROVIDER_MANAGER_ENROLLMENT#") &&
        sk === "SITE#" + row.siteId
      )
        indexed.add(id(row));
      else if (
        pk.startsWith("SITE#") &&
        sk.startsWith("DEVICE_BINDING#pm-") &&
        row.providerEnrollmentId
      ) {
        if (!bindings.has(row.providerEnrollmentId))
          bindings.set(row.providerEnrollmentId, []);
        bindings.get(row.providerEnrollmentId).push(row);
      }
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor);

  /** @type {Map<string, { pk: string, sk: string }>} */
  const expected = new Map();
  let unlinkable = 0;
  for (const row of assignments) {
    const programId = String(row.programId || "");
    const userId = String(row.userId || row.sk.slice("ASSIGNED_USER#".length));
    const siteId = String(row.siteId || row.pk.slice("SITE#".length));
    if (!programId || !userId || !siteId) {
      unlinkable += 1;
      continue;
    }
    const key = assignmentPointerKey(programId, userId, siteId);
    expected.set(id(key), key);
  }
  const existing = new Set(pointers.map((row) => id(row)));
  const missing = [...expected.values()].filter(
    (item) => !existing.has(id(item)),
  );
  const orphaned = pointers.filter((row) => !expected.has(id(row)));

  const confirmed = { missing: 0, orphaned: 0 };
  for (const { pk, sk } of [...missing, ...orphaned]) {
    const mismatch = await reconcilePointer(
      client,
      tableName,
      { pk, sk },
      apply,
      now,
    );
    if (mismatch) confirmed[mismatch]++;
  }

  return {
    mode: apply ? "apply" : "dry-run",
    assignments: assignments.length,
    pointers: pointers.length,
    ...confirmed,
    ...(await backfillSelections(
      client,
      tableName,
      roots,
      bindings,
      indexed,
      apply,
    )),
    unlinkable,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const report = await migrateAssignmentPointers({
    apply: process.argv.includes("--apply"),
  });
  console.log(JSON.stringify(report, null, 2));
}
