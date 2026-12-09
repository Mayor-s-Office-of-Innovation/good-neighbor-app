import { getDynamoTableName } from "../config.js";

const operations = new WeakMap();

/** @typedef {{pk: string, sk: string, fingerprint: string, actor: string, resource: string, stage?: string, reuseMembership?: boolean}} ProvisioningOperation */

/**
 * Attach metadata only to an internal event constructed by an authenticated
 * provisioning route. It cannot be supplied as part of an HTTP request.
 * @param {object} event
 * @param {ProvisioningOperation} operation
 */
export function attachProvisioningOperation(event, operation) {
  operations.set(event, operation);
}

/** @param {object} event @returns {ProvisioningOperation | undefined} */
export function provisioningOperation(event) {
  return operations.get(event);
}

/**
 * Commit the operation result with its domain writes. A competing retry can
 * win the transaction only once, even if the first HTTP response was lost.
 * @param {object} event
 * @param {string} stage
 * @param {Record<string, any>} result
 * @returns {NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>}
 */
export function provisioningCheckpoint(event, stage, result) {
  const operation = provisioningOperation(event);
  if (!operation) return [];
  const { pk, sk, fingerprint, actor, resource } = operation;
  return [
    {
      Put: {
        TableName: getDynamoTableName(),
        Item: {
          pk,
          sk,
          fingerprint,
          actor,
          resource,
          stage,
          ...result,
          entityType: "PROVISIONING_OPERATION",
          updatedAt: new Date().toISOString(),
          expiresAt: Math.floor(Date.now() / 1000) + 30 * 86400,
        },
        ConditionExpression: operation.stage
          ? "#stage = :previous AND fingerprint = :fingerprint"
          : "attribute_not_exists(pk)",
        ...(operation.stage
          ? {
              ExpressionAttributeNames: { "#stage": "stage" },
              ExpressionAttributeValues: {
                ":previous": operation.stage,
                ":fingerprint": fingerprint,
              },
            }
          : {}),
      },
    },
  ];
}

/**
 * Pin service-issued grants to the Site's credential generation. Legacy Sites
 * without the generation attribute use generation zero.
 * @param {string} tableName @param {string} siteId @param {number} generation
 */
export function provisioningSiteCondition(tableName, siteId, generation) {
  return {
    TableName: tableName,
    Key: { pk: `SITE#${siteId}`, sk: "#META" },
    ConditionExpression:
      "attribute_exists(pk) AND (attribute_not_exists(#status) OR #status <> :inactive) AND (siteCredentialGeneration = :generation OR (attribute_not_exists(siteCredentialGeneration) AND :generation = :zero))",
    ExpressionAttributeNames: { "#status": "status" },
    ExpressionAttributeValues: {
      ":inactive": "inactive",
      ":generation": generation,
      ":zero": 0,
    },
  };
}

/**
 * Recheck active parents in the same transaction as a new integration record.
 * @param {object} event @param {string} pk
 * @returns {NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>}
 */
export function provisioningActiveParent(event, pk) {
  if (!provisioningOperation(event)) return [];
  return [
    {
      ConditionCheck: {
        TableName: getDynamoTableName(),
        Key: { pk, sk: "#META" },
        ConditionExpression:
          "attribute_exists(pk) AND (attribute_not_exists(#status) OR #status <> :inactive)",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":inactive": "inactive" },
      },
    },
  ];
}
