import { URLSearchParams } from "node:url";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { getDynamoTableName } from "../config.js";
import { ddb } from "../db.js";
import { jsonResponse } from "../http.js";
import { adminOnly, adminPrincipal } from "../lib/admin-auth.js";

import {
  filterPages as pages,
  filterFields as fields,
} from "../../../frontend/src/domain/admin-filters.js";
const scopes = new Set([
  "neighborhood",
  "managerId",
  "programId",
  "providerId",
  "department",
  "site",
]);
/**
 * @param {string} subject
 * @returns {{pk:string,sk:string}}
 */
const key = (subject) => ({ pk: "ADMIN_FILTERS#" + subject, sk: "#FILTERS" });

/**
 * @param {string} subject
 * @returns {Promise<Record<string,unknown>>}
 */
export async function readFilters(subject) {
  if (!subject) return {};
  const { Item } = await ddb.send(
    new GetCommand({
      TableName: getDynamoTableName(),
      Key: key(subject),
      ConsistentRead: true,
    }),
  );
  return Object.fromEntries(
    Object.entries(Item ?? {}).filter(([page]) => pages.has(page)),
  );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
const validValue = (value) =>
  typeof value === "string" &&
  value.length <= 200 &&
  [...value].every((character) => character.charCodeAt(0) >= 32);
/**
 * @param {unknown} value
 * @returns {boolean}
 */
function validTrend(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.entries(value).every(([field, v]) =>
      scopes.has(field)
        ? Array.isArray(v) && v.length <= 50 && v.every(validValue)
        : ["action", "resolutionAction", "careType"].includes(field) &&
          validValue(v),
    )
  );
}

/**
 * @type {import("aws-lambda").APIGatewayProxyHandlerV2}
 */
export const saveAdminFilters = (event) =>
  adminOnly(event, async (body) => {
    const subject = adminPrincipal(event).subject;
    if (!subject) return jsonResponse(403, { error: "forbidden" });
    const { page, query, trend } = body;
    if (
      typeof page !== "string" ||
      !pages.has(page) ||
      typeof query !== "string" ||
      query.length > 4096 ||
      Object.keys(body).some((k) => !["page", "query", "trend"].includes(k)) ||
      [...new URLSearchParams(query)].some(
        ([k, v]) =>
          !fields.has(k) ||
          (k === "userRole" &&
            (page !== "administrators" ||
              !["compliance-manager", "compliance-supervisor"].includes(v))) ||
          (k === "userStatus" &&
            (page !== "administrators" ||
              !["active", "invited", "suspended"].includes(v))) ||
          (k === "reportType" &&
            (page !== "insights-reports" ||
              !["report", "export"].includes(v))) ||
          (k === "concern" &&
            (page !== "insights-site" || v !== "slowResponse")) ||
          !(k === "siteIds"
            ? v.split(",").length <= 50 && v.split(",").every(validValue)
            : validValue(v)),
      ) ||
      (trend !== undefined &&
        (page !== "insights-trends" || !validTrend(trend))) ||
      JSON.stringify(body).length > 64000
    )
      return jsonResponse(400, { error: "invalid_filters" });
    const clear = !query && !trend;
    await ddb.send(
      new UpdateCommand({
        TableName: getDynamoTableName(),
        Key: key(subject),
        UpdateExpression: clear ? "REMOVE #page" : "SET #page = :value",
        ExpressionAttributeNames: { "#page": page },
        ...(clear
          ? {}
          : {
              ExpressionAttributeValues: {
                ":value": { query, ...(trend ? { trend } : {}) },
              },
            }),
      }),
    );
    return jsonResponse(200, { saved: true });
  });
