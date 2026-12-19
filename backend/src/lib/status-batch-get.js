import { BatchGetCommand } from "@aws-sdk/lib-dynamodb";
import { getDynamoTableName } from "../config.js";
import { ddb } from "../db.js";
/** @param {Record<string, any>[]} keys */
export async function batchGet(keys) {
  const table = getDynamoTableName();
  const rows = [];
  for (let offset = 0; offset < keys.length; offset += 100) {
    let pending = keys.slice(offset, offset + 100);
    for (let attempt = 0; pending.length && attempt < 6; attempt++) {
      const result = await ddb.send(
        new BatchGetCommand({
          RequestItems: { [table]: { Keys: pending, ConsistentRead: true } },
        }),
      );
      rows.push(...(result.Responses?.[table] || []));
      pending = result.UnprocessedKeys?.[table]?.Keys || [];
      if (pending.length)
        await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
    }
    if (pending.length) throw new Error("status_read_incomplete");
  }
  return rows;
}
