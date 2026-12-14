import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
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
