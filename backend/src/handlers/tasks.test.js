import {
  BatchGetCommand,
  GetCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock the Document Client so the handler's read hits a spy, not AWS.
const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../db.js", () => ({ ddb: { send } }));

const { get311RequestDetail, get311RequestDetails, listTasks } = await import(
  "./tasks.js"
);

/**
 * @param {object} opts
 * @param {string} [opts.siteClaim] custom:siteId JWT claim
 * @param {Record<string, string>} [opts.query] queryStringParameters
 * @returns {import("aws-lambda").APIGatewayProxyEventV2WithJWTAuthorizer}
 */
function readEvent({ siteClaim, query }) {
  return /** @type {any} */ ({
    ...(query ? { queryStringParameters: query } : {}),
    requestContext: siteClaim
      ? { authorizer: { jwt: { claims: { "custom:siteId": siteClaim } } } }
      : {},
  });
}

/**
 * @param {any} event
 * @returns {Promise<any>}
 */
const invoke = (event) =>
  /** @type {any} */ (listTasks(event, /** @type {any} */ ({}), () => {}));

describe("listTasks", () => {
  beforeEach(() => {
    send.mockReset();
    process.env.S3_UPLOAD_BUCKET = "bucket";
    process.env.SQS_QUEUE_URL = "queue";
    process.env.DYNAMO_TABLE = "gnp-test-app";
  });

  it("queries GSI2 for the site's open worklist", async () => {
    send.mockResolvedValueOnce({ Items: [] });

    const res = await invoke(readEvent({ siteClaim: "site-1" }));

    expect(res.statusCode).toBe(200);
    const q = send.mock.calls[0][0];
    expect(q).toBeInstanceOf(QueryCommand);
    expect(q.input.IndexName).toBe("GSI2");
    expect(q.input.KeyConditionExpression).toBe("gsi2pk = :pk");
    expect(q.input.ExpressionAttributeValues[":pk"]).toBe(
      "SITE#site-1#TASK#open",
    );
  });

  // A DynamoDB Limit would truncate by index order (date-first), so the most-severe
  // task could fall outside the page. The handler must never set one — `limit` is a
  // post-sort slice instead (see the "limit slices after the severity sort" test).
  it("never sends a DynamoDB Limit, even when the client asks for one", async () => {
    send.mockResolvedValueOnce({ Items: [] });

    await invoke(readEvent({ siteClaim: "site-1", query: { limit: "50" } }));

    const q = send.mock.calls[0][0];
    expect(q.input.Limit).toBeUndefined();
  });

  it("honors an explicit status", async () => {
    send.mockResolvedValueOnce({ Items: [] });

    await invoke(readEvent({ siteClaim: "site-1", query: { status: "done" } }));

    const q = send.mock.calls[0][0];
    expect(q.input.ExpressionAttributeValues[":pk"]).toBe(
      "SITE#site-1#TASK#done",
    );
  });

  // Regression: GSI2's sort key is date-first, so the index cannot order by
  // severity. The handler must re-order the fetched page most-severe first
  // (newest first within a severity) to satisfy AP10.
  it("returns the worklist most-severe first, newest first within a severity", async () => {
    send.mockResolvedValueOnce({
      Items: [
        { taskId: "t-low", severity: 1, createdAt: "2026-08-18T00:00:00.000Z" },
        {
          taskId: "t-high-old",
          severity: 4,
          createdAt: "2026-08-10T00:00:00.000Z",
        },
        {
          taskId: "t-high-new",
          severity: 4,
          createdAt: "2026-08-15T00:00:00.000Z",
        },
        { taskId: "t-mid", severity: 2, createdAt: "2026-08-19T00:00:00.000Z" },
      ],
    });

    send.mockResolvedValueOnce({
      Responses: {
        "gnp-test-app": [
          {
            taskId: "t-low",
            status: "open",
            severity: 1,
            createdAt: "2026-08-18",
          },
          {
            taskId: "t-high-old",
            status: "open",
            severity: 4,
            createdAt: "2026-08-10",
          },
          {
            taskId: "t-high-new",
            status: "open",
            severity: 4,
            createdAt: "2026-08-15",
          },
          {
            taskId: "t-mid",
            status: "open",
            severity: 2,
            createdAt: "2026-08-19",
          },
        ],
      },
    });
    const res = await invoke(readEvent({ siteClaim: "site-1" }));

    const order = /** @type {any[]} */ (JSON.parse(res.body).tasks).map(
      (t) => t.taskId,
    );
    expect(order).toEqual(["t-high-new", "t-high-old", "t-mid", "t-low"]);
  });

  // The core reason Limit can't be pushed to DynamoDB: an OLD high-severity task
  // must survive a small `limit`, even though newer low-severity tasks would
  // outrank it in the index's date-first order.
  it("slices to `limit` AFTER the severity sort, keeping an old high-severity task", async () => {
    send.mockResolvedValueOnce({
      Items: [
        {
          taskId: "t-new-low-1",
          severity: 1,
          createdAt: "2026-08-19T00:00:00.000Z",
        },
        {
          taskId: "t-new-low-2",
          severity: 1,
          createdAt: "2026-08-18T00:00:00.000Z",
        },
        {
          taskId: "t-old-high",
          severity: 5,
          createdAt: "2026-08-01T00:00:00.000Z",
        },
      ],
    });

    send.mockResolvedValueOnce({
      Responses: {
        "gnp-test-app": [
          {
            taskId: "t-new-low-1",
            status: "open",
            severity: 1,
            createdAt: "2026-08-19",
          },
          {
            taskId: "t-new-low-2",
            status: "open",
            severity: 1,
            createdAt: "2026-08-18",
          },
          {
            taskId: "t-old-high",
            status: "open",
            severity: 5,
            createdAt: "2026-08-01",
          },
        ],
      },
    });
    const res = await invoke(
      readEvent({ siteClaim: "site-1", query: { limit: "2" } }),
    );

    const tasks = JSON.parse(res.body).tasks;
    expect(tasks).toHaveLength(2);
    // The old sev-5 task ranks first and is kept; a date-first Limit would have
    // dropped it in favor of the two newest low-severity tasks.
    expect(tasks[0].taskId).toBe("t-old-high");
    expect(tasks[1].taskId).toBe("t-new-low-1");
  });

  it("warns (does not silently truncate) when the partition exceeds one page", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    send.mockResolvedValueOnce({
      Items: [
        { taskId: "t1", severity: 3, createdAt: "2026-08-19T00:00:00.000Z" },
      ],
      LastEvaluatedKey: { gsi2pk: "SITE#site-1#TASK#open" },
    });
    send.mockResolvedValueOnce({
      Responses: { "gnp-test-app": [{ taskId: "t1", status: "open" }] },
    });

    const res = await invoke(readEvent({ siteClaim: "site-1" }));

    expect(res.statusCode).toBe(200);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("SITE#site-1#TASK#open exceeded one page"),
    );
    warn.mockRestore();
  });
});

describe("get311RequestDetail", () => {
  beforeEach(() => {
    send.mockReset();
    process.env.S3_UPLOAD_BUCKET = "bucket";
    process.env.SQS_QUEUE_URL = "queue";
    process.env.DYNAMO_TABLE = "gnp-test-app";
    process.env.SF311_CREATESR_URL = "https://hub.test/create";
    process.env.SF311_AGENCY_LOOKUP_URL = "https://hub.test/lookup";
    process.env.SF311_GET_REQUEST_URL =
      "https://hub.test/get_request_by_srnum/{mysr}";
    process.env.SF311_BASIC_AUTH_USER = "user";
    process.env.SF311_BASIC_AUTH_PASS = "pass";
  });

  it("does not call 311 unless the site-scoped task owns the request number", async () => {
    send.mockResolvedValueOnce({
      Item: { taskId: "task-1", appActionResults: [] },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const event = /** @type {any} */ ({
      ...readEvent({ siteClaim: "site-1" }),
      pathParameters: { taskId: "task-1", srNum: "someone-elses-ticket" },
    });
    const response = await /** @type {any} */ (
      get311RequestDetail(event, /** @type {any} */ ({}), () => {})
    );
    expect(response.statusCode).toBe(404);
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetCommand);
    expect(send.mock.calls[0][0].input.Key).toEqual({
      pk: "SITE#site-1",
      sk: "TASK#task-1",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("shares concurrent lookups per site-owned ticket", async () => {
    const ownedTasks = ["task-1", "task-2", "task-1", "task-2"].map(
      (taskId, index) => ({
        Item: {
          taskId,
          appActionResults: [
            {
              code: "create_311_ticket",
              payload: { tickets: [{ srNum: index % 2 ? "SR-2" : "SR-1" }] },
            },
          ],
        },
      }),
    );
    send.mockResolvedValue({});
    for (const result of ownedTasks) send.mockResolvedValueOnce(result);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              return_code: 0,
              CreateSR_Request: [
                { SRNum: "SR-1", Status: "9" },
                { SRNum: "SR-2", Status: "5" },
              ],
            },
          }),
          { status: 200 },
        ),
    );
    const event = /** @type {any} */ ({
      ...readEvent({ siteClaim: "site-1" }),
      body: JSON.stringify({
        requests: [
          { taskId: "task-1", srNum: "SR-1" },
          { taskId: "task-2", srNum: "SR-2" },
        ],
      }),
    });

    const [response, concurrentResponse] = await Promise.all([
      /** @type {any} */ (
        get311RequestDetails(event, /** @type {any} */ ({}), () => {})
      ),
      /** @type {any} */ (
        get311RequestDetails(event, /** @type {any} */ ({}), () => {})
      ),
    ]);

    expect(response.statusCode).toBe(200);
    expect(concurrentResponse.statusCode).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(JSON.parse(response.body).requests).toMatchObject([
      { taskId: "task-1", request: { status: "Open" } },
      { taskId: "task-2", request: { status: "In progress" } },
    ]);
    fetchSpy.mockRestore();
  });
});

it("reads fresh simulator statuses on consecutive requests while leaving the production cache separate", async () => {
  send.mockReset();
  vi.stubEnv("DYNAMO_TABLE", "gnp-test-app");
  vi.stubEnv("S3_UPLOAD_BUCKET", "bucket");
  vi.stubEnv("SQS_QUEUE_URL", "queue");
  vi.stubEnv(
    "SF311_GET_REQUEST_URL",
    "http://127.0.0.1:3999/get_request_by_srnum/{mysr}",
  );
  vi.stubEnv("SF311_BASIC_AUTH_USER", "local");
  vi.stubEnv("SF311_BASIC_AUTH_PASS", "local");
  send.mockResolvedValue({
    Item: {
      taskId: "task-1",
      appActionResults: [
        {
          code: "create_311_ticket",
          payload: { tickets: [{ srNum: "SR-1" }] },
        },
      ],
    },
  });
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  for (const status of ["6", "4"])
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: {
            return_code: 0,
            CreateSR_Request: [
              {
                SRNum: "SR-1",
                Status: status,
                ...(status === "4" ? { ClosedReason: "8" } : {}),
              },
            ],
          },
        }),
        { status: 200 },
      ),
    );
  try {
    const event = {
      ...readEvent({ siteClaim: "site-1", query: undefined }),
      body: JSON.stringify({ requests: [{ taskId: "task-1", srNum: "SR-1" }] }),
    };
    const results = [];
    for (let i = 0; i < 2; i++) {
      const response = await get311RequestDetails(
        event,
        /** @type {any} */ ({}),
        () => {},
      );
      if (!response || typeof response !== "object" || !("body" in response)) {
        throw new Error("Expected an HTTP response with a JSON body");
      }
      expect(response.statusCode).toBe(200);
      results.push(JSON.parse(String(response.body)).requests[0].request);
    }
    expect(results.map((r) => r.status)).toEqual(["On hold", "Closed"]);
    expect(results[1].closedReason).toBe("8");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  } finally {
    fetchSpy.mockRestore();
    vi.unstubAllEnvs();
  }
});

describe("simulated 311 status endpoints", () => {
  const srNum = "SIM-test";
  const ticket = {
    srNum,
    deliveryMode: "simulated",
    submittedAt: "2026-10-30T12:00:00.000Z",
    closesAt: "2026-10-30T12:05:00.000Z",
    closedReason: "1",
  };
  const task = {
    taskId: "task-1",
    appActionResults: [
      {
        code: "create_311_ticket",
        status: "submitted",
        payload: { tickets: [ticket] },
      },
    ],
  };
  beforeEach(() => {
    send.mockReset().mockResolvedValue({ Item: task });
    vi.stubEnv("DYNAMO_TABLE", "table");
    vi.stubEnv("S3_UPLOAD_BUCKET", "bucket");
    vi.stubEnv("SQS_QUEUE_URL", "queue");
    vi.stubEnv(
      "SF311_GET_REQUEST_URL",
      "http://127.0.0.1:3999/get_request_by_srnum/{mysr}",
    );
    vi.stubEnv("SF311_BASIC_AUTH_USER", "local");
    vi.stubEnv("SF311_BASIC_AUTH_PASS", "local");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-30T12:05:00.000Z"));
  });
  it("serves owned simulated details without the City feed", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      const response = await /** @type {any} */ (
        get311RequestDetail(
          /** @type {any} */ ({
            ...readEvent({ siteClaim: "site-1" }),
            pathParameters: { taskId: "task-1", srNum },
          }),
          /** @type {any} */ ({}),
          () => {},
        )
      );
      expect(JSON.parse(response.body).request).toMatchObject({
        status: "Closed",
        closedReason: "1",
        closureReason: "Resolved",
      });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
  it("distinguishes a complete upstream outage from a successful empty result", async () => {
    const pair = { taskId: "real", srNum: "REAL-1" };
    send.mockResolvedValue({
      Item: {
        taskId: pair.taskId,
        appActionResults: [
          { code: "create_311_ticket", payload: { tickets: [pair] } },
        ],
      },
    });
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(
        Response.json({ data: { return_code: 0, CreateSR_Request: [] } }),
      );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const load = async () =>
      /** @type {any} */ (
        await get311RequestDetails(
          /** @type {any} */ ({
            ...readEvent({ siteClaim: "site-1" }),
            body: JSON.stringify({ requests: [pair] }),
          }),
          /** @type {any} */ ({}),
          () => {},
        )
      );
    try {
      expect((await load()).statusCode).toBe(503);
      const empty = await load();
      expect(empty.statusCode).toBe(200);
      expect(JSON.parse(empty.body)).toEqual({ requests: [] });
    } finally {
      fetch.mockRestore();
      logged.mockRestore();
    }
  });
  it.each([
    [undefined, "2026-11-01T12:00:00.000Z"],
    ["policy-synthetic", undefined],
  ])(
    "only applies the bundled deadline to legacy tasks (%s)",
    async (policyVersion, expectedResponseAt) => {
      send.mockResolvedValueOnce({
        Item: { ...task, ruleId: "LITTER-1", policyVersion },
      });
      try {
        const response = await /** @type {any} */ (
          get311RequestDetail(
            /** @type {any} */ ({
              ...readEvent({ siteClaim: "site-1" }),
              pathParameters: { taskId: "task-1", srNum },
            }),
            /** @type {any} */ ({}),
            () => {},
          )
        );
        expect(response.statusCode).toBe(200);
        expect(JSON.parse(response.body).request.expectedResponseAt).toBe(
          expectedResponseAt,
        );
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([false, true])(
    "preserves simulated batch results during a City failure (mixed=%s)",
    async (mixed) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const failure = new TypeError("Upstream response contains private data");
      failure.stack = `${failure.name}: ${failure.message}\n    at fetchCityStatus (sf311-status.js:42:7)`;
      const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(failure);
      if (mixed)
        send.mockResolvedValueOnce({ Item: task }).mockResolvedValueOnce({
          Item: {
            taskId: "real",
            appActionResults: [
              {
                code: "create_311_ticket",
                payload: { tickets: [{ srNum: "REAL-1" }] },
              },
            ],
          },
        });
      try {
        const response = await /** @type {any} */ (
          get311RequestDetails(
            /** @type {any} */ ({
              ...readEvent({ siteClaim: "site-1" }),
              body: JSON.stringify({
                requests: [
                  { taskId: "task-1", srNum },
                  ...(mixed ? [{ taskId: "real", srNum: "REAL-1" }] : []),
                ],
              }),
            }),
            /** @type {any} */ ({}),
            () => {},
          )
        );
        expect(response.statusCode).toBe(200);
        expect(JSON.parse(response.body).requests).toMatchObject([
          {
            taskId: "task-1",
            request: { status: "Closed", closedReason: "1" },
          },
        ]);
        expect(fetch).toHaveBeenCalledTimes(mixed ? 1 : 0);
        expect(logged).toHaveBeenCalledTimes(mixed ? 1 : 0);
        if (mixed) {
          expect(JSON.parse(response.body).unavailable).toEqual([
            { taskId: "real", srNum: "REAL-1" },
          ]);
          const entry = JSON.parse(logged.mock.calls[0][0]);
          expect(entry).toMatchObject({
            name: "Sf311Error",
            message: "City ticket status unavailable",
          });
          // Network failures are normalized at the client boundary; preserve
          // that failure location without exposing the original fetch message.
          expect(entry.stack).toMatch(
            /at fetchSf311 \(.*sf311-client\.js:\d+:\d+\)/,
          );
          expect(logged.mock.calls[0][0]).not.toContain(failure.message);
        }
      } finally {
        logged.mockRestore();
        fetch.mockRestore();
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    },
  );
});

it("filters stale open-index entries using current site-owned task rows before ranking", async () => {
  send.mockReset();
  process.env.DYNAMO_TABLE = "gnp-test-app";
  send.mockResolvedValueOnce({
    Items: [{ taskId: "done" }, { taskId: "dismissed" }, { taskId: "live" }],
  });
  send.mockResolvedValueOnce({
    Responses: {
      "gnp-test-app": [
        { taskId: "done", status: "completed" },
        { taskId: "dismissed", status: "superseded" },
        { taskId: "live", status: "open" },
      ],
    },
  });
  const result = await invoke(
    readEvent({ siteClaim: "site-1", query: { limit: "1" } }),
  );
  expect(
    JSON.parse(result.body).tasks.map((/** @type {any} */ task) => task.taskId),
  ).toEqual(["live"]);
  expect(send.mock.calls[1][0]).toBeInstanceOf(BatchGetCommand);
  expect(send.mock.calls[1][0].input.RequestItems["gnp-test-app"]).toEqual({
    Keys: ["done", "dismissed", "live"].map((id) => ({
      pk: "SITE#site-1",
      sk: `TASK#${id}`,
    })),
    ConsistentRead: true,
  });
});

it("hides a durably dismissed task even while task cleanup is awaiting a retry", async () => {
  send.mockReset();
  process.env.DYNAMO_TABLE = "gnp-test-app";
  send.mockResolvedValueOnce({ Items: [{ taskId: "dismissed" }] });
  send.mockResolvedValueOnce({
    Responses: {
      "gnp-test-app": [
        {
          taskId: "dismissed",
          status: "open",
          checkId: "check",
          conditionId: "c",
          sourceArtifactIds: ["artifact"],
        },
      ],
    },
  });
  send.mockResolvedValueOnce({
    Responses: {
      "gnp-test-app": [
        {
          sk: "ISSUE_DELETION#check:artifact:c",
          dismissedAt: "2026-10-29T12:00:00Z",
        },
      ],
    },
  });
  const result = await invoke(readEvent({ siteClaim: "site-1" }));
  expect(JSON.parse(result.body).tasks).toEqual([]);
});

it("includes evidence type for text and photo tasks without inventing a type for missing artifacts", async () => {
  process.env.DYNAMO_TABLE = "gnp-test-app";
  const tasks = ["text", "photo", "missing"].map((id) => ({
    taskId: id,
    checkId: "check",
    sourceArtifactIds: [id],
    status: "open",
  }));
  send.mockReset();
  send.mockImplementation(async (command) => {
    if (command instanceof QueryCommand) return { Items: tasks };
    if (command instanceof BatchGetCommand) {
      const keys = command.input.RequestItems?.["gnp-test-app"].Keys || [];
      const rows = keys[0].sk.startsWith("TASK#")
        ? tasks
        : keys[0].sk.startsWith("CHECK#")
          ? [
              {
                sk: "CHECK#check#ART#text",
                artifactId: "text",
                contentType: "text/plain",
                text: "Synthetic description",
              },
              {
                sk: "CHECK#check#ART#photo",
                artifactId: "photo",
                contentType: "image/jpeg",
              },
            ]
          : [];
      return { Responses: { "gnp-test-app": rows } };
    }
    return {};
  });
  const response = JSON.parse(
    (await invoke(readEvent({ siteClaim: "site-1" }))).body,
  );
  expect(
    response.tasks.find((/** @type {any} */ task) => task.taskId === "text")
      .evidence,
  ).toMatchObject({
    kind: "text",
    artifactId: "text",
    text: "Synthetic description",
  });
  expect(
    response.tasks.find((/** @type {any} */ task) => task.taskId === "photo")
      .evidence.kind,
  ).toBe("photo");
  expect(
    response.tasks.find((/** @type {any} */ task) => task.taskId === "missing")
      .evidence,
  ).toBeUndefined();
  expect(
    response.tasks.find((/** @type {any} */ task) => task.taskId === "photo")
      .evidence.mediaPath,
  ).toBeUndefined();
});

it("puts viewer media paths on photo evidence when media cookies are on", async () => {
  process.env.DYNAMO_TABLE = "gnp-test-app";
  vi.stubEnv("MEDIA_KEY_PAIR_ID", "K2EXAMPLE");
  vi.stubEnv("MEDIA_SIGNING_KEY_SECRET_ARN", "arn:secret");
  vi.stubEnv("PROVIDER_APP_URL", "https://app.example.org/");
  const task = {
    taskId: "photo",
    checkId: "check",
    sourceArtifactIds: ["photo"],
    status: "open",
  };
  send.mockReset();
  send.mockImplementation(async (command) => {
    if (command instanceof QueryCommand) return { Items: [task] };
    if (command instanceof BatchGetCommand) {
      const keys = command.input.RequestItems?.["gnp-test-app"].Keys || [];
      const rows = keys[0].sk.startsWith("TASK#")
        ? [task]
        : [
            {
              sk: "CHECK#check#ART#photo",
              artifactId: "photo",
              contentType: "image/jpeg",
              s3Key: "checks/site-1/check/photo",
              thumbS3Key: "checks/site-1/check/photo.thumb.webp",
            },
          ];
      return { Responses: { "gnp-test-app": rows } };
    }
    return {};
  });
  try {
    const response = JSON.parse(
      (await invoke(readEvent({ siteClaim: "site-1" }))).body,
    );
    expect(response.tasks[0].evidence).toMatchObject({
      kind: "photo",
      mediaPath: "/checks/site-1/check/photo",
      thumbnailPath: "/checks/site-1/check/photo.thumb.webp",
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([2000, 3000])(
  "bounds 50 lookups at %i ms, defers only outstanding tickets and serves warm history",
  async (latency) => {
    vi.useFakeTimers();
    vi.stubEnv("DYNAMO_TABLE", "table");
    vi.stubEnv("S3_UPLOAD_BUCKET", "uploads");
    vi.stubEnv("SQS_QUEUE_URL", "queue");
    vi.stubEnv(
      "SF311_GET_REQUEST_URL",
      "https://hub.example.test/get_request_by_srnum/{mysr}",
    );
    vi.stubEnv("SF311_BASIC_AUTH_USER", "test");
    vi.stubEnv("SF311_BASIC_AUTH_PASS", "test");
    const requests = Array.from({ length: 50 }, (_, i) => ({
      taskId: "t" + i,
      srNum: String(i + 100),
    }));
    const rows = new Map(
      requests.map(({ taskId, srNum }) => [
        "TASK#" + taskId,
        {
          taskId,
          appActionResults: [
            { code: "create_311_ticket", payload: { tickets: [{ srNum }] } },
          ],
        },
      ]),
    );
    send.mockReset().mockImplementation(async ({ input }) => {
      if (input.Item) rows.set(input.Item.sk, input.Item);
      return { Item: rows.get(input.Key?.sk) };
    });
    let active = 0,
      peak = 0;
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url) => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, latency));
        active--;
        return Response.json({
          data: {
            return_code: "0",
            CreateSR_Request: [
              { SRNum: String(url).split("/").pop(), Status: "9" },
            ],
          },
        });
      });
    const load = async (pairs = requests) => {
      const response = await get311RequestDetails(
        /** @type {any} */ ({
          ...readEvent({ siteClaim: "site-1" }),
          body: JSON.stringify({ requests: pairs }),
        }),
        /** @type {any} */ ({}),
        () => {},
      );
      return JSON.parse(/** @type {any} */ (response).body);
    };
    try {
      const cold = load();
      await vi.advanceTimersByTimeAsync(0);
      // The last cache read must not wait for the first eight HUB calls.
      expect(
        send.mock.calls.some(
          ([command]) => command.input.Key?.sk === "SF311#149",
        ),
      ).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(8);
      await vi.advanceTimersByTimeAsync(15000);
      const page = await cold;
      if (latency === 3000) {
        expect(page.requests).toHaveLength(40);
        expect(page.deferred).toEqual(requests.slice(40));
        const retry = load(page.deferred);
        await vi.advanceTimersByTimeAsync(6000);
        expect((await retry).requests).toHaveLength(10);
      } else expect(page.requests).toHaveLength(50);
      expect(peak).toBe(8);
      expect((await load()).requests).toHaveLength(50);
      expect(fetch).toHaveBeenCalledTimes(50);
    } finally {
      fetch.mockRestore();
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  },
);
