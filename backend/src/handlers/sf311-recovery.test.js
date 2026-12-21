import { beforeEach, expect, it, vi } from "vitest";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { sourceRequestId } from "../integrations/sf311-client.js";
import { recover311 } from "./sf311-recovery.js";
import { recoveryOptions } from "../domain/sf311-recovery.js";
const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../db.js", () => ({ ddb: { send } }));
vi.mock("../config.js", () => ({
  getDynamoTableName: () => "local",
  getConfig: () => ({ dynamoTable: "local" }),
}));
const lookup = vi.hoisted(() => vi.fn());
vi.mock("../integrations/sf311-client.js", async (original) => ({
  ...(await original()),
  createSf311Client: () => ({ getServiceRequest: lookup }),
}));
const subject = "example-operator";
const role = "compliance-supervisor,sf311-recovery";
const scope = { siteId: "example", taskId: "task" };
const serviceCode = "1.2.3";
const ref = sourceRequestId({ taskId: "task", serviceCode });
/** @type {Record<string,any>} */
let task;
/** @type {Record<string,any>} */
let ticket;
/** @type {Record<string,any>} */
let lock;
/** @type {Record<string,any>[]} */
let jobs;
const call = async (/** @type {Record<string,any>} */ body, groups = role) => {
  const response = await /** @type {any} */ (recover311)({
    body: JSON.stringify({ ...scope, ...body }),
    requestContext: {
      authorizer: {
        jwt: { claims: { sub: subject, "cognito:groups": groups } },
      },
    },
  });
  return { status: response.statusCode, ...JSON.parse(response.body) };
};
const writes = () =>
  send.mock.calls.filter(([c]) => c instanceof TransactWriteCommand);
beforeEach(() => {
  vi.stubEnv("GNP_311_SUBMISSION_ENABLED", "true");
  vi.stubEnv("SF311_TEST_SITE_IDS", "");
  lookup.mockReset().mockResolvedValue({
    SRNum: "1234567890",
    SourceRequestID: ref,
    NatureofRequest: serviceCode,
    SourceAgency: 76,
    ResponsibleAgency: "76",
  });
  ticket = {
    serviceCode,
    sourceRequestId: ref,
    responsibleAgency: "76",
    creationState: "pending",
  };
  const payload = {
    executionTrigger: "task_created",
    serviceCodeOrAction: serviceCode,
    responsibleAgencyCode: "76",
  };
  const filing = {
    code: "create_311_ticket",
    status: "failed",
    payload: { ...payload, tickets: [ticket] },
  };
  task = {
    ...scope,
    createdAt: "2026-01-01T00:00:00Z",
    status: "completed",
    appActions: [{ code: filing.code, payload }],
    appActionResults: [filing],
  };
  jobs = ["created", "resolved"].map((k) => ({
    sk: "SF311_JOB#task#" + k,
    status: "retry",
    results: [filing],
  }));
  lock = { results: [filing] };
  send.mockReset().mockImplementation(async (command) => {
    if (command instanceof TransactWriteCommand) return {};
    const sk = command.input.Key?.sk;
    if (!sk) return { Items: jobs };
    return {
      Item: sk.startsWith("TASK#")
        ? task
        : sk.startsWith("SF311_LOCK")
          ? lock
          : undefined,
    };
  });
});
const prepare = async (action = "retire", srNum = "") => {
  const { version } = await call({ mode: "options" });
  const input = {
    action,
    version,
    srNum,
  };
  const preview = await call({ ...input, mode: "preview" });
  expect(preview.status).toBe(200);
  expect(writes()).toHaveLength(0);
  return { ...input, mode: "apply", confirmation: preview.confirmation };
};
it.each([
  "compliance-manager,sf311-recovery",
  "compliance-supervisor",
  "sf311-recovery",
])("denies %s before reads", async (groups) => {
  expect((await call({ mode: "history" }, groups)).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
});
it("retires both jobs, the task checkpoint and the lease checkpoint atomically without filing", async () => {
  const decision = await prepare();
  expect(await call(decision)).toMatchObject({ status: 200, queued: false });
  const tx = writes()[0][0].input.TransactItems;
  expect(tx).toHaveLength(5);
  expect(tx[0].Put.Item).toMatchObject({
    actor: subject,
    action: "retire",
    confirmed: true,
  });
  expect(tx[0].Put.Item).not.toHaveProperty("justification");
  expect(tx[0].Put.ConditionExpression).toContain("attribute_not_exists");
  expect(tx[1].Update.ConditionExpression).toContain("sf311Lease");
  expect(tx[2].Update.ExpressionAttributeValues[":results"][0].status).toBe(
    "skipped",
  );
  for (const item of tx.slice(3))
    expect(item.Update.ExpressionAttributeValues[":done"]).toBe("complete");
});
it("rejects stale versions, active leases, edited confirmations and missing tokens", async () => {
  const input = await prepare();
  expect((await call({ ...input, confirmation: undefined })).status).toBe(409);
  expect((await call({ ...input, action: "defer" })).status).toBe(409);
  lock.sf311Lease = "active";
  expect((await call(input)).status).toBe(409);
  delete lock.sf311Lease;
  task.status = "open";
  expect((await call(input)).status).toBe(409);
  expect(writes()).toHaveLength(0);
});
it("associates an existing SR without sending a closure and preserves a separate follow-up", async () => {
  const input = await prepare("link", "1234567890");
  expect((await call({ ...input, srNum: "1234567891" })).status).toBe(409);
  expect((await call(input)).queued).toBe(false);
  const tx = writes()[0][0].input.TransactItems;
  expect(tx[2].Update.ExpressionAttributeValues[":results"][0].externalId).toBe(
    input.srNum,
  );
  expect(tx.at(-1).Put.Item).toMatchObject({
    status: "failed",
    failureReason: "linked_review_closure",
  });
});
it("never offers or accepts a new filing for a pending creation", async () => {
  task.status = "open";
  const options = await call({ mode: "options" });
  expect(options.actions).toEqual(["defer", "link"]);
  for (const mode of ["preview", "apply"])
    expect(
      (await call({ mode, action: "retry", version: options.version })).status,
    ).toBe(409);
  expect(writes()).toHaveLength(0);
});
it("permits test retirement only on explicitly configured sites", async () => {
  task.status = "open";
  ticket.creationState = "rejected";
  vi.stubEnv("SF311_TEST_SITE_IDS", "example-other");
  const options = await call({ mode: "options" });
  expect(options.actions).not.toContain("retireTest");
  expect(
    (
      await call({
        mode: "preview",
        version: options.version,
        action: "retireTest",
      })
    ).status,
  ).toBe(409);
  vi.stubEnv("SF311_TEST_SITE_IDS", "test,example");
  const decision = await prepare("retireTest");
  vi.stubEnv("SF311_TEST_SITE_IDS", "");
  expect((await call(decision)).status).toBe(409);
  expect(writes()).toHaveLength(0);
});
it.each([
  null,
  {},
  { SourceRequestID: "other-task" },
  { SourceAgency: "30" },
  { ResponsibleAgency: "30" },
  { NatureofRequest: "2.3.4" },
  { SRNum: "1234567891" },
])("rejects missing or conflicting HUB identity %j", async (change) => {
  const input = await prepare("link", "1234567890");
  lookup.mockResolvedValueOnce(
    change && Object.keys(change).length
      ? {
          SRNum: input.srNum,
          SourceRequestID: ref,
          NatureofRequest: serviceCode,
          SourceAgency: 76,
          ResponsibleAgency: "76",
          ...change,
        }
      : change,
  );
  expect((await call(input)).status).toBe(422);
  expect(writes()).toHaveLength(0);
});
it("fails closed on a City lookup outage", async () => {
  const input = await prepare("link", "1234567890");
  lookup.mockRejectedValueOnce(new Error("offline"));
  expect((await call(input)).status).toBe(503);
  expect(writes()).toHaveLength(0);
});
it("ignores abandoned siblings but refuses a live dispatch", async () => {
  jobs.push({
    sk: "SF311_JOB#task#note-a",
    status: "abandoned",
    trigger: "city_note",
  });
  const options = await call({ mode: "options" });
  expect(options.actions).toContain("retire");
  expect(options.jobIds).toHaveLength(2);
  jobs[2].status = "dispatched";
  expect((await call({ mode: "options" })).status).toBe(409);
});
it("queues one new job on a definitive rejection, retaining the source ID", async () => {
  ticket.creationState = "rejected";
  task.status = "open";
  const input = await prepare("retry");
  expect((await call(input)).queued).toBe(true);
  const job = writes()[0][0].input.TransactItems.at(-1).Put.Item;
  expect(job).toMatchObject({
    status: "pending",
    entityType: "SF311_OUTBOX",
    expectedSource: ref,
    recoveryAction: "retry",
  });
  expect(job.results[0].payload.tickets[0].creationState).toBe("rejected");
});
it("limits mixed evidence to deferral without changing any job", async () => {
  lock.results = structuredClone(lock.results);
  lock.results[0].payload.tickets[0].srNum = "1234567890";
  expect((await call({ mode: "options" })).actions).toEqual(["defer"]);
  await call(await prepare("defer"));
  expect(writes()[0][0].input.TransactItems).toHaveLength(2);
});
it("records a pending photo as a delivery check in the audit and job", async () => {
  delete ticket.creationState;
  ticket.srNum = "1234567890";
  task.status = "open";
  task.checkId = "c";
  task.sourceArtifactIds = ["a"];
  ticket.attachments = [{ artifactId: "a", status: "pending" }];
  const applied = await call(await prepare("photo"));
  expect(applied.reconcilePhoto).toBe(true);
  const items = writes()[0][0].input.TransactItems;
  expect(items[0].Put.Item.reconcilePhoto).toBe(true);
  expect(items.at(-1).Put.Item.reconcilePhoto).toBe(true);
});

it("permits only appropriate dispositions for confirmed tickets", () => {
  delete ticket.creationState;
  ticket.srNum = "1234567890";
  const options = () => recoveryOptions(task, jobs, lock).actions;
  expect(options()).toEqual(["defer", "resolve", "confirmedClosed"]);
  task.status = "superseded";
  task.supersessionReason = "issue_deleted";
  expect(options()).toEqual(["defer", "cancel", "confirmedClosed"]);
  task.status = "open";
  task.checkId = "c";
  task.sourceArtifactIds = ["a"];
  ticket.attachments = [{ artifactId: "a", status: "pending" }];
  expect(options()).toEqual(["defer", "photo"]);
  ticket.responsibleAgency = "other";
  expect(options()).toEqual(["defer"]);
});

it("blocks a second attempt after ambiguous delivery or an invalid service target", async () => {
  jobs[0].failureReason = "recovery_unconfirmed";
  expect((await call({ mode: "options" })).actions).toEqual(["defer"]);
  delete jobs[0].failureReason;
  ticket.serviceCode = "run graffiti analysis";
  expect((await call({ mode: "options" })).actions).toEqual(["defer"]);
});

const jobId = "SF311_JOB#task#recovery-00000000-0000-4000-8000-000000000001";
it("limits status polling to supervisors and recovery job keys", async () => {
  const body = { mode: "status", targets: [{ siteId: scope.siteId, jobId }] };
  expect((await call(body, "compliance-manager")).status).toBe(403);
  expect(
    (
      await call({
        ...body,
        targets: [{ siteId: "example", jobId: "TASK#task" }],
      })
    ).status,
  ).toBe(400);
  expect(
    (await call({ ...body, targets: [...body.targets, ...body.targets] }))
      .status,
  ).toBe(400);
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce({
    Responses: {
      local: [
        {
          pk: "SITE#example",
          sk: jobId,
          status: "dispatched",
          recoveryAction: "photo",
          results: [{ diagnostics: "private" }],
        },
      ],
    },
  });
  const response = await call(body, "compliance-supervisor");
  expect(response.outcomes).toEqual([
    { jobId, status: "queued", action: "photo" },
  ]);
  expect(JSON.stringify(response)).not.toContain("private");
});
it("keeps a failed attempt failed in history after another decision archives it", async () => {
  send
    .mockResolvedValueOnce({
      Items: [
        { ...scope, queued: true, recoveryJobId: jobId, action: "retry" },
        { ...scope, action: "defer", queued: false },
      ],
    })
    .mockResolvedValueOnce({
      Responses: {
        local: [
          {
            pk: "SITE#example",
            sk: jobId,
            recoveryDisposition: "retire",
            status: "complete",
            recoveryAction: "retry",
            failureReason: "recovery_unconfirmed",
          },
        ],
      },
    });
  const history = await call({ mode: "history" });
  expect(history.entries[0].outcome).toMatchObject({
    status: "failed",
    reason: "unconfirmed",
  });
  expect(history.entries[1]).not.toHaveProperty("outcome");
});
