import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import {
  adminOnly,
  adminPrincipal,
  linkDirectorySubject,
} from "../lib/admin-auth.js";
import { ddb } from "../db.js";
import { getDynamoTableName } from "../config.js";
import { jsonResponse } from "../http.js";

/** @param {string} subject */
export const notificationKey = (subject) => ({
  pk: "ADMIN_NOTIFICATIONS#" + subject,
  sk: "#PREFERENCES",
});

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const notifications = (event) =>
  adminOnly(event, async (body) => {
    const principal = adminPrincipal(event);
    const { subject } = principal;
    if (!subject) return jsonResponse(403, { error: "forbidden" });
    const Key = notificationKey(subject),
      TableName = getDynamoTableName();
    if (event.requestContext.http.method === "PUT") {
      if (
        typeof body.expiryReminders !== "boolean" ||
        Object.keys(body).length !== 1
      )
        return jsonResponse(400, { error: "invalid_preference" });
      // Imported managers may save preferences before visiting their first assigned site.
      // Use the same immutable username proof as site authorization.
      const username = principal.username.trim().toLowerCase();
      if (username && principal.emailVerified !== false) {
        const { Item: manager } = await ddb.send(
          new GetCommand({
            TableName,
            Key: {
              pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
              sk: "MANAGER#" + username,
            },
            ConsistentRead: true,
          }),
        );
        if (
          manager?.userId &&
          manager.status === "active" &&
          !manager.cognitoSubject
        )
          await linkDirectorySubject(manager, principal, username);
      }
      await ddb.send(
        new PutCommand({
          TableName,
          Item: { ...Key, expiryReminders: body.expiryReminders },
        }),
      );
      return jsonResponse(200, { expiryReminders: body.expiryReminders });
    }
    const { Item } = await ddb.send(
      new GetCommand({ TableName, Key, ConsistentRead: true }),
    );
    return jsonResponse(200, {
      expiryReminders: Item?.expiryReminders !== false,
    });
  });
