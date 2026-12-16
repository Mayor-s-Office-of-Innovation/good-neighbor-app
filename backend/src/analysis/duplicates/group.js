import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../../db.js";
import { taskKey } from "../../handlers/keys.js";
import { resolveGroupLinks } from "./group-links.js";

/** @param {string} table @param {string} siteId @param {string} taskId */
export async function readTask(table, siteId, taskId) {
  return (
    await ddb.send(
      new GetCommand({
        TableName: table,
        Key: taskKey(siteId, taskId),
        ConsistentRead: true,
      }),
    )
  ).Item;
}

/** @param {string} table @param {string} siteId @param {string} prefix */
async function duplicateRows(table, siteId, prefix) {
  const items = [];
  let exclusiveStartKey;
  do {
    /** @type {any} */
    const page = await ddb.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: {
          ":pk": `SITE#${siteId}`,
          ":prefix": prefix,
        },
        ConsistentRead: true,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }),
    );
    items.push(...(page.Items ?? []));
    exclusiveStartKey = page.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return items;
}

/** Resolve a clicked task to the root and every still-linked group member.
 * @param {string} table @param {string} siteId @param {Record<string, any>} clickedTask
 */
export async function groupForTask(table, siteId, clickedTask) {
  const [savedLinks, overrides] = await Promise.all([
    duplicateRows(table, siteId, "DUP_LINK#"),
    duplicateRows(table, siteId, "DUP_OVERRIDE#"),
  ]);
  const { rootTaskId, memberLinks, taskIds } = resolveGroupLinks(
    String(clickedTask.taskId),
    savedLinks,
    overrides,
  );
  // A selected-card dismissal leaves sightings intact and independently actionable.
  // Saved historical links must not route them back to a deleted original.
  const root =
    rootTaskId === clickedTask.taskId
      ? clickedTask
      : await readTask(table, siteId, rootTaskId);
  if (
    root &&
    ["superseded", "deleted"].includes(root.status) &&
    rootTaskId !== clickedTask.taskId
  )
    return {
      tasks: [clickedTask],
      links: [],
      rootTaskId: clickedTask.taskId,
      root: clickedTask,
      members: [{ ...clickedTask, isDuplicate: false }],
    };
  const tasks = /** @type {Record<string, any>[]} */ (
    await Promise.all(taskIds.map((id) => readTask(table, siteId, id)))
  ).filter(Boolean);
  return {
    tasks,
    links: memberLinks,
    rootTaskId,
    root: tasks.find((task) => task.taskId === rootTaskId),
    members: tasks
      .map((task) => ({
        ...task,
        isDuplicate: task.taskId !== rootTaskId,
        ...(memberLinks.find((link) => link.taskId === task.taskId) ?? {}),
      }))
      .sort((a, b) =>
        String(/** @type {Record<string, any>} */ (b).createdAt).localeCompare(
          String(/** @type {Record<string, any>} */ (a).createdAt),
        ),
      ),
  };
}
