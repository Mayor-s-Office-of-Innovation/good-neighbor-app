// One task and one ticket per run. Never dispatch a job or send a City update.
import { parseArgs } from "node:util";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../src/db.js";
import { queryAllItems } from "../src/lib/query-all-items.js";
import {
  taskKey,
  taskUpdateKey,
  taskUpdatePrefix,
} from "../src/handlers/keys.js";
import { createSf311Client } from "../src/integrations/sf311-client.js";
import { readUpdateById } from "../src/task-updates/task-update-store.js";
import { planRecovery } from "./sf311-recovery-plan.mjs";

const {
  values: { site: siteId, task: taskId, ticket: srNum, apply },
} = parseArgs({
  options: {
    site: { type: "string" },
    task: { type: "string" },
    ticket: { type: "string" },
    apply: { type: "boolean", default: false },
  },
});
const {
  DYNAMO_TABLE: tableName,
  SF311_GET_REQUEST_URL: sf311GetRequestUrl,
  SF311_BASIC_AUTH_SECRET_ARN: sf311BasicAuthSecretArn,
} = process.env;
if (
  !tableName ||
  !sf311BasicAuthSecretArn ||
  !sf311GetRequestUrl?.startsWith("https://") ||
  ![siteId, taskId, srNum].every((id) => id && /^[\w-]+$/.test(id)) ||
  srNum.startsWith("SIM-")
)
  throw Error(
    "Set table and HUB lookup configuration and specify --site, --task and --ticket",
  );
const { pk } = taskKey(siteId, taskId);
const read = async (Key) =>
  (
    await ddb.send(
      new GetCommand({ TableName: tableName, Key, ConsistentRead: true }),
    )
  ).Item;
const task = await read(taskKey(siteId, taskId));
if (task?.taskId !== taskId) throw Error("Task not found");
const { Items: jobs } = await queryAllItems({
  TableName: tableName,
  KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
  ExpressionAttributeValues: {
    ":pk": pk,
    ":prefix": "SF311_JOB#" + taskId + "#",
  },
  ConsistentRead: true,
});
const updates = new Map();
for (const job of jobs) {
  if (job.status !== "failed" || job.failureReason !== "note_delivery_unknown")
    continue;
  const sk =
    job.updateSk ||
    taskUpdateKey(siteId, taskId, job.updateOccurredAt, job.updateId).sk;
  if (!sk.startsWith(taskUpdatePrefix(taskId)))
    throw Error("Invalid note reference");
  const update = await read({ pk, sk });
  if (update?.taskId === taskId) updates.set(job.sk, update);
}
if (
  ![
    ...(task.appActionResults || []),
    ...jobs.flatMap((job) => job.results || []),
  ].some(
    (result) =>
      result.code === "create_311_ticket" &&
      result.payload?.tickets?.some((t) => t.srNum === srNum),
  )
)
  throw Error("Ticket does not belong to task");
const record = await createSf311Client({
  config: { sf311GetRequestUrl, sf311BasicAuthSecretArn },
}).getServiceRequest(srNum);
if (!record) throw Error("No matching City record");
const lock = await read({ pk, sk: "SF311_LOCK#" + taskId });
const plan = planRecovery({
  lock,
  tableName,
  siteId,
  task,
  latestUpdate: task.latestUpdateId
    ? await readUpdateById(tableName, siteId, taskId, task.latestUpdateId)
    : undefined,
  jobs,
  updates,
  record,
  srNum,
});
console.log(JSON.stringify({ apply, ...plan.summary }));
if (apply && plan.items.length) {
  await ddb.send(new TransactWriteCommand({ TransactItems: plan.items }));
  console.log("Verified delivery repair committed");
}
