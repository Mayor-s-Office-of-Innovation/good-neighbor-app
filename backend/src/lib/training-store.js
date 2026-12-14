import {
  GetCommand,
  PutCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { getDynamoTableName } from "../config.js";
import { queryAllItems } from "./query-all-items.js";

/** @typedef {Record<string, any>} Row */

/** @param {string} pk @param {string} sk */
export async function trainingGet(pk, sk) {
  return (
    await ddb.send(
      new GetCommand({
        TableName: getDynamoTableName(),
        Key: { pk, sk },
        ConsistentRead: true,
      }),
    )
  ).Item;
}

/**
 * @param {string} pk
 * @param {string} [prefix]
 * @param {string} [projection]
 * @param {Record<string, string>} [names]
 */
export async function trainingRows(pk, prefix, projection, names) {
  const { Items } = await queryAllItems({
    TableName: getDynamoTableName(),
    ConsistentRead: true,
    ProjectionExpression: projection,
    ExpressionAttributeNames: names,
    KeyConditionExpression: prefix
      ? "pk = :pk AND begins_with(sk, :sk)"
      : "pk = :pk",
    ExpressionAttributeValues: {
      ":pk": pk,
      ...(prefix ? { ":sk": prefix } : {}),
    },
  });
  return Items ?? [];
}

/** @param {Row} item @param {number} [revision] */
export function trainingPut(item, revision) {
  return {
    Put: {
      TableName: getDynamoTableName(),
      Item: item,
      ConditionExpression:
        revision === undefined
          ? "attribute_not_exists(pk)"
          : "revision = :revision",
      ...(revision === undefined
        ? {}
        : { ExpressionAttributeValues: { ":revision": revision } }),
    },
  };
}

/** @param {string} pk */
export function trainingBumpRevision(pk) {
  return {
    Update: {
      TableName: getDynamoTableName(),
      Key: { pk, sk: "#META" },
      UpdateExpression: "ADD revision :increment",
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeValues: { ":increment": 1 },
    },
  };
}

/** @param {NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>} items */
export async function trainingWrite(items) {
  for (let attempt = 0; ; attempt++) {
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: items }));
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "TransactionCanceledException"
      ) {
        const reasons =
          /** @type {{CancellationReasons?: {Code?: string}[]}} */ (error)
            .CancellationReasons;
        if (
          attempt < 3 &&
          reasons?.some(({ Code }) => Code === "TransactionConflict") &&
          !reasons.some(({ Code }) => Code === "ConditionalCheckFailed") &&
          items.some(
            ({ Update }) =>
              Update?.UpdateExpression === "ADD revision :increment",
          )
        ) {
          await new Promise((resolve) =>
            setTimeout(resolve, 20 * (attempt + 1) + Math.random() * 30),
          );
          continue;
        }
        if (
          reasons?.some(
            ({ Code }) =>
              Code === "ConditionalCheckFailed" ||
              Code === "TransactionConflict",
          )
        )
          return false;
      }
      throw error;
    }
  }
}

/** @typedef {{sessionId: string, name: string, checkedInAt: string}} Attendance */
/** @param {string} personId */
const attendancePartition = (personId) => `TRAINING_ATTENDANCE#${personId}`;

/** Entries are immutable, including when an older check-in is linked later.
 * @param {string} personId @param {Attendance} entry
 */
function attendanceItem(personId, entry) {
  return {
    pk: attendancePartition(personId),
    sk: `SESSION#${entry.sessionId}#${entry.checkedInAt}`,
    ...entry,
  };
}

/** @param {string} personId @param {Row} session @param {Row} attendee */
export function trainingAttendanceWrites(personId, session, attendee) {
  if (!personId || !attendee.checkedInAt) return [];
  return [
    {
      Put: {
        TableName: getDynamoTableName(),
        Item: attendanceItem(personId, {
          sessionId: session.id,
          name: session.name,
          checkedInAt: attendee.checkedInAt,
        }),
      },
    },
  ];
}

/** @param {string} personId @param {() => Promise<Attendance[]>} loadLegacy */
export async function trainingPersonAttendance(personId, loadLegacy) {
  const pk = attendancePartition(personId);
  const marker = { pk, sk: "#META" };
  if (!(await trainingGet(pk, marker.sk))) {
    // Initialize older profiles once. Check-in and link transactions write the
    // same partition, so a concurrent new link survives initialization.
    const history = await loadLegacy();
    const TableName = getDynamoTableName();
    for (let index = 0; index < history.length; index += 8) {
      await Promise.all(
        history
          .slice(index, index + 8)
          .map((entry) =>
            ddb.send(
              new PutCommand({
                TableName,
                Item: attendanceItem(personId, entry),
              }),
            ),
          ),
      );
    }
    await ddb.send(new PutCommand({ TableName, Item: marker }));
  }
  const latest = new Map();
  for (const { sessionId, name, checkedInAt } of await trainingRows(
    pk,
    "SESSION#",
  )) {
    if (
      !latest.has(sessionId) ||
      checkedInAt > latest.get(sessionId).checkedInAt
    )
      latest.set(sessionId, { sessionId, name, checkedInAt });
  }
  return [...latest.values()].sort((a, b) =>
    b.checkedInAt.localeCompare(a.checkedInAt),
  );
}
