import { afterEach, expect, it, vi } from "vitest";
import sharp from "sharp";
import { candidatesForPhoto, verifyPhoto } from "./site-exceptions.js";

const { send, compare } = vi.hoisted(() => ({
  send: vi.fn(),
  compare: vi.fn(),
}));
vi.mock("../db.js", () => ({ ddb: { send } }));
vi.mock("../config.js", () => ({ getConfig: () => ({}) }));
vi.mock("./api-key.js", () => ({ getAnalyzerApiKey: async () => "fixture" }));
vi.mock("./exception-media.js", () => ({
  openImage: async () => Buffer.from("image"),
}));
vi.mock("./duplicates/comparison-client.js", () => ({
  createComparisonClient: () => compare,
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  send.mockReset();
  compare.mockReset();
});

function deferred() {
  /** @type {(value: unknown) => void} */
  let resolve = () => {};
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const refs = Array.from({ length: 10 }, (_, i) => ({
  exceptionId: "r" + i,
  category: "Graffiti",
  status: "active",
  version: 1,
  originalDescription: "Painted bird",
}));
const graffiti = {
  conditionId: "bird",
  category: "Graffiti",
  rating: 2,
  explanation: "Painted bird",
};
const photo = sharp({
  create: { width: 16, height: 16, channels: 3, background: "blue" },
})
  .jpeg()
  .toBuffer();
async function verify() {
  send.mockResolvedValue({ Item: { jpeg: Buffer.from("fixture") } });
  return verifyPhoto(
    "table",
    "demo",
    await photo,
    [graffiti, { ...graffiti, category: "Litter", conditionId: "bag" }],
    Promise.resolve([
      ...refs,
      { ...refs[0], category: "Litter", exceptionId: "trash" },
      { ...refs[0], status: "removed", exceptionId: "gone" },
    ]),
  );
}
/** @param {string} id */
function positive(id) {
  return {
    model: { model_id: "fixture" },
    comparison_version: "1",
    decisions: [
      {
        conditionId: "bird",
        exceptionId: id,
        confidence: "high",
        materialChange: false,
        verdict: "same_accepted_condition",
        evidence: {
          scope: "whole_photo",
          additionalGraffiti: false,
          artwork: "Blue bird with split tail",
          landmark: "Arched red brick entrance",
        },
      },
    ],
  };
}

it("paginates the authenticated site's active graffiti index", async () => {
  vi.stubEnv("EXCEPTION_MODE", "active");
  vi.stubEnv("EXCEPTION_SITE_IDS", "demo");
  const cursor = { pk: "SITE#demo", sk: "EXCEPTION_ACTIVE#Graffiti#cursor" };
  send
    .mockResolvedValueOnce({
      Items: refs.slice(0, 5),
      LastEvaluatedKey: cursor,
    })
    .mockResolvedValueOnce({ Items: refs.slice(5) });
  expect(await candidatesForPhoto("table", "demo")).toEqual(refs);
  expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual(cursor);
  for (const [command] of send.mock.calls)
    expect(command.input.ExpressionAttributeValues).toEqual({
      ":site": "SITE#demo",
      ":prefix": "EXCEPTION_ACTIVE#Graffiti#",
    });
});

it("runs graffiti batches concurrently, keeps older matches on failure and counts each finding once", async () => {
  const gate = deferred();
  compare
    .mockImplementationOnce(() => gate.promise)
    .mockRejectedValueOnce(new Error("Comparison HTTP 503"))
    .mockResolvedValueOnce(positive("r7"))
    .mockResolvedValueOnce(positive("r9"));
  const result = verify();
  await vi.waitFor(() => expect(compare).toHaveBeenCalledTimes(4));
  gate.resolve(positive("r8")); // Cannot name a reference outside the first batch.
  expect((await result).map((m) => m.exceptionId)).toEqual(["r7"]);
  const requests = compare.mock.calls.map(([body]) => body);
  expect(requests.map((body) => body.candidates.length)).toEqual([3, 3, 3, 1]);
  expect(requests.flatMap((body) => body.candidates).map((c) => c.id)).toEqual(
    refs.map((r) => r.exceptionId),
  );
  for (const body of requests)
    expect(
      body.source.context.conditions.map(
        (/** @type {{id:string}} */ c) => c.id,
      ),
    ).toEqual(["bird"]);
});

it("shares a deadline, keeping completed matches and leaving unfinished batches unverified", async () => {
  const deadline = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValue(deadline.signal);
  const gate = deferred();
  compare.mockResolvedValueOnce(positive("r2")).mockReturnValue(gate.promise);
  const result = verify();
  await vi.waitFor(() => expect(compare).toHaveBeenCalledTimes(4));
  deadline.abort();
  expect((await result).map((m) => m.exceptionId)).toEqual(["r2"]);
  expect(timeout).toHaveBeenCalledTimes(1);
  gate.resolve({});
});

it("uses the stored crop for each group of up to six findings", async () => {
  send.mockResolvedValue({ Item: { jpeg: Buffer.from("fixture") } });
  compare.mockResolvedValue({ decisions: [] });
  const conditions = Array.from({ length: 7 }, (_, i) => ({
    ...graffiti,
    conditionId: "wall" + i,
  }));
  await verifyPhoto(
    "table",
    "demo",
    await photo,
    conditions,
    Promise.resolve([
      {
        ...refs[0],
        preparedSelection: true,
        region: { x: 0, y: 0, width: 0.5, height: 0.5 },
      },
    ]),
  );
  expect(
    compare.mock.calls.map(
      ([request]) => request.source.context.conditions.length,
    ),
  ).toEqual([6, 1]);
  expect(compare.mock.calls[0][0].candidates[0].selection.base64).toBe(
    Buffer.from("image").toString("base64"),
  );
  expect(
    send.mock.calls.some(([cmd]) => cmd.input.Key.sk === "EXCEPTION_CROP#r0"),
  ).toBe(true);
});
