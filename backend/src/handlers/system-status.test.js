import { beforeEach, describe, it, expect, vi } from "vitest";
const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../db.js", () => ({ ddb: { send } }));
vi.mock("../config.js", () => ({
  getDynamoTableName: () => "table",
  getConfig: () => ({ uploadBucket: "bucket" }),
}));
vi.mock("../s3.js", () => ({
  presignGet: vi.fn(async () => "https://example.test/photo"),
}));
import { presignGet } from "../s3.js";
import {
  get311Recovery,
  getSystemStatus,
  getStatusEntries,
  getStatusMedia,
  getStatusDuplicate,
} from "./system-status.js";
const event = (role = "compliance-supervisor", extra = {}) =>
  /** @type {any} */ ({
    requestContext: {
      authorizer: { jwt: { claims: { "cognito:groups": role } } },
    },
    ...extra,
  });
const invoke = (/** @type {any} */ fn, /** @type {any} */ ev) =>
  fn(ev, {}, () => {});
beforeEach(() => {
  send.mockReset();
  vi.useRealTimers();
});
describe("supervisor system status", () => {
  it.each([
    get311Recovery,
    getSystemStatus,
    getStatusEntries,
    getStatusMedia,
    getStatusDuplicate,
  ])("rejects manager requests before touching data", async (handler) => {
    const result = await invoke(handler, event("compliance-manager"));
    expect(result.statusCode).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });
  it("does not present uninitialized reporting as zero", async () => {
    send.mockResolvedValue({});
    expect((await invoke(getSystemStatus, event())).statusCode).toBe(503);
  });
  it("includes inactive sites, pending analysis, all directory pages and final retry outcomes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-24T18:30:00Z"));
    send.mockImplementation(async (command) => {
      const input = command.input;
      if (input.Key?.pk === "SYSTEM#STATUS")
        return { Item: { ready: true, trackingSince: "2026-10-20T00:00:00Z" } };
      if (input.RequestItems?.table.Keys[0].sk === "#META") {
        expect(input.RequestItems.table.Keys).toEqual([
          { pk: "SITE#inactive", sk: "#META" },
        ]);
        return {
          Responses: {
            table: [{ pk: "SITE#inactive", providerName: "Legacy Provider" }],
          },
        };
      }
      if (input.RequestItems)
        return {
          Responses: {
            table: [{ checkId: "c", artifactId: "a", status: "analyzed" }],
          },
        };
      const pk = input.ExpressionAttributeValues?.[":pk"];
      if (pk === "STATUS_SITES")
        return input.ExclusiveStartKey
          ? {
              Items: [
                { siteId: "inactive", name: "Inactive", status: "inactive" },
              ],
            }
          : {
              Items: [
                {
                  siteId: "one",
                  name: "One",
                  providerName: "Example Provider",
                },
              ],
              LastEvaluatedKey: { pk, sk: "one" },
            };
      if (pk === "STATUS#one")
        return {
          Items: ["a", "b"].map((artifactId) => ({
            kind: "submissions",
            at: "2026-10-24T18:00:00Z",
            checkId: "c",
            artifactId,
          })),
        };
      return { Items: [] };
    });
    const result = JSON.parse((await invoke(getSystemStatus, event())).body);
    expect(result.sites).toMatchObject([
      { siteId: "one", providerName: "Example Provider" },
      { siteId: "inactive", providerName: "Legacy Provider" },
    ]);
    expect(result.network).toEqual({ state: "orange", percent: 50 });
    expect(result.analysis).toEqual({ state: "green", percent: 100 });
    expect(result.pending).toBe(1);
    expect(result.start).toBe("2026-10-24T07:00:00.000Z");
  });
  it("counts network activity only since Pacific midnight, including its boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-24T18:30:00Z"));
    send.mockImplementation(async (command) => {
      const input = command.input;
      if (input.Key?.pk === "SYSTEM#STATUS") return { Item: { ready: true } };
      if (input.RequestItems) return { Responses: { table: [] } };
      const values = input.ExpressionAttributeValues;
      if (values?.[":pk"] === "STATUS_SITES")
        return { Items: [{ siteId: "yesterday" }, { siteId: "today" }] };
      expect(values[":from"]).toBe("2026-10-24T07:00:00.000Z");
      const at =
        values[":pk"] === "STATUS#yesterday"
          ? "2026-10-24T06:59:59.999Z"
          : "2026-10-24T07:00:00.000Z";
      return {
        Items:
          at >= values[":from"]
            ? [{ kind: "submissions", at, checkId: "c", artifactId: "a" }]
            : [],
      };
    });
    const result = JSON.parse((await invoke(getSystemStatus, event())).body);
    expect(result.network).toEqual({ state: "orange", percent: 50 });
    expect(result.sites[0].active).toBe(false);
    expect(result.sites[1].active).toBe(true);
    expect(result.sites[0].counts.submissions).toBe(0);
    expect(result.sites[1].counts.submissions).toBe(1);
    expect(result.sites[1].submissionHours[0]).toBe(1);
  });
  it("continues past empty filtered pages and preserves the final cursor", async () => {
    const at = new Date().toISOString();
    send
      .mockResolvedValueOnce({ Item: { siteId: "one" } })
      .mockResolvedValueOnce({
        Items: [],
        LastEvaluatedKey: { pk: "STATUS#one", sk: at + "#actions#a" },
      })
      .mockResolvedValueOnce({
        Items: [{ sk: at + "#duplicates#d", at, taskId: "d" }],
      });
    const result = JSON.parse(
      (
        await invoke(
          getStatusEntries,
          event(undefined, {
            pathParameters: { siteId: "one", kind: "duplicates" },
          }),
        )
      ).body,
    );
    expect(result.entries).toHaveLength(1);
    expect(result.cursor).toBeNull();
    expect(send.mock.calls[2][0].input.ExclusiveStartKey.sk).toBe(
      at + "#actions#a",
    );
  });
  it("bounds sparse-page reads and returns a resumable cursor", async () => {
    const cursor = {
      pk: "STATUS#one",
      sk: new Date().toISOString() + "#actions#a",
    };
    send
      .mockResolvedValueOnce({ Item: { siteId: "one" } })
      .mockResolvedValue({ Items: [], LastEvaluatedKey: cursor });
    const result = JSON.parse(
      (
        await invoke(
          getStatusEntries,
          event(undefined, {
            pathParameters: { siteId: "one", kind: "duplicates" },
          }),
        )
      ).body,
    );
    expect(send).toHaveBeenCalledTimes(6);
    expect(result.entries).toEqual([]);
    expect(
      JSON.parse(Buffer.from(result.cursor, "base64url").toString()),
    ).toEqual(cursor);
  });
  it("returns media expiry so cached thumbnails can be renewed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-24T18:00:00Z"));
    send.mockResolvedValue({
      Item: { thumbS3Key: "thumb", s3Key: "original" },
    });
    const result = JSON.parse(
      (
        await invoke(
          getStatusMedia,
          event(undefined, {
            pathParameters: { siteId: "one", checkId: "c", artifactId: "a" },
            queryStringParameters: { thumbnail: "true" },
          }),
        )
      ).body,
    );
    expect(result.urlExpiresAt).toBe("2026-10-24T18:05:00.000Z");
  });
  it.each([
    ["full size", undefined, { thumbS3Key: "thumb" }, "photo.heic.display.jpg"],
    ["a missing thumbnail", "true", {}, "photo.heic.display.jpg"],
    ["a thumbnail", "true", { thumbS3Key: "thumb" }, "thumb"],
  ])(
    "signs a HEIC photo's display copy for %s",
    async (_name, thumbnail, extra, key) => {
      vi.mocked(presignGet).mockClear();
      send.mockResolvedValue({
        Item: {
          s3Key: "photo.heic",
          displayS3Key: "photo.heic.display.jpg",
          ...extra,
        },
      });
      await invoke(
        getStatusMedia,
        event(undefined, {
          pathParameters: { siteId: "one", checkId: "c", artifactId: "a" },
          queryStringParameters: thumbnail ? { thumbnail } : {},
        }),
      );
      expect(vi.mocked(presignGet).mock.calls[0][0].key).toBe(key);
    },
  );
  it("rejects pagination cursors crossing sites", async () => {
    send.mockResolvedValue({ Item: { siteId: "one" } });
    const cursor = Buffer.from(
      JSON.stringify({ pk: "STATUS#other", sk: "x" }),
    ).toString("base64url");
    const result = await invoke(
      getStatusEntries,
      event(undefined, {
        pathParameters: { siteId: "one", kind: "submissions" },
        queryStringParameters: { cursor },
      }),
    );
    expect(result.statusCode).toBe(400);
  });
});

describe("311 recovery", () => {
  it("refreshes only the requested task and includes failures from other jobs", async () => {
    send.mockImplementation(async ({ input }) => {
      if (input.Key?.pk === "SYSTEM#STATUS") return { Item: { ready: true } };
      if (input.Key?.pk === "STATUS_SITES")
        return { Item: { siteId: "one", name: "Sample" } };
      if (input.RequestItems) return { Responses: { table: [] } };
      expect(input.ExpressionAttributeValues[":prefix"]).toBe(
        "SF311_JOB#task#",
      );
      return {
        Items: [
          {
            sk: "SF311_JOB#task#recovery-a",
            recoveryAction: "photo",
            status: "complete",
          },
          {
            sk: "SF311_JOB#task#note-id",
            status: "failed",
            trigger: "city_note",
          },
        ],
      };
    });
    const response = await invoke(
      get311Recovery,
      event(undefined, {
        queryStringParameters: { siteId: "one", taskId: "task" },
      }),
    );
    expect(JSON.parse(response.body).cases[0]).toMatchObject({
      activeJobIds: ["SF311_JOB#task#note-id"],
      failures: ["noteUnknown"],
    });
  });
  it("checks completed filing history without adding it to the failure timeline", async () => {
    const request = event("compliance-supervisor,sf311-recovery");
    request.requestContext.authorizer.jwt.claims.sub = "sample";
    const ticket = {
      serviceCode: "1.2.3",
      sourceRequestId: "first",
      responsibleAgency: "76",
      creationState: "pending",
    };
    const filing = {
      code: "create_311_ticket",
      payload: {
        executionTrigger: "task_created",
        resolvedServiceCodes: ["1.2.3", "2.3.4"],
        tickets: [ticket],
      },
    };
    const history = structuredClone(filing);
    send.mockImplementation(async ({ input }) => {
      if (input.Key) return { Item: { ready: true } };
      if (input.RequestItems)
        return {
          Responses: {
            table: [
              {
                sk: "TASK#task",
                taskId: "task",
                status: "open",
                appActionResults: [filing],
              },
            ],
          },
        };
      if (input.ExpressionAttributeValues[":pk"] === "STATUS_SITES")
        return { Items: [{ siteId: "one", name: "Sample" }] };
      expect(input.FilterExpression).toContain("attribute_exists(#results)");
      return {
        Items: [
          {
            sk: "SF311_JOB#task#created",
            status: "complete",
            results: [history],
          },
          { sk: "SF311_JOB#task#edited", status: "failed", results: [filing] },
        ],
      };
    });
    const readCase = async () =>
      JSON.parse((await invoke(get311Recovery, request)).body).cases[0];
    expect((await readCase()).unavailableReason).toBeUndefined();
    history.payload.tickets.push({
      ...ticket,
      serviceCode: "2.3.4",
      sourceRequestId: "second",
    });
    const blocked = await readCase();
    expect(blocked.unavailableReason).toBe("records");
    expect(blocked.timeline).toHaveLength(1);
  });

  it("reports blocked cases without listing ordinary pending jobs or disclosing locks", async () => {
    const request = event("compliance-supervisor,sf311-recovery");
    request.requestContext.authorizer.jwt.claims.sub = "sample";
    send.mockImplementation(async ({ input }) => {
      if (input.Key) return { Item: { ready: true } };
      if (input.RequestItems)
        return {
          Responses: {
            table: [
              { sk: "TASK#old", taskId: "old", status: "superseded" },
              { sk: "TASK#leased", taskId: "leased", status: "open" },
              { sk: "SF311_LOCK#leased", sf311Lease: "private-lock" },
            ],
          },
        };
      if (input.ExpressionAttributeValues[":pk"] === "STATUS_SITES")
        return { Items: [{ siteId: "one", name: "Sample" }] };
      return {
        Items: [
          ...["old", "leased", "busy", "missing"].map((id) => ({
            sk: `SF311_JOB#${id}#created`,
            status: "failed",
          })),
          { sk: "SF311_JOB#busy#closed", status: "pending" },
          { sk: "SF311_JOB#old#note-id", status: "abandoned" },
          { sk: "SF311_JOB#other#created", status: "pending" },
        ],
      };
    });
    const result = await invoke(get311Recovery, request);
    expect(result.body).not.toContain("private-lock");
    expect(
      JSON.parse(result.body).cases.map((/** @type {any} */ item) => [
        item.taskId,
        item.unavailableReason,
        item.timeline.length,
      ]),
    ).toEqual([
      ["old", "superseded", 1],
      ["leased", "busy", 1],
      ["busy", "busy", 1],
      ["missing", "missing", 1],
    ]);
  });

  it("groups 19 saved jobs into 11 cases across job pages without exposing diagnostics", async () => {
    const samples = [
      ["location", "open"],
      ["location", "open"],
      ["creation", "completed"],
      ["creation", "deleted"],
      ["creation", "completed"],
      ["creation", "open"],
      ["creation", "deleted"],
      ["storage", "deleted"],
      ["storage", "deleted"],
      ["attachmentUnknown", "completed"],
      ["creation", "completed"],
    ];
    const jobs = samples.flatMap(([kind, state], index) => {
      const ticket =
        kind === "location"
          ? { creationState: "rejected" }
          : kind === "creation"
            ? { creationState: "pending" }
            : {
                srNum: "sample-" + index,
                responsibleAgency: "76",
                attachments: [
                  kind === "storage"
                    ? { status: "failed", reason: "private s3:ListBucket" }
                    : { status: "pending" },
                ],
              };
      return (
        state === "open"
          ? ["created"]
          : ["created", state === "deleted" ? "deleted" : "resolved"]
      ).map((phase) => ({
        sk: `SF311_JOB#task${index}#${phase}`,
        status: "retry",
        results: [
          {
            status: "failed",
            reason: kind === "location" ? "22" : "private",
            diagnostics: { body: "private" },
            payload: {
              tickets: [{ ...ticket, sourceRequestId: "ref" + index }],
            },
          },
        ],
      }));
    });
    const tasks = samples.map(([, state], index) => ({
      sk: "TASK#task" + index,
      status: state === "deleted" ? "superseded" : state,
      supersessionReason: state === "deleted" ? "issue_deleted" : undefined,
      description: "private",
    }));
    send.mockImplementation(async (command) => {
      const input = command.input;
      if (input.Key) return { Item: { ready: true } };
      if (input.RequestItems) {
        expect(input.RequestItems.table.Keys).toHaveLength(11);
        return { Responses: { table: tasks } };
      }
      if (input.ExpressionAttributeValues[":pk"] === "STATUS_SITES") {
        expect(input.ExclusiveStartKey).toEqual({
          pk: "STATUS_SITES",
          sk: "previous",
        });
        return {
          Items: [{ siteId: "one", name: "Example" }],
          LastEvaluatedKey: { sk: "one" },
        };
      }
      expect(input.ConsistentRead).toBe(true);
      expect(input.ExpressionAttributeValues[":prefix"]).toBe("SF311_JOB#");
      return input.ExclusiveStartKey
        ? { Items: jobs.slice(3) }
        : { Items: jobs.slice(0, 3), LastEvaluatedKey: { sk: "next" } };
    });
    const response = await invoke(
      get311Recovery,
      event(undefined, { queryStringParameters: { cursor: "previous" } }),
    );
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("private");
    const { cases, cursor } = JSON.parse(response.body);
    expect(cursor).toBe("one");
    expect(cases).toHaveLength(11);
    expect(cases.flatMap((/** @type {any} */ c) => c.timeline)).toHaveLength(
      19,
    );
    expect(cases.map((/** @type {any} */ c) => c.recommendation)).toEqual([
      "location",
      "location",
      "verifyEnded",
      "verifyEnded",
      "verifyEnded",
      "verifyOpen",
      "verifyEnded",
      "cancel",
      "cancel",
      "resolve",
      "verifyEnded",
    ]);
    expect(cases[7].failures).toEqual(["storage"]);
    expect(cases[9].failures).toEqual(["attachmentUnknown"]);
    expect(cases[2].references).toEqual([{ sourceRequestId: "ref2" }]);
  });
  it("rejects malformed directory cursors before reading data", async () => {
    const response = await invoke(
      get311Recovery,
      event(undefined, { queryStringParameters: { cursor: "SITE#other" } }),
    );
    expect(response.statusCode).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });
});

it("keeps missing tasks and rejected notes visible and avoids inferring ownership from another SR", async () => {
  send
    .mockResolvedValueOnce({ Item: { ready: true } })
    .mockResolvedValueOnce({ Items: [{ siteId: "sample" }] })
    .mockResolvedValueOnce({
      Items: [
        { sk: "SF311_JOB#lost#created", status: "retry" },
        {
          sk: "SF311_JOB#note#note-id",
          status: "failed",
          failureReason: "note_rejected",
        },
        {
          sk: "SF311_JOB#photo#deleted",
          status: "retry",
          results: [
            {
              status: "failed",
              reason: "attachment_submission_failed",
              payload: {
                tickets: [{ srNum: "example", responsibleAgency: "other" }],
              },
            },
          ],
        },
      ],
    })
    .mockResolvedValueOnce({
      Responses: {
        table: [
          {
            sk: "TASK#note",
            status: "completed",
            appActionResults: [
              { payload: { tickets: [{ srNum: "SIM-sample" }] } },
            ],
          },
          {
            sk: "TASK#photo",
            status: "superseded",
            supersessionReason: "issue_deleted",
          },
        ],
      },
    });
  const response = await invoke(get311Recovery, event());
  expect(JSON.parse(response.body).cases).toMatchObject([
    { state: "missing", recommendation: "review" },
    { failures: ["noteRejected"], references: [], recommendation: "update" },
    { state: "deleted", recommendation: "inspect" },
  ]);
});
