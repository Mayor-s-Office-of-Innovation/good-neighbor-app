import { GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { singleLowConcernResponse } from "../analysis/fixtures/single-low-concern.js";

// Spies for every side-effecting seam. The analyzer client is mocked to hand
// back a controllable `analyze` spy; AnalyzerError is kept from the real module
// (spread) so instanceof checks in the worker still work.
const {
  ddbSend,
  getObjectBytes,
  setObjectTags,
  analyze,
  createAnalyzerClient,
  reverseGeocodePhoto,
  enqueueTranslateArtifact,
  storeThumbnail,
  recordThumbnail,
} = vi.hoisted(() => ({
  ddbSend: vi.fn(),
  getObjectBytes: vi.fn(),
  setObjectTags: vi.fn(),
  analyze: vi.fn(),
  createAnalyzerClient: vi.fn(),
  reverseGeocodePhoto: vi.fn(),
  enqueueTranslateArtifact: vi.fn(async () => true),
  storeThumbnail: vi.fn(),
  recordThumbnail: vi.fn(),
}));
vi.mock("../media/thumbnail.js", () => ({ storeThumbnail, recordThumbnail }));
vi.mock("../analysis/translate-enqueue.js", async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  enqueueTranslateArtifact,
}));
const readPolicy = vi.fn(
  /** @type {(command: GetCommand) => Promise<{Item?: Record<string, unknown>}>} */ (
    async () => ({})
  ),
);
vi.mock("../db.js", () => ({
  ddb: {
    send: (/** @type {any} */ command) =>
      command instanceof GetCommand &&
      command.input.ProjectionExpression === "pk, policyBinding"
        ? readPolicy(command)
        : ddbSend(command),
  },
}));
vi.mock("../s3.js", () => ({ getObjectBytes, setObjectTags }));
vi.mock("../integrations/reverse-geocoder.js", () => ({ reverseGeocodePhoto }));
vi.mock("../media/downscale.js", () => ({
  downscaleImage: vi.fn(
    async (/** @type {Buffer} */ bytes, /** @type {string} */ contentType) => ({
      bytes,
      contentType,
    }),
  ),
  DownscaleError: class DownscaleError extends Error {},
}));
vi.mock("../analysis/analyzer-client.js", async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return { ...actual, createAnalyzerClient };
});

const { AnalyzerError } = await import("../analysis/analyzer-client.js");
const { handler } = await import("./analyze-artifact.js");

const baseMsg = {
  siteId: "site-1",
  checkId: "chk_01",
  artifactId: "art_1",
  s3Key: "checks/site-1/chk_01/art_1",
  capturedAt: "2026-08-14T12:00:00.000Z",
  text: "north gate clear",
};

/**
 * @param {object} msg
 * @returns {Promise<any>}
 */
const invoke = (msg) =>
  /** @type {any} */ (
    handler(
      /** @type {any} */ ({
        Records: [{ messageId: "m1", body: JSON.stringify(msg) }],
      }),
      /** @type {any} */ ({}),
      () => {},
    )
  );

/**
 * Parsed metric lines (lib/metrics.js) with the given marker, in order.
 * @param {import("vitest").MockInstance} log
 * @param {string} marker
 * @returns {any[]}
 */
function metricLines(log, marker) {
  return log.mock.calls
    .map((call) => {
      try {
        return JSON.parse(String(call[0]));
      } catch {
        return null;
      }
    })
    .filter((line) => line && line.marker === marker);
}

beforeEach(() => {
  vi.restoreAllMocks();
  ddbSend.mockReset();
  readPolicy.mockReset().mockResolvedValue({});
  getObjectBytes.mockReset();
  setObjectTags.mockReset().mockResolvedValue({});
  analyze.mockReset();
  createAnalyzerClient.mockReset();
  reverseGeocodePhoto.mockReset();
  enqueueTranslateArtifact.mockClear();
  storeThumbnail
    .mockReset()
    .mockImplementation(async ({ s3Key }) => `${s3Key}.thumb.webp`);
  recordThumbnail.mockReset().mockResolvedValue({});
  delete process.env.REVERSE_GEOCODING_ENABLED;
  createAnalyzerClient.mockReturnValue({ analyze });
  process.env.S3_UPLOAD_BUCKET = "bucket";
  process.env.SQS_QUEUE_URL = "queue";
  process.env.DYNAMO_TABLE = "gnp-test-app";
  process.env.ANALYZER_BASE_URL = "https://analyzer.example/";
  process.env.ANALYZER_API_KEY = "test-key";
});

describe("analyze-artifact worker", () => {
  it.each([true, false])(
    "requires the pinned rubric (match: %s)",
    async (matches) => {
      const rubric = {
        id: "good-neighbor-app",
        version: "release-39406552-07c4-432c-91ce-e43815936287",
      };
      const policyBinding = {
        rubricId: rubric.id,
        rubricVersion: rubric.version,
        policyVersion: "policy-39406552-07c4-432c-91ce-e43815936287",
      };
      analyze.mockResolvedValue({
        ...singleLowConcernResponse,
        rubric: matches ? rubric : singleLowConcernResponse.rubric,
      });
      ddbSend.mockResolvedValue({});

      await invoke({ ...baseMsg, s3Key: undefined, policyBinding });

      expect(readPolicy).not.toHaveBeenCalled();
      expect(analyze).toHaveBeenCalledWith(
        expect.objectContaining({
          rubric: { rubricId: rubric.id, rubricVersion: rubric.version },
        }),
      );
      const record = ddbSend.mock.calls[0][0].input.Item;
      if (matches) {
        expect(record.rubricVersion).toBe(rubric.version);
      } else {
        expect(record).toMatchObject({
          status: "failed",
          error: { code: "rubric_version_mismatch" },
        });
      }
    },
  );

  it("enqueues a background translate job for the stored concerns", async () => {
    getObjectBytes.mockResolvedValue({
      bytes: Buffer.from("img-bytes"),
      contentType: "image/jpeg",
    });
    analyze.mockResolvedValue(singleLowConcernResponse);
    ddbSend.mockResolvedValue({});

    await invoke(baseMsg);

    const concern =
      singleLowConcernResponse.assessment.identified_conditions_of_concern[0];
    expect(enqueueTranslateArtifact).toHaveBeenCalledTimes(1);
    expect(enqueueTranslateArtifact).toHaveBeenCalledWith({
      queueUrl: "queue",
      siteId: "site-1",
      checkId: "chk_01",
      artifactId: "art_1",
      items: [
        {
          user_friendly_label: concern.user_friendly_label,
          description: concern.description,
        },
      ],
    });
    // The enqueue follows the conditional ANALYSIS# put.
    expect(ddbSend.mock.calls[0][0]).toBeInstanceOf(PutCommand);
  });

  it("keeps the analysis when the translate enqueue fails", async () => {
    getObjectBytes.mockResolvedValue({
      bytes: Buffer.from("img-bytes"),
      contentType: "image/jpeg",
    });
    analyze.mockResolvedValue(singleLowConcernResponse);
    ddbSend.mockResolvedValue({});
    enqueueTranslateArtifact.mockRejectedValueOnce(new Error("sqs down"));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const result = await invoke(baseMsg);
      expect(result.batchItemFailures).toEqual([]);
      expect(warning).toHaveBeenCalledWith(
        "Translate enqueue failed; analysis keeps English only",
        { checkId: "chk_01", artifactId: "art_1", error: "Error" },
      );
      // Counters still bump after the failed enqueue.
      expect(ddbSend.mock.calls.length).toBeGreaterThan(1);
    } finally {
      warning.mockRestore();
    }
  });

  it("does not enqueue translation on an already-analyzed redelivery", async () => {
    getObjectBytes.mockResolvedValue({
      bytes: Buffer.from("img-bytes"),
      contentType: "image/jpeg",
    });
    analyze.mockResolvedValue(singleLowConcernResponse);
    ddbSend.mockRejectedValueOnce(
      Object.assign(new Error("exists"), {
        name: "ConditionalCheckFailedException",
      }),
    );

    await invoke(baseMsg);

    expect(enqueueTranslateArtifact).not.toHaveBeenCalled();
  });

  it("stores a photo address returned for its coordinates", async () => {
    process.env.REVERSE_GEOCODING_ENABLED = "true";
    getObjectBytes.mockResolvedValue({
      bytes: Buffer.from("img-bytes"),
      contentType: "image/jpeg",
    });
    analyze.mockResolvedValue(singleLowConcernResponse);
    reverseGeocodePhoto.mockResolvedValue("640 Jones St, San Francisco, CA");
    ddbSend.mockResolvedValue({});

    await invoke({ ...baseMsg, latitude: 37.7881, longitude: -122.4132 });

    expect(reverseGeocodePhoto).toHaveBeenCalledWith(37.7881, -122.4132);
    const put = ddbSend.mock.calls[0][0];
    expect(put.input.Item.georeferencedAddress).toBe(
      "640 Jones St, San Francisco, CA",
    );
  });

  it("keeps the analysis when address lookup fails", async () => {
    process.env.REVERSE_GEOCODING_ENABLED = "true";
    getObjectBytes.mockResolvedValue({
      bytes: Buffer.from("img-bytes"),
      contentType: "image/jpeg",
    });
    analyze.mockResolvedValue(singleLowConcernResponse);
    reverseGeocodePhoto.mockRejectedValue(new Error("Unavailable"));
    ddbSend.mockResolvedValue({});
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await invoke({ ...baseMsg, latitude: 37.7881, longitude: -122.4132 });
      expect(
        ddbSend.mock.calls[0][0].input.Item.georeferencedAddress,
      ).toBeUndefined();
      expect(warning).toHaveBeenCalledWith(
        "Photo reverse geocoding unavailable",
        { error: "Error" },
      );
    } finally {
      warning.mockRestore();
    }
  });

  it.each(["Litter", "Trash beside the sidewalk"])(
    "completes without framing and preserves fallback label %s and evidence",
    async (label) => {
      getObjectBytes.mockResolvedValueOnce({
        bytes: Buffer.from("img-bytes"),
        contentType: "image/jpeg",
      });
      const response = globalThis.structuredClone(singleLowConcernResponse);
      response.media_manifest = [{ index: 0, type: "image" }];
      response.assessment.identified_conditions_of_concern[0].user_friendly_label =
        label;
      analyze.mockResolvedValueOnce(response);
      ddbSend.mockResolvedValue({});
      await invoke(baseMsg);
      const write = ddbSend.mock.calls.find(
        ([command]) => command instanceof PutCommand,
      );
      if (!write) throw new Error("Expected a persisted analysis");
      const stored = write[0].input.Item;
      expect(stored).not.toHaveProperty("shotType");
      expect(stored).not.toMatchObject({ status: "failed" });
      expect(stored).toMatchObject({
        checkId: baseMsg.checkId,
        artifactId: baseMsg.artifactId,
        concerns: [
          {
            category: "Litter",
            rating: 2,
            userFriendlyLabel: label,
            evidenceIndices: [0],
          },
        ],
      });
      expect(stored.concerns[0].explanation).toBe(
        response.assessment.identified_conditions_of_concern[0].description,
      );
    },
  );

  it("analyzes a photo, stores the ANALYSIS#, and bumps header counters", async () => {
    getObjectBytes.mockResolvedValueOnce({
      bytes: Buffer.from("img-bytes"),
      contentType: "image/jpeg",
    });
    analyze.mockResolvedValueOnce({
      ...singleLowConcernResponse,
      media_manifest: [{ index: 0, type: "image", shot_type: "wide" }],
    });
    ddbSend.mockResolvedValue({});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await invoke(baseMsg);

    // One AnalysisCompleted metric line, Kind=photo (the message has an S3
    // key), carrying the ids as searchable properties and the call latency.
    const completed = metricLines(log, "AnalysisCompleted");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      Kind: "photo",
      AnalysisCompleted: 1,
      siteId: "site-1",
      checkId: "chk_01",
      artifactId: "art_1",
    });
    expect(completed[0].AnalyzerLatencyMs).toBeGreaterThanOrEqual(0);
    expect(metricLines(log, "AnalysisFailed")).toHaveLength(0);

    // Media is fetched by S3 key — never carried on the message.
    expect(getObjectBytes).toHaveBeenCalledWith({
      bucket: "bucket",
      key: "checks/site-1/chk_01/art_1",
    });

    // The analyzer gets per-photo metadata + image (and text) media, keyed for
    // tracing as checkId#artifactId.
    expect(analyze).toHaveBeenCalledTimes(1);
    const call = analyze.mock.calls[0][0];
    // No per-photo position exists (ADR 0014): the descriptor is a fixed
    // literal the analyzer requires, never a place or site name.
    expect(call.metadata).toEqual({
      position_descriptor: "perimeter",
      reported_at: "2026-08-14T12:00:00.000Z",
      latitude: 0,
      longitude: 0,
    });
    expect(call.requestId).toBe("chk_01#art_1");
    expect(call.media[0]).toEqual({
      type: "image",
      content_type: "image/jpeg",
      base64: Buffer.from("img-bytes").toString("base64"),
    });
    expect(call.media[1]).toEqual({ type: "text", text: "north gate clear" });

    // ANALYSIS# written conditionally with the adapted per-artifact scorecard.
    // The write lands on a fresh slot OR replaces a failed marker (retry
    // recovery) — never an existing success.
    const put = ddbSend.mock.calls[0][0];
    expect(put).toBeInstanceOf(PutCommand);
    expect(put.input.ConditionExpression).toBe(
      "(attribute_not_exists(sk) OR #st = :failed) AND attribute_not_exists(analysisGeneration)",
    );
    expect(put.input.ExpressionAttributeNames).toEqual({ "#st": "status" });
    expect(put.input.ExpressionAttributeValues).toEqual({
      ":failed": "failed",
    });
    expect(put.input.Item).toMatchObject({
      shotType: "wide",
      pk: "SITE#site-1",
      sk: "CHECK#chk_01#ANALYSIS#art_1",
      status: "analyzed",
      grade: "Fair",
      issueCount: 1,
      maxSeverity: 2,
    });

    // Running counters: +1 issue, then raise maxSeverity to this photo's 2.
    const inc = ddbSend.mock.calls[1][0];
    expect(inc).toBeInstanceOf(UpdateCommand);
    expect(inc.input.Key).toEqual({ pk: "SITE#site-1", sk: "CHECK#chk_01" });
    expect(inc.input.UpdateExpression).toBe("ADD issueCount :inc");
    expect(inc.input.ExpressionAttributeValues[":inc"]).toBe(1);

    const max = ddbSend.mock.calls[2][0];
    expect(max.input.UpdateExpression).toBe("SET maxSeverity = :sev");
    expect(max.input.ConditionExpression).toBe(
      "attribute_exists(sk) AND maxSeverity < :sev AND #status <> :completed",
    );
    expect(max.input.ExpressionAttributeValues[":sev"]).toBe(2);

    expect(ddbSend).toHaveBeenCalledTimes(3);
  });

  it("uses captured coordinates in analyzer metadata and the stored analysis", async () => {
    getObjectBytes.mockResolvedValueOnce({
      bytes: Buffer.from("img-bytes"),
      contentType: "image/jpeg",
    });
    analyze.mockResolvedValueOnce(singleLowConcernResponse);
    ddbSend.mockResolvedValue({});

    await invoke({ ...baseMsg, latitude: 37.7793, longitude: -122.4192 });

    expect(analyze.mock.calls[0][0].metadata).toMatchObject({
      latitude: 37.7793,
      longitude: -122.4192,
    });
    expect(ddbSend.mock.calls[0][0].input.Item).toMatchObject({
      latitude: 37.7793,
      longitude: -122.4192,
      capturedAt: "2026-08-14T12:00:00.000Z",
    });
  });

  it("is idempotent: a redelivered message writes no second analysis or counter", async () => {
    getObjectBytes.mockResolvedValueOnce({
      bytes: Buffer.from("img"),
      contentType: "image/jpeg",
    });
    analyze.mockResolvedValueOnce(singleLowConcernResponse);
    // The conditional ANALYSIS# put fails: the item already exists.
    ddbSend.mockRejectedValueOnce(
      Object.assign(new Error("exists"), {
        name: "ConditionalCheckFailedException",
      }),
    );

    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await invoke(baseMsg);

    // Only the ANALYSIS# put was attempted; no counter updates followed it.
    expect(ddbSend).toHaveBeenCalledTimes(1);
    expect(ddbSend.mock.calls[0][0]).toBeInstanceOf(PutCommand);
    // Counted as a duplicate, never as a second completion.
    expect(metricLines(log, "AnalysisDuplicate")).toHaveLength(1);
    expect(metricLines(log, "AnalysisCompleted")).toHaveLength(0);
  });

  it.each(["analyzer", "persistence"])(
    "preserves a %s failure through the deployed Lambda dispatcher",
    async (failureStage) => {
      const { handler: dispatch } = await import("../lambda/worker.js");
      getObjectBytes.mockResolvedValue({
        bytes: Buffer.from("img"),
        contentType: "image/jpeg",
      });
      if (failureStage === "analyzer") {
        analyze.mockRejectedValueOnce(
          new AnalyzerError("unavailable", { status: 503, retryable: true }),
        );
      } else {
        analyze.mockResolvedValueOnce(singleLowConcernResponse);
        ddbSend.mockRejectedValueOnce(new Error("database unavailable"));
      }
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      const result = await dispatch(
        /** @type {any} */ ({
          Records: [{ messageId: "failed", body: JSON.stringify(baseMsg) }],
        }),
        /** @type {any} */ ({}),
      );
      expect(result).toEqual({
        batchItemFailures: [{ itemIdentifier: "failed" }],
      });
      expect(errorLog).toHaveBeenCalledTimes(1);
      expect(JSON.parse(errorLog.mock.calls[0][0])).toMatchObject({
        level: "ERROR",
        messageId: "failed",
        route: "worker analyze-artifact",
      });
    },
  );

  it("reports a retryable analyzer error as a batch item failure so SQS redelivers just that message", async () => {
    getObjectBytes.mockResolvedValueOnce({
      bytes: Buffer.from("img"),
      contentType: "image/jpeg",
    });
    analyze.mockRejectedValueOnce(
      new AnalyzerError("throttled", { status: 429, retryable: true }),
    );

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    // A rejected artifact no longer throws the whole batch — it comes back in
    // batchItemFailures so only that message redelivers.
    const res = await invoke(baseMsg);
    expect(res).toEqual({ batchItemFailures: [{ itemIdentifier: "m1" }] });
    expect(ddbSend).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(JSON.parse(errorLog.mock.calls[0][0])).toMatchObject({
      level: "ERROR",
      route: "worker analyze-artifact",
      messageId: "m1",
      message: "throttled",
    });
    // A transient failure is a retry, not a failed analysis; the call still
    // contributes a latency sample so slow failures show up in p95.
    const calls = metricLines(log, "AnalyzerCall");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      Kind: "photo",
      AnalysisRetried: 1,
      outcome: "retryable",
      reason: "http_429",
    });
    expect(calls[0].AnalyzerLatencyMs).toBeGreaterThanOrEqual(0);
    expect(metricLines(log, "AnalysisFailed")).toHaveLength(0);
  });

  it("analyzes a batch concurrently and isolates one failure to its own message", async () => {
    // Two photos in one batch: art_1 succeeds, art_2's analyzer call rejects.
    getObjectBytes.mockResolvedValue({
      bytes: Buffer.from("img"),
      contentType: "image/jpeg",
    });
    analyze
      .mockResolvedValueOnce(singleLowConcernResponse) // art_1
      .mockRejectedValueOnce(
        new AnalyzerError("throttled", { status: 429, retryable: true }),
      ); // art_2
    ddbSend.mockResolvedValue({});

    const res = await /** @type {any} */ (
      handler(
        /** @type {any} */ ({
          Records: [
            { messageId: "m1", body: JSON.stringify(baseMsg) },
            {
              messageId: "m2",
              body: JSON.stringify({ ...baseMsg, artifactId: "art_2" }),
            },
          ],
        }),
        /** @type {any} */ ({}),
        () => {},
      )
    );

    // Both fired (concurrently); only the failed one redelivers.
    expect(analyze).toHaveBeenCalledTimes(2);
    expect(res).toEqual({ batchItemFailures: [{ itemIdentifier: "m2" }] });
  });

  it.each([
    [400, "invalid_request"],
    [502, "model_unavailable"],
    [502, "model_access_denied"],
  ])(
    "marks permanent analyzer failure %s %s and consumes the message",
    async (status, code) => {
      getObjectBytes.mockResolvedValueOnce({
        bytes: Buffer.from("img"),
        contentType: "image/jpeg",
      });
      analyze.mockRejectedValueOnce(
        new AnalyzerError("bad request", {
          status,
          code,
          retryable: false,
        }),
      );
      ddbSend.mockResolvedValue({});
      const log = vi.spyOn(console, "log").mockImplementation(() => {});

      expect(await invoke(baseMsg)).toEqual({ batchItemFailures: [] });

      // Counted once as a permanent failure with the analyzer's reason code.
      expect(metricLines(log, "AnalysisFailed")).toEqual([
        expect.objectContaining({
          Kind: "photo",
          AnalysisFailed: 1,
          reason: code,
          checkId: "chk_01",
          artifactId: "art_1",
        }),
      ]);
      expect(metricLines(log, "AnalyzerCall")[0]).toMatchObject({
        outcome: "permanent",
      });
      expect(metricLines(log, "AnalysisRetried")).toHaveLength(0);

      // A single failure marker, conditional so a replay can't duplicate it.
      expect(ddbSend).toHaveBeenCalledTimes(1);
      const put = ddbSend.mock.calls[0][0];
      expect(put).toBeInstanceOf(PutCommand);
      expect(put.input.ConditionExpression).toBe("attribute_not_exists(sk)");
      expect(put.input.Item).toMatchObject({
        sk: "CHECK#chk_01#ANALYSIS#art_1",
        status: "failed",
        error: { code, status, message: "bad request" },
      });
      expect(put.input.Item).not.toHaveProperty("placeId");
      expect(put.input.Item).not.toHaveProperty("placeName");
    },
  );

  it("lets a re-driven analyze replace a failed marker but not an existing success", async () => {
    getObjectBytes.mockResolvedValueOnce({
      bytes: Buffer.from("img"),
      contentType: "image/jpeg",
    });
    analyze.mockResolvedValueOnce(singleLowConcernResponse);
    // First delivery: the slot holds a stale FAILED marker (from an earlier
    // permanent failure) → the conditional write SUCCEEDS (overwrite).
    ddbSend.mockResolvedValueOnce({});

    await invoke(baseMsg);
    const put = ddbSend.mock.calls[0][0];
    expect(put.input.ConditionExpression).toBe(
      "(attribute_not_exists(sk) OR #st = :failed) AND attribute_not_exists(analysisGeneration)",
    );

    // Second delivery against an already-analyzed slot → conditional reject →
    // the message is consumed as a redelivery, not re-analyzed.
    ddbSend.mockReset();
    ddbSend.mockRejectedValueOnce(
      Object.assign(new Error("exists"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    const res = await invoke(baseMsg);
    expect(res).toEqual({ batchItemFailures: [{ itemIdentifier: "m1" }] });
  });

  it("marks an unsupported media type as failed without calling the analyzer", async () => {
    getObjectBytes.mockResolvedValueOnce({
      bytes: Buffer.from("%PDF"),
      contentType: "application/pdf",
    });
    ddbSend.mockResolvedValue({});

    await invoke(baseMsg);

    expect(analyze).not.toHaveBeenCalled();
    const put = ddbSend.mock.calls[0][0];
    expect(put.input.Item).toMatchObject({
      status: "failed",
      error: { code: "unsupported_input_type" },
    });
  });

  it("marks undecodable image bytes as failed instead of redelivering", async () => {
    // The downscale seam mock passes bytes through by default; have it reject
    // with DownscaleError (corrupt bytes) to drive the permanent path.
    const downscaleModule = await import("../media/downscale.js");
    vi.mocked(downscaleModule.downscaleImage).mockRejectedValueOnce(
      new downscaleModule.DownscaleError(
        "Undecodable image input (image/jpeg): corrupt",
      ),
    );
    getObjectBytes.mockResolvedValueOnce({
      bytes: Buffer.from("corrupt"),
      contentType: "image/jpeg",
    });
    ddbSend.mockResolvedValue({});

    const res = await invoke(baseMsg);

    // Consumed (no redelivery) + terminal failed marker, like input_too_large.
    expect(res).toEqual({ batchItemFailures: [] });
    expect(analyze).not.toHaveBeenCalled();
    const put = ddbSend.mock.calls[0][0];
    expect(put.input.Item).toMatchObject({
      status: "failed",
      error: { code: "undecodable_input" },
    });
    expect(setObjectTags).toHaveBeenCalledWith({
      bucket: "bucket",
      key: baseMsg.s3Key,
      tags: { state: "rejected" },
    });
  });

  it("rejects an oversized object before decode or analysis", async () => {
    const downscaleModule = await import("../media/downscale.js");
    vi.mocked(downscaleModule.downscaleImage).mockClear();
    getObjectBytes.mockResolvedValueOnce({
      bytes: Buffer.from("small test body"),
      contentType: "image/jpeg",
      contentLength: 10 * 1024 * 1024 + 1,
    });
    ddbSend.mockResolvedValue({});

    const res = await invoke(baseMsg);

    expect(res).toEqual({ batchItemFailures: [] });
    expect(downscaleModule.downscaleImage).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
    expect(ddbSend.mock.calls[0][0].input.Item).toMatchObject({
      status: "failed",
      error: { code: "input_too_large" },
    });
  });

  it("stores and records the card thumbnail, started before the analyzer call", async () => {
    getObjectBytes.mockResolvedValueOnce({
      bytes: Buffer.from("img-bytes"),
      contentType: "image/jpeg",
    });
    analyze.mockResolvedValueOnce(singleLowConcernResponse);
    ddbSend.mockResolvedValue({});

    await invoke(baseMsg);

    // Encoded from the normalized bytes the analyzer gets, not a second read.
    expect(storeThumbnail).toHaveBeenCalledWith({
      bucket: "bucket",
      s3Key: "checks/site-1/chk_01/art_1",
      bytes: Buffer.from("img-bytes"),
    });
    expect(storeThumbnail.mock.invocationCallOrder[0]).toBeLessThan(
      analyze.mock.invocationCallOrder[0],
    );
    expect(recordThumbnail).toHaveBeenCalledWith({
      tableName: "gnp-test-app",
      key: { pk: "SITE#site-1", sk: "CHECK#chk_01#ART#art_1" },
      thumbS3Key: "checks/site-1/chk_01/art_1.thumb.webp",
    });
    // The ANALYSIS# put is untouched by the thumbnail bookkeeping.
    expect(ddbSend.mock.calls[0][0]).toBeInstanceOf(PutCommand);
  });

  it("keeps the analysis when the thumbnail write fails, and counts it", async () => {
    getObjectBytes.mockResolvedValueOnce({
      bytes: Buffer.from("img-bytes"),
      contentType: "image/jpeg",
    });
    storeThumbnail.mockRejectedValueOnce(
      Object.assign(new Error("s3 down"), { name: "ServiceUnavailable" }),
    );
    analyze.mockResolvedValueOnce(singleLowConcernResponse);
    ddbSend.mockResolvedValue({});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await invoke(baseMsg);

    expect(metricLines(log, "AnalysisCompleted")).toHaveLength(1);
    const failed = metricLines(log, "ThumbnailFailed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      Kind: "photo",
      reason: "store",
      error: "ServiceUnavailable",
      checkId: "chk_01",
      artifactId: "art_1",
    });
    expect(recordThumbnail).not.toHaveBeenCalled();
  });

  it("keeps the analysis when recording the thumbnail key fails, and counts it", async () => {
    getObjectBytes.mockResolvedValueOnce({
      bytes: Buffer.from("img-bytes"),
      contentType: "image/jpeg",
    });
    recordThumbnail.mockRejectedValueOnce(
      Object.assign(new Error("gone"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    analyze.mockResolvedValueOnce(singleLowConcernResponse);
    ddbSend.mockResolvedValue({});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await invoke(baseMsg);

    expect(metricLines(log, "AnalysisCompleted")).toHaveLength(1);
    expect(metricLines(log, "ThumbnailFailed")[0]).toMatchObject({
      reason: "record",
      error: "ConditionalCheckFailedException",
    });
    expect(enqueueTranslateArtifact).toHaveBeenCalledTimes(1);
  });

  it("drains the thumbnail write before a retryable analyzer failure rethrows", async () => {
    getObjectBytes.mockResolvedValueOnce({
      bytes: Buffer.from("img-bytes"),
      contentType: "image/jpeg",
    });
    let settled = false;
    storeThumbnail.mockImplementationOnce(
      () =>
        new Promise((resolve) =>
          setTimeout(() => {
            settled = true;
            resolve("checks/site-1/chk_01/art_1.thumb.webp");
          }, 5),
        ),
    );
    analyze.mockRejectedValueOnce(
      new AnalyzerError("throttled", { status: 429, retryable: true }),
    );
    vi.spyOn(console, "log").mockImplementation(() => {});

    const res = await invoke(baseMsg);

    expect(res.batchItemFailures).toEqual([{ itemIdentifier: "m1" }]);
    expect(settled).toBe(true);
    expect(recordThumbnail).toHaveBeenCalledTimes(1);
  });

  it("still records the thumbnail when the analysis fails permanently", async () => {
    getObjectBytes.mockResolvedValueOnce({
      bytes: Buffer.from("img-bytes"),
      contentType: "image/jpeg",
    });
    analyze.mockRejectedValueOnce(
      new AnalyzerError("bad", { status: 400, retryable: false }),
    );
    ddbSend.mockResolvedValue({});
    vi.spyOn(console, "log").mockImplementation(() => {});

    await invoke(baseMsg);

    expect(storeThumbnail).toHaveBeenCalledTimes(1);
    expect(recordThumbnail).toHaveBeenCalledTimes(1);
  });

  it("throws when ANALYZER_BASE_URL is not configured", async () => {
    delete process.env.ANALYZER_BASE_URL;
    await expect(invoke(baseMsg)).rejects.toThrow(/ANALYZER_BASE_URL/);
    expect(getObjectBytes).not.toHaveBeenCalled();
  });

  it("analyzes text-only evidence without fetching S3 bytes", async () => {
    analyze.mockResolvedValueOnce(singleLowConcernResponse);
    ddbSend.mockResolvedValue({});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await invoke({
      siteId: "site-1",
      checkId: "chk_01",
      artifactId: "art_text_1",
      capturedAt: "2026-08-21T15:00:00.000Z",
      text: "Trash is next to the west entrance.",
    });

    expect(getObjectBytes).not.toHaveBeenCalled();
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(analyze.mock.calls[0][0].media).toEqual([
      { type: "text", text: "Trash is next to the west entrance." },
    ]);
    // A description (no S3 key) is counted as Kind=text.
    expect(metricLines(log, "AnalysisCompleted")[0]).toMatchObject({
      Kind: "text",
      artifactId: "art_text_1",
    });
  });
});

it("publishes generation-fenced success for the recovery protocol", async () => {
  getObjectBytes.mockResolvedValue({
    bytes: Buffer.from("synthetic"),
    contentType: "image/jpeg",
  });
  analyze.mockResolvedValue(singleLowConcernResponse);
  ddbSend.mockResolvedValue({});
  await invoke({ ...baseMsg, analysisGeneration: "generation-1" });
  const transaction = ddbSend.mock.calls
    .map(([command]) => command.input)
    .find((input) => input.TransactItems);
  expect(
    transaction.TransactItems[0].Update.ExpressionAttributeValues[":status"],
  ).toBe("succeeded");
  expect(transaction.TransactItems[1].Put.Item.analysisGeneration).toBe(
    "generation-1",
  );
});
it("records exhaustion on the final transient delivery", async () => {
  analyze.mockRejectedValueOnce(
    new AnalyzerError("unavailable", { status: 503, retryable: true }),
  );
  const result = await handler(
    /** @type {any} */ ({
      Records: [
        {
          messageId: "last",
          attributes: { ApproximateReceiveCount: "5" },
          body: JSON.stringify({
            ...baseMsg,
            analysisGeneration: "generation-1",
          }),
        },
      ],
    }),
    /** @type {any} */ ({}),
    () => {},
  );
  expect(/** @type {any} */ (result).batchItemFailures).toEqual([]);
  const transaction = ddbSend.mock.calls
    .map(([command]) => command.input)
    .find((input) => input.TransactItems);
  expect(
    transaction.TransactItems[0].Update.ExpressionAttributeValues[":status"],
  ).toBe("exhausted");
  expect(transaction.TransactItems[1].Put.Item.retryable).toBe(true);
});
it("turns hard-timeout dead letters into observable exhaustion without analysis", async () => {
  await handler(
    /** @type {any} */ ({
      Records: [
        {
          messageId: "dead",
          eventSourceARN: `arn:aws:sqs:us-east-1:${"0".repeat(12)}:test-analysis-dlq`,
          body: JSON.stringify({
            ...baseMsg,
            analysisGeneration: "generation-1",
          }),
        },
      ],
    }),
    /** @type {any} */ ({}),
    () => {},
  );
  expect(analyze).not.toHaveBeenCalled();
  const transaction = ddbSend.mock.calls
    .map(([command]) => command.input)
    .find((input) => input.TransactItems);
  expect(
    transaction.TransactItems[0].Update.ExpressionAttributeValues[":status"],
  ).toBe("exhausted");
});
it("discards late results after the active generation changes", async () => {
  ddbSend.mockImplementation(async (command) => {
    if (command.input.TransactItems)
      throw Object.assign(new Error("stale"), {
        name: "TransactionCanceledException",
        CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
      });
    return {};
  });
  await invoke({ ...baseMsg, analysisGeneration: "generation-1" });
  expect(enqueueTranslateArtifact).not.toHaveBeenCalled();
});

it("reads a HEIC photo's display copy instead of decoding the original again", async () => {
  const { downscaleImage } = await import("../media/downscale.js");
  vi.mocked(downscaleImage).mockResolvedValueOnce({
    bytes: Buffer.from("normalized"),
    contentType: "image/jpeg",
  });
  getObjectBytes.mockResolvedValueOnce({
    bytes: Buffer.from("display-jpeg"),
    contentType: "image/jpeg",
  });
  analyze.mockResolvedValueOnce(singleLowConcernResponse);
  ddbSend.mockResolvedValue({});
  const displayS3Key = `${baseMsg.s3Key}.display.jpg`;
  await invoke({ ...baseMsg, displayS3Key });
  expect(getObjectBytes).toHaveBeenCalledOnce();
  expect(getObjectBytes).toHaveBeenCalledWith({
    bucket: "bucket",
    key: displayS3Key,
  });
  // Derivatives stay named after the original.
  expect(storeThumbnail).toHaveBeenCalledWith(
    expect.objectContaining({ s3Key: baseMsg.s3Key }),
  );
});

it("never reads a display key that is not the original's own sibling", async () => {
  getObjectBytes.mockResolvedValueOnce({
    bytes: Buffer.from("original"),
    contentType: "image/jpeg",
  });
  analyze.mockResolvedValueOnce(singleLowConcernResponse);
  ddbSend.mockResolvedValue({});
  await invoke({
    ...baseMsg,
    displayS3Key: "checks/other-site/chk/photo.display.jpg",
  });
  expect(getObjectBytes).toHaveBeenCalledWith({
    bucket: "bucket",
    key: baseMsg.s3Key,
  });
});

it("publishes litter without looking up site rules at an enabled site", async () => {
  vi.stubEnv("EXCEPTION_MODE", "active");
  vi.stubEnv("EXCEPTION_SITE_IDS", "");
  try {
    getObjectBytes.mockResolvedValue({
      bytes: Buffer.from("synthetic"),
      contentType: "image/jpeg",
    });
    analyze.mockResolvedValue(singleLowConcernResponse);
    ddbSend.mockResolvedValue({});
    const result = await invoke({
      ...baseMsg,
      text: undefined,
      analysisGeneration: "g",
    });
    expect(result.batchItemFailures).toEqual([]);
    expect(
      ddbSend.mock.calls.some(
        ([command]) => command.input.KeyConditionExpression,
      ),
    ).toBe(false);
    const tx = ddbSend.mock.calls.find(([cmd]) => cmd.input.TransactItems)?.[0]
      .input.TransactItems;
    expect(tx[1].Put.Item.concerns[0].category).toBe("Litter");
    expect(tx[1].Put.Item.siteRuleReview).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["active", "mixed", "shadow", "removed", "timeout", "empty"])(
  "publishes the correct concerns for %s exception verification",
  async (scenario) => {
    const sharp = (await import("sharp")).default;
    const bytes = await sharp({
      create: { width: 48, height: 48, channels: 3, background: "blue" },
    })
      .jpeg()
      .toBuffer();
    vi.stubEnv("EXCEPTION_MODE", scenario === "shadow" ? "shadow" : "active");
    vi.stubEnv("EXCEPTION_API_KEY", "synthetic");
    vi.stubEnv("AWS_ENDPOINT_URL_DYNAMODB", "http://127.0.0.1:8000");
    const compare = vi.fn(async () => {
      if (scenario === "timeout") throw new Error("timeout");
      return Response.json({
        model: { model_id: "test" },
        comparison_version: "1",
        decisions: [
          {
            conditionId: "wall",
            exceptionId: "ref",
            confidence: "high",
            materialChange: false,
            verdict: "same_accepted_condition",
            evidence: {
              scope: "whole_photo",
              additionalGraffiti: false,
              artwork: "Blue bird with split wing",
              landmark: "Red window with gold trim",
            },
          },
        ],
      });
    });
    vi.stubGlobal("fetch", compare);
    try {
      getObjectBytes.mockResolvedValue({ bytes, contentType: "image/jpeg" });
      const response = structuredClone(singleLowConcernResponse);
      const list = response.assessment.identified_conditions_of_concern;
      const graffiti = {
        ...list[0],
        condition_id: "wall",
        category: "Graffiti",
        description: "Blue bird mural",
        severity: 3,
      };
      response.assessment.identified_conditions_of_concern =
        scenario === "mixed" ? [graffiti, ...list] : [graffiti];
      analyze.mockResolvedValue(response);
      ddbSend.mockImplementation(async ({ input }) => {
        if (input.KeyConditionExpression)
          return {
            Items:
              scenario === "empty"
                ? []
                : [
                    {
                      exceptionId: "ref",
                      status: "active",
                      version: 1,
                      originalDescription: "Bird",
                    },
                  ],
          };
        if (input.Key?.sk.startsWith("EXCEPTION_IMAGE#"))
          return { Item: { jpeg: bytes } };
        if (scenario === "removed" && input.TransactItems?.length > 2)
          throw Object.assign(new Error("removed"), {
            name: "TransactionCanceledException",
          });
        return {};
      });
      const result = await invoke({
        ...baseMsg,
        text: undefined,
        analysisGeneration: "g",
      });
      expect(result.batchItemFailures).toEqual([]);
      const tx = ddbSend.mock.calls
        .map(([cmd]) => cmd.input.TransactItems)
        .filter(Boolean)
        .at(-1);
      let published = tx.at(-1).Put.Item;
      expect(compare).not.toHaveBeenCalled();
      if (scenario !== "empty") {
        expect(published.siteRuleReview.entries[0].concern.conditionId).toBe(
          "wall",
        );
        expect(
          published.concerns.map((/** @type {any} */ c) => c.category),
        ).toEqual(scenario === "mixed" ? ["Litter"] : []);
        const { applySiteRules } = await import("./site-rules.js");
        const job = { ...baseMsg, analysisGeneration: "g" };
        ddbSend
          .mockResolvedValueOnce({ Item: published })
          .mockResolvedValueOnce({ Item: job });
        await applySiteRules(job);
        const final = ddbSend.mock.calls
          .map(([cmd]) => cmd.input.TransactItems)
          .filter(Boolean)
          .at(-1);
        published = final[1].Put.Item;
        expect(published.siteRuleReview).toBeUndefined();
      }
      expect(compare).toHaveBeenCalledTimes(scenario === "empty" ? 0 : 1);
      expect(published.grade).toBe("Fair");
      expect(
        published.concerns.map((/** @type {any} */ c) => c.category),
      ).toEqual(
        scenario === "active"
          ? []
          : scenario === "mixed"
            ? ["Litter"]
            : ["Graffiti"],
      );
      expect(published.maxSeverity).toBe(
        scenario === "active" ? 0 : scenario === "mixed" ? 2 : 3,
      );
      expect(published.issueCount).toBe(scenario === "active" ? 0 : 1);
      expect(Boolean(published.appliedExceptions)).toBe(
        ["active", "mixed"].includes(scenario),
      );
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  },
);

it("drops a delayed rule job after a new generation replaces the analysis", async () => {
  const { applySiteRules } = await import("./site-rules.js");
  ddbSend.mockClear().mockResolvedValueOnce({
    Item: { analysisGeneration: "new", siteRuleReview: { entries: [] } },
  });
  await applySiteRules({ ...baseMsg, analysisGeneration: "old" });
  expect(ddbSend).toHaveBeenCalledTimes(1);
});
