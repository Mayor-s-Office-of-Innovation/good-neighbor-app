import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../../db.js";
import { checkHeaderKey } from "../../handlers/keys.js";
import { RUBRIC_ID, RUBRIC_VERSION } from "../contract.js";
import { activeCatalog } from "./catalog-registry.js";

/** The bundled release is the starting policy until live publication is enabled. */
export function bundledCheckPolicy() {
  return {
    rubricId: RUBRIC_ID,
    rubricVersion: RUBRIC_VERSION,
    policyVersion: activeCatalog().policyVersion,
  };
}

/**
 * @param {string} tableName
 * @param {string} siteId
 * @param {string | undefined} checkId
 * @returns {Promise<ReturnType<typeof bundledCheckPolicy> | undefined>}
 */
export async function readCheckPolicy(tableName, siteId, checkId) {
  if (!checkId) return undefined;
  const result = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: checkHeaderKey(siteId, checkId),
      ConsistentRead: true,
      ProjectionExpression: "policyBinding",
    }),
  );
  // Older checks and evidence registered without a header retain legacy behavior.
  return result?.Item?.policyBinding;
}
