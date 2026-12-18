import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { ticketDetail, freshServiceRequest } from "./sf311-cache.js";
import { createSf311Client } from "./sf311-client.js";
const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../db.js", () => ({ ddb: { send } }));
const config = {
  dynamoTable: "table",
  queueUrl: "queue",
  uploadBucket: "uploads",
  sf311GetRequestUrl: "https://hub.example.test/get_request_by_srnum/{mysr}",
  sf311BasicAuthUser: "test",
  sf311BasicAuthPass: "test",
};
const task = {
  taskId: "t",
  createdAt: "2026-11-01T01:00:00Z",
  maxAcceptableResponseHours: 1,
};
const scope = { tableName: "table", taskId: "t", siteId: "s" };
const read = () => ticketDetail(config, "s", task, "22");
const fetchMock = vi.fn();
const response = (status = "9") =>
  Response.json({
    data: {
      return_code: "0",
      CreateSR_Request: [
        {
          SRNum: "22",
          Status: "1",
          Current_Status: status,
          Current_ResponsibleAgency: "3",
          CustomerName: "PRIVATE",
        },
      ],
      UpdateSR_Request: [
        { SRNum: "33", UpdateType: "11", EffectiveDate: task.createdAt },
        {
          SRNum: "22",
          UpdateType: "8",
          TextSubType: "https://private.example/photo",
        },
        {
          SRNum: "22",
          UpdateType: "5",
          Notes: "Work started",
          EffectiveDate: task.createdAt,
        },
        {
          SRNum: "22",
          UpdateType: "5",
          Notes: "https://private.example",
          EffectiveDate: task.createdAt,
        },
        {
          SRNum: "22",
          UpdateType: "11",
          ReturnCode: "21",
          EffectiveDate: task.createdAt,
        },
      ],
    },
  });
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-01T01:59:00Z"));
  vi.stubGlobal(
    "fetch",
    fetchMock.mockReset().mockImplementation(async () => response()),
  );
  /** @type {Record<string,any> | undefined} */
  let item;
  send.mockReset().mockImplementation(async (command) => {
    if (command instanceof PutCommand) item = command.input.Item;
    return { Item: item };
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it("joins just the requested successful updates and caches only display data", async () => {
  const detail = await read();
  expect(detail).toMatchObject({
    status: "Open",
    responseOverdue: false,
    assignedAgency: "Department of Public Works (DPW)",
  });
  expect(detail?.events.some((e) => e.description === "Work started")).toBe(
    true,
  );
  expect(fetchMock).toHaveBeenCalledWith(
    "https://hub.example.test/get_request_by_srnum/22",
    expect.objectContaining({ method: "GET" }),
  );
  const item = send.mock.calls[1][0].input.Item;
  expect(item).toMatchObject({ pk: "SITE#s", sk: "SF311#22", taskId: "t" });
  expect(JSON.stringify(item)).not.toMatch(
    /PRIVATE|private.example|CustomerName/,
  );
  vi.advanceTimersByTime(120000);
  expect(await read()).toMatchObject({ responseOverdue: true });
  expect(fetchMock).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(180000);
  fetchMock.mockRejectedValueOnce(new TypeError("offline"));
  expect(await read()).toMatchObject({
    stale: true,
    refreshedAt: detail?.refreshedAt,
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
it("bypasses fresh cache for evidence and refreshes the closed summary", async () => {
  await read();
  fetchMock.mockResolvedValueOnce(response("4"));
  const evidence = await freshServiceRequest(
    createSf311Client({ config }),
    "22",
    scope,
  );
  expect(evidence.record?.Updates[0].TextSubType).toBe(
    "https://private.example/photo",
  );
  vi.advanceTimersByTime(3600000);
  expect(await read()).toMatchObject({ status: "Closed" });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(23 * 3600000);
  expect(await read()).toMatchObject({ status: "Open" });
});
it("does not use another task's cache or suppress a fresh match on a failed cache write", async () => {
  send.mockImplementation(async (command) => {
    if (command instanceof GetCommand)
      return {
        Item: {
          taskId: "other",
          record: { SRNum: "22", Status: "4" },
          fetchedAt: new Date().toISOString(),
        },
      };
    throw Error("write unavailable");
  });
  expect(await read()).toMatchObject({ status: "Open" });
  expect(fetchMock).toHaveBeenCalledOnce();
});
it("skips oversized items and never replaces history with a failed HUB result", async () => {
  const record = {
    SRNum: "22",
    Status: "9",
    Updates: [{ UpdateType: "5", Notes: "x".repeat(400000) }],
  };
  expect(
    (
      await freshServiceRequest(
        { getServiceRequest: async () => record },
        "22",
        scope,
      )
    ).record,
  ).toBe(record);
  expect(send).not.toHaveBeenCalled();
  await read();
  vi.advanceTimersByTime(300001);
  for (const data of [
    { return_code: "0" },
    { return_code: "21" },
    { return_code: "0", CreateSR_Request: [{ SRNum: "33" }] },
  ]) {
    fetchMock.mockResolvedValueOnce(Response.json({ data }));
    expect(await read()).toMatchObject({ status: "Open", stale: true });
  }
  expect(send.mock.calls.filter(([c]) => c instanceof PutCommand)).toHaveLength(
    1,
  );
});

it("renders HUBWEB's offset-labelled Pacific clocks and preserves precise event order", async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({
      data: {
        return_code: "0",
        CreateSR_Request: [
          {
            SRNum: "22",
            Current_Status: "4",
            SourceAgencyReceiveDate: "2026-01-08T09:20:00.000+00:00",
          },
        ],
        UpdateSR_Request: [
          {
            SRNum: "22",
            UpdateType: "11",
            EffectiveDate: "2026-01-08T10:30:00.21+00:00",
            NumericSubType: "1",
          },
        ],
      },
    }),
  );
  const detail = await read();
  expect(detail?.submittedAt).toBe("2026-01-08T17:20:00.000Z");
  expect(detail?.events[0]).toMatchObject({
    kind: "resolved",
    occurredAt: "2026-01-08T18:30:00.210Z",
  });
});

it("preserves closed history on incomplete matching replies while still returning raw delivery evidence", async () => {
  fetchMock.mockResolvedValueOnce(response("4"));
  const closed = await read();
  expect(closed?.status).toBe("Closed");
  vi.advanceTimersByTime(86400001);
  for (const ticket of [{ SRNum: "22" }, { SRNum: "22", Status: "999" }]) {
    fetchMock.mockResolvedValueOnce(
      Response.json({ data: { return_code: 0, CreateSR_Request: [ticket] } }),
    );
    expect(await read()).toMatchObject({
      status: "Closed",
      events: closed?.events,
      refreshedAt: closed?.refreshedAt,
      stale: true,
    });
  }
  const record = {
    SRNum: "22",
    Updates: [
      { UpdateType: "8", TextSubType: "https://media.example.test/photo" },
    ],
  };
  expect(
    (
      await freshServiceRequest(
        { getServiceRequest: async () => record },
        "22",
        scope,
      )
    ).record,
  ).toBe(record);
  expect(
    send.mock.calls.filter(([command]) => command instanceof PutCommand),
  ).toHaveLength(1);
});
