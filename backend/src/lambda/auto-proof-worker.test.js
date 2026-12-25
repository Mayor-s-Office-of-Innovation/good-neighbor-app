import { afterEach, it, expect, vi } from "vitest";
import * as proof from "../task-updates/auto-proof.js";
import { compareProof, handler } from "./auto-proof-worker.js";
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const request = { purpose: "litter_resolution" };
it("uses only the proof route and key and never falls back under throttling", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 429 }));
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv("AUTO_PROOF_BASE_URL", "https://example.com/dev");
  vi.stubEnv("AUTO_PROOF_API_KEY", "synthetic-proof");
  vi.stubEnv("DUPLICATE_ANALYZER_BASE_URL", "https://duplicates.example.com");
  vi.stubEnv("DUPLICATE_ANALYZER_API_KEY", "synthetic-duplicate");
  await expect(compareProof(request)).rejects.toThrow("429");
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledWith(
    new URL("https://example.com/dev/v1/auto-proof"),
    expect.objectContaining({
      redirect: "error",
      headers: expect.objectContaining({ "x-api-key": "synthetic-proof" }),
    }),
  );
});
it("rejects unrelated jobs without sending a request", async () => {
  vi.stubEnv("DYNAMO_TABLE", "local");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const result = await handler(
    /** @type {any} */ ({
      Records: [
        {
          messageId: "misrouted",
          body: JSON.stringify({ siteId: "a", checkId: "b", artifactId: "c" }),
        },
      ],
    }),
    /** @type {any} */ ({}),
    () => {},
  );
  expect(result).toEqual({
    batchItemFailures: [{ itemIdentifier: "misrouted" }],
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("acknowledges queued work for a disabled site before reading any data", async () => {
  vi.stubEnv("DYNAMO_TABLE", "local");
  vi.stubEnv("AUTO_PROOF_ENABLED", "false");
  vi.stubEnv("AUTO_PROOF_SITE_IDS", "a-2");
  const { ddb } = await import("../db.js");
  const read = vi
    .spyOn(ddb, "send")
    .mockRejectedValue(new Error("unexpected read"));
  try {
    const result = await handler(
      /** @type {any} */ ({
        Records: [
          {
            messageId: "queued",
            body: JSON.stringify({
              type: "auto_proof",
              siteId: "a",
              checkId: "c",
            }),
          },
        ],
      }),
      /** @type {any} */ ({}),
      () => {},
    );
    expect(result).toEqual({ batchItemFailures: [] });
    expect(read).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
  }
});

it.each([401, 403, 429, 503, 422])(
  "logs only safe comparison failure details and preserves retry behavior for HTTP %i",
  async (status) => {
    vi.useFakeTimers();
    vi.stubEnv("DYNAMO_TABLE", "local");
    vi.stubEnv("AUTO_PROOF_ENABLED", "true");
    vi.stubEnv("AUTO_PROOF_BASE_URL", "https://example.com/dev");
    vi.stubEnv("AUTO_PROOF_API_KEY", "synthetic-proof");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("private response", { status })),
    );
    vi.spyOn(proof, "autoProof").mockImplementation(async ({ compare }) => {
      await compare(request);
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const pending = handler(
      /** @type {any} */ ({
        Records: [
          {
            messageId: "job",
            body: JSON.stringify({
              type: "auto_proof",
              siteId: "a",
              checkId: "b",
            }),
          },
        ],
      }),
      /** @type {any} */ ({}),
      () => {},
    );
    await vi.runAllTimersAsync();
    const result = await pending;
    if (status === 422) {
      expect(log).not.toHaveBeenCalled();
      expect(result).toEqual({ batchItemFailures: [] });
    } else {
      expect(log.mock.calls).toEqual([
        [
          "Auto-proof job failed",
          {
            messageId: "job",
            errorName: "ProofComparisonError",
            httpStatus: status,
          },
        ],
      ]);
      expect(result).toEqual({
        batchItemFailures: [{ itemIdentifier: "job" }],
      });
    }
  },
);

it("paces rapid OCR non-matches across photos and warm jobs", async () => {
  vi.useFakeTimers();
  vi.stubEnv("DYNAMO_TABLE", "local");
  vi.stubEnv("AUTO_PROOF_ENABLED", "true");
  vi.stubEnv("AUTO_PROOF_BASE_URL", "https://example.com/dev");
  vi.stubEnv("AUTO_PROOF_API_KEY", "synthetic-proof");
  /** @type {number[]} */
  const starts = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      starts.push(Date.now());
      return Response.json({ proven: false });
    }),
  );
  vi.spyOn(proof, "autoProof").mockImplementation(async ({ compare }) => {
    await compare(request);
    await compare(request);
  });
  for (const checkId of ["first", "second"]) {
    const pending = handler(
      /** @type {any} */ ({
        Records: [
          {
            messageId: checkId,
            body: JSON.stringify({ type: "auto_proof", siteId: "a", checkId }),
          },
        ],
      }),
      /** @type {any} */ ({}),
      () => {},
    );
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ batchItemFailures: [] });
  }
  expect(starts).toHaveLength(4);
  expect(starts.slice(1).map((time, i) => time - starts[i])).toEqual([
    2000, 2000, 2000,
  ]);
});
