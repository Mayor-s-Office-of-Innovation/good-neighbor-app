import { describe, expect, it, vi } from "vitest";
import {
  AnalyzerError,
  buildAnalyzeRequest,
  createAnalyzerClient,
} from "./analyzer-client.js";
import { RUBRIC_ID, RUBRIC_VERSION } from "./contract.js";
import { excellentResponse } from "./fixtures/excellent.js";

/** A minimal wire metadata block used across the request tests. */
const metadata = {
  reported_at: "2026-08-14T15:04:00.000Z",
  latitude: 37.7749,
  longitude: -122.4194,
  position_descriptor: "north gate",
};

/** @type {import("./analyzer-client.js").AnalyzeMedia[]} */
const media = [{ type: "text", text: "gate looks clear" }];

/**
 * Build a stub `fetch` that returns queued responses in order and records every
 * call. Each queued entry is `{ ok, status, body }`; `body` is returned from
 * `.json()`. A queued `Error` instance is thrown instead (transport failure).
 * @param {Array<{ ok: boolean, status: number, body?: unknown } | Error>} queue
 * @returns {{ fetchImpl: typeof fetch, calls: Array<{ url: unknown, init: any }> }}
 */
function stubFetch(queue) {
  /** @type {Array<{ url: unknown, init: any }>} */
  const calls = [];
  /**
   * @param {any} url
   * @param {any} init
   * @returns {Promise<{ ok: boolean, status: number, json: () => Promise<unknown> }>}
   */
  const impl = async (url, init) => {
    calls.push({ url, init });
    const next = queue.shift();
    if (next instanceof Error) throw next;
    if (!next) throw new Error("stubFetch: no queued response");
    return {
      ok: next.ok,
      status: next.status,
      json: async () => next.body,
    };
  };
  return { fetchImpl: /** @type {typeof fetch} */ (impl), calls };
}

/** No-op sleep so retry tests don't wait on real timers. */
const noSleep = async () => {};

describe("buildAnalyzeRequest", () => {
  it("pins the rubric and forces store_input:false", () => {
    const body = buildAnalyzeRequest({ metadata, media });
    expect(body.rubric_id).toBe(RUBRIC_ID);
    expect(RUBRIC_VERSION).toBe("3.0.0");
    expect(body.rubric_version).toBe(RUBRIC_VERSION);
    expect(body.storage).toEqual({
      store_input: false,
      return_signed_urls: false,
    });
    expect(body.metadata).toBe(metadata);
    expect(body.media).toBe(media);
  });

  it("uses the check's rubric reference when supplied", () => {
    const body = buildAnalyzeRequest({
      metadata,
      media,
      rubric: { rubricId: "good-neighbor-app", rubricVersion: "1.0.0" },
    });
    expect(body.rubric_id).toBe("good-neighbor-app");
    expect(body.rubric_version).toBe("1.0.0");
  });

  it("omits caller when no ids are given", () => {
    const body = buildAnalyzeRequest({ metadata, media });
    expect(body).not.toHaveProperty("caller");
  });

  it("omits language when none is given", () => {
    const body = buildAnalyzeRequest({ metadata, media });
    expect(body).not.toHaveProperty("language");
  });

  it("threads language into the request body", () => {
    const body = buildAnalyzeRequest({ metadata, media, language: "zh-Hant" });
    expect(body.language).toBe("zh-Hant");
  });

  it("threads requestId and appId into caller", () => {
    const body = buildAnalyzeRequest({
      metadata,
      media,
      requestId: "chk_01#art_02",
      appId: "good-neighbor-app",
    });
    expect(body.caller).toEqual({
      app_id: "good-neighbor-app",
      request_id: "chk_01#art_02",
    });
  });
});

describe("createAnalyzerClient", () => {
  it("requires baseUrl and apiKey", () => {
    expect(() =>
      createAnalyzerClient(/** @type {any} */ ({ apiKey: "k" })),
    ).toThrow(/baseUrl/);
    expect(() =>
      createAnalyzerClient(/** @type {any} */ ({ baseUrl: "https://x/" })),
    ).toThrow(/apiKey/);
  });

  it("analyze() posts to /v1/analyses with the api key and returns the parsed response", async () => {
    const { fetchImpl, calls } = stubFetch([
      { ok: true, status: 200, body: excellentResponse },
    ]);
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org", // no trailing slash on purpose
      apiKey: "secret-key",
      fetchImpl,
    });

    const result = await client.analyze({
      metadata,
      media,
      requestId: "chk_01#art_02",
    });

    expect(result).toBe(excellentResponse);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(String(call.url)).toBe("https://analysis.example.org/v1/analyses");
    expect(call.init.method).toBe("POST");
    expect(call.init.headers["x-api-key"]).toBe("secret-key");
    expect(call.init.headers["content-type"]).toMatch(/application\/json/);
    const sent = JSON.parse(call.init.body);
    expect(sent.rubric_id).toBe(RUBRIC_ID);
    expect(sent.storage.store_input).toBe(false);
    expect(sent.caller.request_id).toBe("chk_01#art_02");
  });

  it("listRubrics() hits /v1/rubrics without the api key", async () => {
    const { fetchImpl, calls } = stubFetch([
      { ok: true, status: 200, body: { rubrics: [] } },
    ]);
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "secret-key",
      fetchImpl,
    });

    await client.listRubrics();
    const [call] = calls;
    expect(String(call.url)).toBe("https://analysis.example.org/v1/rubrics");
    expect(call.init.headers["x-api-key"]).toBeUndefined();
  });

  it("editCondition() forwards language when given", async () => {
    const { fetchImpl, calls } = stubFetch([
      { ok: true, status: 200, body: { analysis_id: "ana_1" } },
    ]);
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "secret-key",
      fetchImpl,
    });

    await client.editCondition("ana_1", "cond_1", {
      description: "Actually paint spilled here",
      language: "es",
    });

    expect(JSON.parse(calls[0].init.body)).toMatchObject({
      description: "Actually paint spilled here",
      language: "es",
    });
  });

  it("editCondition() omits language when not given", async () => {
    const { fetchImpl, calls } = stubFetch([
      { ok: true, status: 200, body: { analysis_id: "ana_1" } },
    ]);
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "secret-key",
      fetchImpl,
    });

    await client.editCondition("ana_1", "cond_1", {
      description: "Actually paint spilled here",
    });

    expect(JSON.parse(calls[0].init.body)).not.toHaveProperty("language");
  });

  it("translate() posts items and languages to /v1/translations with the api key", async () => {
    const response = {
      model: { provider: "bedrock", model_id: "m" },
      items: [
        {
          id: "0",
          translations: { es: { user_friendly_label: "Basura" } },
        },
      ],
    };
    const { fetchImpl, calls } = stubFetch([
      { ok: true, status: 200, body: response },
    ]);
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "secret-key",
      fetchImpl,
    });

    const result = await client.translate({
      items: [{ id: "0", user_friendly_label: "Trash", description: "Bags" }],
      languages: ["es", "vi"],
      requestId: "chk#art#translate",
      appId: "good-neighbor-app",
    });

    expect(result).toEqual(response);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(String(call.url)).toBe(
      "https://analysis.example.org/v1/translations",
    );
    expect(call.init.method).toBe("POST");
    expect(call.init.headers["x-api-key"]).toBe("secret-key");
    expect(JSON.parse(call.init.body)).toEqual({
      languages: ["es", "vi"],
      items: [{ id: "0", user_friendly_label: "Trash", description: "Bags" }],
      caller: { app_id: "good-neighbor-app", request_id: "chk#art#translate" },
    });
  });

  it("classifyEvidence() sends text to the existing classifier endpoint", async () => {
    const { fetchImpl, calls } = stubFetch([
      { ok: true, status: 200, body: { labels: ["Mattress"] } },
    ]);
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "secret-key",
      fetchImpl,
    });

    await expect(
      client.classifyEvidence({
        classifierId: "bulky-items",
        evidence: { type: "text", text: "Mattress on the sidewalk" },
        requestId: "task-1",
        appId: "good-neighbor-app",
      }),
    ).resolves.toEqual({ labels: ["Mattress"] });

    const [call] = calls;
    expect(String(call.url)).toBe(
      "https://analysis.example.org/v1/classifiers/bulky-items",
    );
    expect(JSON.parse(call.init.body)).toEqual({
      text: "Mattress on the sidewalk",
      caller: { request_id: "task-1", app_id: "good-neighbor-app" },
    });
  });

  it("classifyEvidence() preserves the classifier image payload", async () => {
    const { fetchImpl, calls } = stubFetch([
      { ok: true, status: 200, body: { labels: ["Furniture"] } },
    ]);
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "secret-key",
      fetchImpl,
    });
    /** @type {Omit<import("./analyzer-client.js").ImageMedia, "type">} */
    const image = {
      content_type: "image/jpeg",
      base64: "aW1hZ2U=",
      metadata: { description: "Saved description" },
    };

    await client.classifyEvidence({
      classifierId: "bulky-items",
      evidence: { type: "image", image },
    });

    expect(JSON.parse(calls[0].init.body)).toEqual({ image });
  });

  it("maps a non-retryable error body to AnalyzerError and does not retry", async () => {
    const { fetchImpl, calls } = stubFetch([
      {
        ok: false,
        status: 400,
        body: {
          error: {
            code: "invalid_request",
            message: "media must not be empty",
            details: ["media: minItems 1"],
          },
        },
      },
    ]);
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "k",
      fetchImpl,
      sleep: noSleep,
    });

    await expect(client.analyze({ metadata, media })).rejects.toMatchObject({
      name: "AnalyzerError",
      status: 400,
      code: "invalid_request",
      retryable: false,
    });
    expect(calls).toHaveLength(1); // no retry on 4xx
  });

  it.each([undefined, true, false])(
    "honors evidence retrieval retryability (%s)",
    async (retryable) => {
      const { fetchImpl, calls } = stubFetch([
        {
          ok: false,
          status: 422,
          body: {
            error: {
              code: "evidence_retrieval_failed",
              ...(retryable === undefined ? {} : { retryable }),
            },
          },
        },
        { ok: true, status: 200, body: excellentResponse },
      ]);
      const client = createAnalyzerClient({
        baseUrl: "https://analysis.example.org/",
        apiKey: "k",
        fetchImpl,
        sleep: noSleep,
      });
      if (retryable === false) {
        await expect(client.analyze({ metadata, media })).rejects.toMatchObject(
          { retryable: false },
        );
        expect(calls).toHaveLength(1);
      } else {
        expect(await client.analyze({ metadata, media })).toBe(
          excellentResponse,
        );
        expect(calls).toHaveLength(2);
      }
    },
  );

  it("retries a 429 then succeeds", async () => {
    const { fetchImpl, calls } = stubFetch([
      {
        ok: false,
        status: 429,
        body: { error: { code: "x", message: "slow down" } },
      },
      { ok: true, status: 200, body: excellentResponse },
    ]);
    let slept = 0;
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "k",
      fetchImpl,
      sleep: async () => {
        slept += 1;
      },
    });

    const result = await client.analyze({ metadata, media });
    expect(result).toBe(excellentResponse);
    expect(calls).toHaveLength(2);
    expect(slept).toBe(1);
  });

  it.each([
    { code: "model_unavailable", retryable: false },
    { code: "model_access_denied" },
    { code: "model_unavailable", retryable: true },
    { code: "future_permanent_error", retryable: false },
  ])("does not retry permanent 502: %j", async (error) => {
    const { fetchImpl, calls } = stubFetch([
      { ok: false, status: 502, body: { error } },
    ]);
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "k",
      fetchImpl,
      sleep: noSleep,
    });
    await expect(client.analyze({ metadata, media })).rejects.toMatchObject({
      status: 502,
      code: error.code,
      retryable: false,
    });
    expect(calls).toHaveLength(1);
  });

  it.each([429, 502, 503, 400])(
    "bounds stalled %i error bodies and preserves status retry policy",
    async (status) => {
      vi.useFakeTimers();
      try {
        /** @type {{aborted: boolean}[]} */
        const signals = [];
        const fetchImpl = vi.fn(async (_url, init) => {
          signals.push(init.signal);
          return {
            ok: false,
            status,
            // Deliberately ignore abort: the deadline must still settle the call.
            json: () => new Promise(() => {}),
          };
        });
        const client = createAnalyzerClient({
          baseUrl: "https://analysis.example.org/",
          apiKey: "k",
          fetchImpl: /** @type {typeof fetch} */ (
            /** @type {unknown} */ (fetchImpl)
          ),
          sleep: noSleep,
        });
        const result = client.analyze({ metadata, media }).catch((e) => e);
        await vi.runAllTimersAsync();
        expect(await result).toMatchObject({
          name: "AnalyzerError",
          status,
          retryable: status !== 400,
        });
        expect(fetchImpl).toHaveBeenCalledTimes(status === 400 ? 1 : 3);
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("gives up after maxRetries on persistent 503", async () => {
    const { fetchImpl, calls } = stubFetch([
      { ok: false, status: 503, body: {} },
      { ok: false, status: 503, body: {} },
      { ok: false, status: 503, body: {} },
    ]);
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "k",
      fetchImpl,
      maxRetries: 2,
      sleep: noSleep,
    });

    await expect(client.analyze({ metadata, media })).rejects.toMatchObject({
      status: 503,
      retryable: true,
    });
    expect(calls).toHaveLength(3); // initial + 2 retries
  });

  it("retries a transport failure then rethrows as retryable", async () => {
    const { fetchImpl, calls } = stubFetch([
      new Error("ECONNRESET"),
      new Error("ECONNRESET"),
      new Error("ECONNRESET"),
    ]);
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "k",
      fetchImpl,
      maxRetries: 2,
      sleep: noSleep,
    });

    const error = await client.analyze({ metadata, media }).catch((e) => e);
    expect(error).toBeInstanceOf(AnalyzerError);
    expect(error.retryable).toBe(true);
    expect(calls).toHaveLength(3);
  });

  /**
   * A fetch that never answers; it rejects only when the client aborts it.
   * @returns {{ fetchImpl: typeof fetch, calls: Array<{ url: unknown, init: any }> }}
   */
  function hangingFetch() {
    /** @type {Array<{ url: unknown, init: any }>} */
    const calls = [];
    /** @param {any} url @param {any} init */
    const impl = (url, init) => {
      calls.push({ url, init });
      return new Promise((_resolve, reject) =>
        init.signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("Aborted"), { name: "AbortError" })),
        ),
      );
    };
    return { fetchImpl: /** @type {typeof fetch} */ (impl), calls };
  }

  it("aborts a hung attempt at requestTimeoutMs and never replays it", async () => {
    const { fetchImpl, calls } = hangingFetch();
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "k",
      fetchImpl,
      maxRetries: 2,
      sleep: noSleep,
      requestTimeoutMs: 10,
      totalBudgetMs: 5_000,
    });

    const error = /** @type {any} */ (
      await client
        .rejectCondition("ana_1", "cond_1", {
          reason: { key: "not_a_problem" },
        })
        .catch((e) => e)
    );
    expect(error).toBeInstanceOf(AnalyzerError);
    expect(error.code).toBe("analyzer_timeout");
    expect(error.retryable).toBe(true);
    expect(error.status).toBeUndefined();
    // Retries remained, but the outcome upstream is unknown: one POST only.
    expect(calls).toHaveLength(1);
    expect(calls[0].init.signal.aborted).toBe(true);
  });

  it("stops retrying transport failures once totalBudgetMs is spent, before maxRetries", async () => {
    const { fetchImpl, calls } = stubFetch([
      new Error("ECONNRESET"),
      new Error("ECONNRESET"),
      new Error("ECONNRESET"),
    ]);
    let t = 0;
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "k",
      fetchImpl,
      maxRetries: 5,
      sleep: noSleep,
      totalBudgetMs: 1_500,
      // Each clock read is a second later, so the first attempt eats the budget.
      now: () => (t += 1_000),
    });

    const error = await client.analyze({ metadata, media }).catch((e) => e);
    expect(error).toBeInstanceOf(AnalyzerError);
    expect(error.message).toMatch(/network/);
    expect(calls).toHaveLength(1);
  });

  it("bounds a stalled error body by the attempt limit, not only the budget", async () => {
    // Headers arrive at once with a 503, the body never does. The attempt
    // limit (30 ms) must end the read, not the 5 s error-body cap or the
    // much larger budget.
    /** @type {Array<{ url: unknown, init: any }>} */
    const calls = [];
    /** @param {any} url @param {any} init */
    const impl = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: false,
        status: 503,
        json: () =>
          new Promise((_resolve, reject) =>
            init.signal.addEventListener("abort", () =>
              reject(
                Object.assign(new Error("Aborted"), { name: "AbortError" }),
              ),
            ),
          ),
      };
    };
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "k",
      fetchImpl: /** @type {typeof fetch} */ (impl),
      maxRetries: 0,
      requestTimeoutMs: 30,
      totalBudgetMs: 60_000,
    });

    const started = Date.now();
    await expect(client.analyze({ metadata, media })).rejects.toMatchObject({
      status: 503,
      retryable: true,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(calls).toHaveLength(1);
  });

  it("caps the error-body read by the remaining budget", async () => {
    // A 503 whose body never arrives: without the cap the client would sit on
    // the body read for the full ERROR_BODY_TIMEOUT_MS (5 s).
    /** @type {Array<{ url: unknown, init: any }>} */
    const calls = [];
    /** @param {any} url @param {any} init */
    const impl = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: false,
        status: 503,
        json: () =>
          new Promise((_resolve, reject) =>
            init.signal.addEventListener("abort", () =>
              reject(
                Object.assign(new Error("Aborted"), { name: "AbortError" }),
              ),
            ),
          ),
      };
    };
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "k",
      fetchImpl: /** @type {typeof fetch} */ (impl),
      maxRetries: 2,
      sleep: noSleep,
      totalBudgetMs: 40,
    });

    const started = Date.now();
    await expect(client.analyze({ metadata, media })).rejects.toMatchObject({
      status: 503,
      retryable: true,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.signal.aborted).toBe(true);
  });

  it("does not retry a retryable HTTP error once the budget is spent", async () => {
    const { fetchImpl, calls } = stubFetch([
      { ok: false, status: 503, body: {} },
      { ok: false, status: 503, body: {} },
    ]);
    let t = 0;
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "k",
      fetchImpl,
      maxRetries: 2,
      sleep: noSleep,
      totalBudgetMs: 1_500,
      // Each clock read is a second later, so the first attempt eats the budget.
      now: () => (t += 1_000),
    });

    await expect(client.analyze({ metadata, media })).rejects.toMatchObject({
      status: 503,
      retryable: true,
    });
    expect(calls).toHaveLength(1);
  });

  it("returns a response that arrives inside the limit and leaves its signal unaborted", async () => {
    const { fetchImpl, calls } = stubFetch([
      { ok: true, status: 200, body: excellentResponse },
    ]);
    const client = createAnalyzerClient({
      baseUrl: "https://analysis.example.org/",
      apiKey: "k",
      fetchImpl,
      requestTimeoutMs: 1_000,
      totalBudgetMs: 2_000,
    });

    await expect(client.analyze({ metadata, media })).resolves.toEqual(
      excellentResponse,
    );
    expect(calls[0].init.signal.aborted).toBe(false);
  });

  it("rejects a non-positive timeout at construction", () => {
    expect(() =>
      createAnalyzerClient({
        baseUrl: "https://analysis.example.org/",
        apiKey: "k",
        requestTimeoutMs: 0,
      }),
    ).toThrow(/requestTimeoutMs/);
    expect(() =>
      createAnalyzerClient({
        baseUrl: "https://analysis.example.org/",
        apiKey: "k",
        totalBudgetMs: -1,
      }),
    ).toThrow(/totalBudgetMs/);
  });
});

describe("rubric publication transport", () => {
  const rubric = { id: "good-neighbor-app", version: "release-example" };
  const publication = {
    artifact: { ...rubric, categories: [] },
    base_rubric: { id: rubric.id, version: "3.0.0" },
    source_release: { id: "example", sha256: "a".repeat(64) },
  };

  it("uses the dedicated key and preserves the PUT body on retries", async () => {
    const body = {
      rubric,
      artifact: publication.artifact,
      artifact_sha256: "b".repeat(64),
    };
    const { fetchImpl, calls } = stubFetch([
      { ok: false, status: 503 },
      { ok: true, status: 200, body },
      { ok: true, status: 200, body },
      { ok: true, status: 200, body: [] },
    ]);
    const client = createAnalyzerClient({
      baseUrl: "https://analyzer.example/stage",
      apiKey: "analysis-example",
      publisherApiKey: "publisher-example",
      fetchImpl,
      sleep: async () => {},
    });
    expect(await client.publishRubricVersion(publication)).toEqual(body);
    expect(await client.verifyRubricPublication(rubric)).toEqual(body);
    await client.listRubrics();
    const path =
      "/stage/v1/rubrics/good-neighbor-app/versions/release-example/publication";
    expect(calls.slice(0, 3).map(({ url }) => String(url))).toEqual(
      Array(3).fill("https://analyzer.example" + path),
    );
    expect(calls.slice(0, 3).map(({ init }) => init.method)).toEqual([
      "PUT",
      "PUT",
      "GET",
    ]);
    expect(calls.slice(0, 2).map(({ init }) => JSON.parse(init.body))).toEqual([
      publication,
      publication,
    ]);
    expect(
      calls
        .slice(0, 3)
        .every(({ init }) => init.headers["x-api-key"] === "publisher-example"),
    ).toBe(true);
    expect(calls[3].init.headers["x-api-key"]).toBeUndefined();
  });

  it("fails before sending a request when only the analysis key is configured", async () => {
    const { fetchImpl, calls } = stubFetch([]);
    const client = createAnalyzerClient({
      baseUrl: "https://analyzer.example",
      apiKey: "analysis-example",
      fetchImpl,
    });
    await expect(client.verifyRubricPublication(rubric)).rejects.toThrow(
      "publisher key",
    );
    expect(calls).toHaveLength(0);
  });
});
