import { afterEach, it, expect, vi } from "vitest";
import { compareProof, handler } from "./auto-proof-worker.js";
afterEach(() => {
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
