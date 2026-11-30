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
  TransactGetCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { ddb } from "../src/db.js";
import { getDynamoTableName } from "../src/config.js";
import { assignmentPointerKey } from "../src/lib/assignment-pointers.js";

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
  let cursor;
  do {
    const page = await client.send(
      new ScanCommand({
        TableName: tableName,
        ExclusiveStartKey: cursor,
        ConsistentRead: true,
        ProjectionExpression: "pk, sk, programId, userId, siteId",
      }),
    );
    for (const row of page.Items || []) {
      const pk = String(row.pk || "");
      const sk = String(row.sk || "");
      if (pk.startsWith("SITE#") && sk.startsWith("ASSIGNED_USER#"))
        assignments.push(row);
      else if (pk.startsWith("PROGRAM#") && sk.startsWith("USER_SITE#"))
        pointers.push(row);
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
