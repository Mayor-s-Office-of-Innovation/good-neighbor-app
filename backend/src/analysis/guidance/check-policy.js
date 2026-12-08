import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../../db.js";
import { checkHeaderKey } from "../../handlers/keys.js";
import { RUBRIC_ID, RUBRIC_VERSION } from "../contract.js";
import { readActivePolicy } from "./policy-releases.js";
import { activeCatalog } from "./catalog-registry.js";

/** @typedef {{rubricId: string, rubricVersion: string, policyVersion: string}} CheckPolicy */

/** @type {Map<string, Promise<CheckPolicy | null | undefined>>} */
const bindings = new Map();
/** @param {string} tableName @param {string} siteId @param {string} checkId */
const bindingKey = (tableName, siteId, checkId) =>
  JSON.stringify([tableName, siteId, checkId]);

/** @param {string} key @param {Promise<CheckPolicy | null | undefined>} binding */
function remember(key, binding) {
  if (bindings.size >= 256) {
    const oldest = bindings.keys().next().value;
    if (oldest !== undefined) bindings.delete(oldest);
  }
  bindings.set(key, binding);
}

/** @param {string} tableName @param {string} siteId @param {string} checkId @param {CheckPolicy} policy */
export function rememberCheckPolicy(tableName, siteId, checkId, policy) {
  remember(bindingKey(tableName, siteId, checkId), Promise.resolve(policy));
}

/** The bundled release is the starting policy until live publication is enabled. */
export function bundledCheckPolicy() {
  return {
    rubricId: RUBRIC_ID,
    rubricVersion: RUBRIC_VERSION,
    policyVersion: activeCatalog().policyVersion,
  };
}

/** @param {string} tableName */
export async function resolveActiveCheckPolicy(tableName) {
  const pointer = await readActivePolicy(tableName);
  if (!pointer.releaseId) return bundledCheckPolicy();
  // Activation commits the pointer only after verifying this release's
  // deterministic analyzer identity. The full release is unnecessary here.
  return {
    rubricId: RUBRIC_ID,
    rubricVersion: "release-" + pointer.releaseId,
    policyVersion: "policy-" + pointer.releaseId,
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
  const key = bindingKey(tableName, siteId, checkId);
  const cached = bindings.get(key);
  if (cached) return (await cached) ?? undefined;
  const pending = Promise.resolve(
    ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: checkHeaderKey(siteId, checkId),
        ConsistentRead: true,
        ProjectionExpression: "pk, policyBinding",
      }),
    ),
  ).then((result) =>
    result?.Item ? (result.Item.policyBinding ?? null) : undefined,
  );
  remember(key, pending);
  try {
    const policy = await pending;
    // A missing header can still be created. Cache only immutable bindings.
    if (policy === undefined && bindings.get(key) === pending)
      bindings.delete(key);
    return policy ?? undefined;
  } catch (error) {
    if (bindings.get(key) === pending) bindings.delete(key);
    throw error;
  }
}
