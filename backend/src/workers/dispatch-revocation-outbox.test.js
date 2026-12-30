import { SendMessageCommand } from "@aws-sdk/client-sqs";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { ddbSend, sqsSend } = vi.hoisted(() => ({
  ddbSend: vi.fn(),
  sqsSend: vi.fn(),
}));
vi.mock("../db.js", () => ({ ddb: { send: ddbSend } }));
vi.mock("@aws-sdk/client-sqs", async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    SQSClient: class {
      send = sqsSend;
    },
  };
});

const { handler } = await import("./dispatch-revocation-outbox.js");
afterEach(() => vi.unstubAllEnvs());

beforeEach(() => {
  ddbSend.mockReset();
  sqsSend.mockReset().mockResolvedValue({});
  vi.stubEnv("DYNAMO_TABLE", "gnp-test-app");
  vi.stubEnv("SQS_QUEUE_URL", "https://sqs.example/revocations");
  vi.stubEnv("S3_UPLOAD_BUCKET", "uploads");
  vi.stubEnv("SF311_QUEUE_URL", "https://sqs.example/311");
});

describe("revocation outbox dispatch", () => {
  it("sends a pending insert and marks it dispatched", async () => {
    ddbSend
      .mockResolvedValueOnce({ Item: { status: "pending" } })
      .mockResolvedValueOnce({});

    await handler(event(), /** @type {any} */ ({}), () => {});

    expect(ddbSend.mock.calls[0][0]).toBeInstanceOf(GetCommand);
    expect(sqsSend.mock.calls[0][0]).toBeInstanceOf(SendMessageCommand);
    expect(sqsSend.mock.calls[0][0].input.QueueUrl).toBe(
      "https://sqs.example/revocations",
    );
    expect(
      JSON.parse(sqsSend.mock.calls[0][0].input.MessageBody),
    ).toMatchObject({
      type: "reconcile_site_revocation",
      operationId: "operation-1",
      siteId: "site-1",
    });
    expect(ddbSend.mock.calls[1][0]).toBeInstanceOf(UpdateCommand);
  });

  it("does not resend an outbox entry already marked dispatched", async () => {
    ddbSend.mockResolvedValueOnce({ Item: { status: "dispatched" } });

    await handler(event(), /** @type {any} */ ({}), () => {});

    expect(sqsSend).not.toHaveBeenCalled();
    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  it("dispatches 311 work to its own queue", async () => {
    ddbSend
      .mockResolvedValueOnce({ Item: { status: "pending" } })
      .mockResolvedValueOnce({});
    await handler(
      event({
        pk: "SITE#site-1",
        sk: "SF311_JOB#task-1#created",
        entityType: "SF311_OUTBOX",
        status: "pending",
        siteId: "site-1",
        taskId: "task-1",
      }),
      /** @type {any} */ ({}),
      () => {},
    );
    expect(JSON.parse(sqsSend.mock.calls[0][0].input.MessageBody)).toEqual({
      type: "sf311_job",
      siteId: "site-1",
      taskId: "task-1",
      jobPk: "SITE#site-1",
      jobSk: "SF311_JOB#task-1#created",
    });
    expect(sqsSend.mock.calls[0][0].input.QueueUrl).toBe(
      "https://sqs.example/311",
    );
  });

  it("does not mark a 311 job dispatched if enqueueing fails", async () => {
    ddbSend.mockResolvedValue({ Item: { status: "pending" } });
    sqsSend.mockRejectedValue(new Error("Queue unavailable"));
    await expect(
      handler(
        event({
          pk: "SITE#site-1",
          sk: "SF311_JOB#task-1#created",
          entityType: "SF311_OUTBOX",
          status: "pending",
          siteId: "site-1",
          taskId: "task-1",
        }),
        /** @type {any} */ ({}),
        () => {},
      ),
    ).rejects.toThrow("Queue unavailable");
    expect(
      ddbSend.mock.calls.some(([command]) => command instanceof UpdateCommand),
    ).toBe(false);
  });

  it("keeps the local harness on its single queue when SF311_QUEUE_URL is unset", async () => {
    vi.stubEnv("SF311_QUEUE_URL", "");
    ddbSend.mockResolvedValue({ Item: { status: "pending" } });
    await handler(
      event({
        pk: "SITE#site-1",
        sk: "SF311_JOB#task-1#created",
        entityType: "SF311_OUTBOX",
        status: "pending",
        siteId: "site-1",
        taskId: "task-1",
      }),
      /** @type {any} */ ({}),
      () => {},
    );
    expect(sqsSend.mock.calls[0][0].input.QueueUrl).toBe(
      "https://sqs.example/revocations",
    );
  });

  it("dispatches a compliance-letter outbox entry", async () => {
    ddbSend
      .mockResolvedValueOnce({ Item: { status: "pending" } })
      .mockResolvedValueOnce({});
    await handler(
      event({
        pk: "SITE#site-1",
        sk: "LETTER_JOB#now#job-1",
        entityType: "COMPLIANCE_LETTER_OUTBOX",
        status: "pending",
        siteId: "site-1",
      }),
      /** @type {any} */ ({}),
      () => {},
    );
    expect(JSON.parse(sqsSend.mock.calls[0][0].input.MessageBody)).toEqual({
      type: "generate_compliance_letter",
      siteId: "site-1",
      jobPk: "SITE#site-1",
      jobSk: "LETTER_JOB#now#job-1",
      previousLetters: [],
    });
  });
});

/** @param {Record<string, unknown>} [item] */
function event(item) {
  return /** @type {any} */ ({
    Records: [
      {
        eventName: "INSERT",
        dynamodb: {
          NewImage: marshall(
            item || {
              pk: "REVOCATION_OPERATION#operation-1",
              sk: "OUTBOX#site-1",
              entityType: "REVOCATION_OUTBOX",
              status: "pending",
              operationId: "operation-1",
              operationPk: "REVOCATION_OPERATION#operation-1",
              siteId: "site-1",
              startedAt: "2026-10-03T12:00:00.000Z",
              actor: "admin-1",
            },
          ),
        },
      },
    ],
  });
}

it("durably queues media inserts but does not loop on thumbnail modifications", async () => {
  const input = event({
    pk: "SITE#site",
    sk: "TASK#task#MEDIA#photo",
    entityType: "task_update_media",
  });
  await handler(input, /** @type {any} */ ({}), () => {});
  expect(JSON.parse(sqsSend.mock.calls[0][0].input.MessageBody)).toEqual({
    type: "update_media_thumbnail",
    pk: "SITE#site",
    sk: "TASK#task#MEDIA#photo",
  });
  input.Records[0].eventName = "MODIFY";
  await handler(input, /** @type {any} */ ({}), () => {});
  expect(sqsSend).toHaveBeenCalledTimes(1);
});

it("accepts a City note job completed before its dispatch checkpoint", async () => {
  ddbSend
    .mockReset()
    .mockResolvedValueOnce({ Item: { status: "pending" } })
    .mockRejectedValueOnce(
      Object.assign(new Error("conflict"), {
        name: "ConditionalCheckFailedException",
      }),
    )
    .mockResolvedValueOnce({ Item: { status: "complete" } });
  await handler(
    event({
      pk: "SITE#site",
      sk: "SF311_JOB#task#note-update",
      entityType: "SF311_OUTBOX",
      status: "pending",
      trigger: "city_note",
      siteId: "site",
      taskId: "task",
    }),
    /** @type {any} */ ({}),
    () => {},
  );
  expect(sqsSend.mock.calls[0][0].input.QueueUrl).toBe(
    "https://sqs.example/311",
  );
});

it("sends only a newly completed clear perimeter check to the independent proof queue", async () => {
  vi.stubEnv("AUTO_PROOF_SITE_IDS", "other, site");
  vi.stubEnv("AUTO_PROOF_QUEUE_URL", "https://sqs.example/proof");
  vi.stubEnv("DUPLICATE_QUEUE_URL", "https://sqs.example/duplicates");
  const header = {
    pk: "SITE#site",
    sk: "CHECK#c",
    checkId: "c",
    status: "completed",
    flowType: "perimeter",
    photoCount: 1,
    issueCount: 0,
  };
  const records = [
    {},
    { pk: "SITE#site-2" },
    { issueCount: 1 },
    { photoCount: 0 },
    { flowType: "single-problem" },
    { status: "in_progress" },
  ].map((change) => ({
    eventName: "MODIFY",
    dynamodb: { NewImage: marshall({ ...header, ...change }) },
  }));
  await handler(
    /** @type {any} */ ({
      Records: [
        ...records,
        {
          eventName: "MODIFY",
          dynamodb: { NewImage: marshall(header), OldImage: marshall(header) },
        },
      ],
    }),
    /** @type {any} */ ({}),
    () => {},
  );
  expect(sqsSend).toHaveBeenCalledOnce();
  expect(sqsSend.mock.calls[0][0].input).toMatchObject({
    QueueUrl: "https://sqs.example/proof",
    MessageBody: JSON.stringify({
      type: "auto_proof",
      siteId: "site",
      checkId: "c",
    }),
  });
});

it("does not fail the shared stream when proof delivery fails", async () => {
  vi.stubEnv("AUTO_PROOF_ENABLED", "true");
  vi.stubEnv("AUTO_PROOF_QUEUE_URL", "https://sqs.example/proof");
  sqsSend.mockRejectedValueOnce(new Error("unavailable"));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await handler(
      /** @type {any} */ ({
        Records: [
          {
            eventName: "MODIFY",
            dynamodb: {
              NewImage: marshall({
                pk: "SITE#site",
                sk: "CHECK#c",
                checkId: "c",
                flowType: "perimeter",
                status: "completed",
                photoCount: 1,
                issueCount: 0,
              }),
            },
          },
        ],
      }),
      /** @type {any} */ ({}),
      () => {},
    );
    expect(log).toHaveBeenCalledWith("Auto-proof enqueue failed", {
      errorName: "Error",
    });
  } finally {
    log.mockRestore();
  }
});

it("queues only identifiers for each new pending rule generation", async () => {
  vi.stubEnv("SITE_RULES_QUEUE_URL", "https://sqs.example/rules");
  const image = {
    pk: { S: "SITE#demo" },
    sk: { S: "CHECK#c#ANALYSIS#p" },
    artifactId: { S: "p" },
    checkId: { S: "c" },
    analysisGeneration: { S: "g" },
    siteRuleReview: { M: { note: { S: "synthetic" } } },
  };
  await handler(
    /** @type {any} */ ({
      Records: [
        { eventName: "INSERT", dynamodb: { NewImage: image } },
        { eventName: "MODIFY", dynamodb: { NewImage: image, OldImage: image } },
      ],
    }),
    /** @type {any} */ ({}),
    () => {},
  );
  expect(sqsSend).toHaveBeenCalledTimes(1);
  expect(JSON.parse(sqsSend.mock.calls[0][0].input.MessageBody)).toEqual({
    type: "apply_site_rules",
    siteId: "demo",
    checkId: "c",
    artifactId: "p",
    analysisGeneration: "g",
  });
});

it("continues revocation delivery after a site rule queue failure", async () => {
  vi.stubEnv("SITE_RULES_QUEUE_URL", "https://sqs.example/rules");
  sqsSend.mockRejectedValueOnce(new Error("queue unavailable"));
  ddbSend
    .mockResolvedValueOnce({ Item: { status: "pending" } })
    .mockResolvedValueOnce({});
  const batch = event({
    pk: "SITE#demo",
    sk: "CHECK#c#ANALYSIS#p",
    checkId: "c",
    artifactId: "p",
    analysisGeneration: "g",
    siteRuleReview: {},
  });
  batch.Records.push(...event().Records);
  await handler(batch, /** @type {any} */ ({}), () => {});
  expect(sqsSend.mock.calls[0][1].abortSignal).toBeInstanceOf(AbortSignal);
  expect(sqsSend.mock.calls[1][0].input.QueueUrl).toBe(
    "https://sqs.example/revocations",
  );
  expect(ddbSend.mock.calls[1][0]).toBeInstanceOf(UpdateCommand);
});
