import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { readFile } from "node:fs/promises";
import {
  analysisRevision,
  projectionKey,
} from "../analysis/duplicates/jobs.js";

const state = vi.hoisted(() => ({
  readImage: vi.fn(),
  clientOptions:
    /** @type {Parameters<typeof import("../analysis/duplicates/image-matcher.js").createComparisonClient>[0][]} */ ([]),
  records: new Map(),
  beforeSend: vi.fn(),
  beforeTransaction: vi.fn(),
  writes:
    /** @type {(import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput | import("@aws-sdk/lib-dynamodb").PutCommandInput)[]} */ ([]),
  sends: /** @type {object[]} */ ([]),
  compare:
    /** @type {import("vitest").Mock<import("../analysis/duplicates/image-matcher.js").Compare>} */ (
      vi.fn()
    ),
}));
vi.mock("../db.js", () => ({
  ddb: {
    send: async (
      /** @type {import("@aws-sdk/lib-dynamodb").GetCommand | import("@aws-sdk/lib-dynamodb").PutCommand | import("@aws-sdk/lib-dynamodb").QueryCommand | import("@aws-sdk/lib-dynamodb").TransactWriteCommand} */ command,
    ) => {
      const input = command.input;
      if (
        "Item" in input &&
        input.Item?.sk.startsWith("DUP_PEER_RECONCILIATION#")
      ) {
        const row = state.records.get(input.Item.sk) ?? {};
        const v = input.ExpressionAttributeValues ?? {};
        const acquire = (input.ConditionExpression ?? "").includes(
          "attribute_not_exists(completedAt)",
        );
        const cursorMatches = (input.ConditionExpression ?? "").includes(
          "lastPeerKey = :cursor",
        )
          ? row.lastPeerKey === v[":cursor"]
          : !(input.ConditionExpression ?? "").includes(
              "attribute_not_exists(lastPeerKey)",
            ) || row.lastPeerKey === undefined;
        if (
          !cursorMatches ||
          (acquire
            ? row.completedAt || (row.leaseUntil ?? 0) > v[":now"]
            : row.owner !== v[":owner"] ||
              ((input.ConditionExpression ?? "").includes(
                "leaseUntil > :now",
              ) &&
                row.leaseUntil <= v[":now"]))
        )
          throw Object.assign(new Error("Condition failed"), {
            name: "ConditionalCheckFailedException",
          });
        state.records.set(input.Item.sk, input.Item);
        return {};
      }
      if ("Key" in input) return { Item: state.records.get(input.Key?.sk) };
      if ("KeyConditionExpression" in input) {
        const values = input.ExpressionAttributeValues;
        return {
          Items: [...state.records.values()].filter(
            (row) =>
              row.sk?.startsWith("DUP_OBSERVATION#") &&
              row.sk >= values?.[":start"] &&
              row.sk <= values?.[":end"],
          ),
        };
      }
      if ("TransactItems" in input) {
        state.beforeTransaction(input);
        state.writes.push(input);
        for (const entry of input.TransactItems ?? [])
          if (entry.Put?.Item)
            state.records.set(entry.Put.Item.sk, entry.Put.Item);
        return {};
      }
      if ("Item" in input && input.Item) {
        state.writes.push(input);
        state.records.set(input.Item.sk, input.Item);
      }
      return {};
    },
  },
}));
vi.mock("../s3.js", () => ({
  headObject: async () => ({ lastModified: new Date() }),
  getObjectBytes: state.readImage,
}));
vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class {
    async send() {
      return {};
    }
  },
  PutObjectCommand: class {
    constructor(/** @type {object} */ input) {
      this.input = input;
    }
  },
}));
vi.mock("../analysis/api-key.js", () => ({
  getAnalyzerApiKey: async () => "private-test-key",
}));
vi.mock("../analysis/duplicates/image-features.js", () => ({
  prepareImage: vi.fn(async () => ({
    image: { content_type: "image/jpeg", base64: "image" },
    fingerprint: "fingerprint",
    perceptualHash: "0".repeat(64),
  })),
}));
vi.mock("../analysis/duplicates/image-matcher.js", async (importOriginal) => ({
  ...(await importOriginal()),
  createComparisonClient: (
    /** @type {Parameters<typeof import("../analysis/duplicates/image-matcher.js").createComparisonClient>[0]} */ options,
  ) => {
    state.clientOptions.push(options);
    return state.compare;
  },
}));
vi.mock("@aws-sdk/client-sqs", () => ({
  SQSClient: class {
    async send(/** @type {{input:object}} */ command) {
      await state.beforeSend();
      state.sends.push(command.input);
      return {};
    }
  },
  SendMessageCommand: class {
    constructor(/** @type {object} */ input) {
      this.input = input;
    }
  },
}));
import { handler } from "./duplicate-worker.js";

afterEach(() => vi.useRealTimers());

beforeEach(() => {
  state.readImage
    .mockReset()
    .mockResolvedValue({ bytes: Buffer.from("image"), contentLength: 5 });
  state.records.clear();
  state.writes = [];
  state.sends = [];
  state.beforeSend.mockReset();
  state.beforeTransaction.mockReset();
  state.compare.mockReset();
  state.clientOptions = [];
  delete process.env.DUPLICATE_COMPARISON_REQUESTS_PER_SECOND;
  process.env.DYNAMO_TABLE = "test";
  process.env.S3_UPLOAD_BUCKET = "uploads";
  process.env.DUPLICATE_QUEUE_URL = "queue";
  process.env.DUPLICATE_ANALYZER_BASE_URL = "https://analyzer.test/";
});
/** @returns {{current:Record<string,import("@aws-sdk/util-dynamodb").NativeAttributeValue>,target:Record<string,import("@aws-sdk/util-dynamodb").NativeAttributeValue>,projection:Record<string,import("@aws-sdk/util-dynamodb").NativeAttributeValue>,event:{Records:{messageId:string,body:string}[]}}} */
function setup() {
  const current = {
    pk: "SITE#site",
    sk: "CHECK#source#ANALYSIS#photo",
    status: "analyzed",
    analysisId: "source-analysis",
    checkId: "source",
    artifactId: "photo",
    analyzedAt: "2026-10-14T10:01:00Z",
    concerns: [
      {
        conditionId: "s1",
        category: "test-category",
        rating: 2,
        explanation: "pile",
      },
    ],
  };
  const target = {
    ...current,
    sk: "CHECK#target#ANALYSIS#photo",
    analysisId: "target-analysis",
    checkId: "target",
    analyzedAt: "2026-10-14T09:00:00Z",
    concerns: [
      {
        conditionId: "t1",
        category: "test-category",
        rating: 2,
        explanation: "pile",
      },
    ],
  };
  const projection = {
    ...projectionKey("site", "2026-10-14T09:00:00Z", "target:photo"),
    id: "target:photo",
    sourceId: "target:photo",
    siteId: "site",
    checkId: "target",
    artifactId: "photo",
    revision: analysisRevision(target),
    observedAt: "2026-10-14T09:00:00.000Z",
    availableAt: target.analyzedAt,
    conditions: [{ id: "t1", description: "pile" }],
    s3Key: "site/target",
    contentType: "image/jpeg",
  };
  state.records.set("DUP_COVERAGE", { coverageFrom: "2026-10-01T00:00:00Z" });
  state.records.set(current.sk, current);
  state.records.set(target.sk, target);
  state.records.set("CHECK#target#ART#photo", {
    s3Key: "site/target",
    capturedAt: "2026-10-14T09:00:00Z",
  });
  state.records.set(projection.sk, projection);
  state.records.set("CHECK#source#ART#photo", {
    capturedAt: "2026-10-14T10:00:00Z",
    s3Key: "site/source",
    contentType: "image/jpeg",
  });
  state.compare.mockImplementation(async (request) => ({
    comparison_version: "v1",
    model: { model_id: "test" },
    comparisons: request.candidates.map((c) => ({
      candidate_id: c.id,
      verdict: "same_issue",
      evidence_strength: "strong",
      reason: "Matching distinctive pile",
      source_region: "pile",
      candidate_region: "pile",
      evidence: {
        visual_identity: "clear",
        issue_mapping: request.mode === "context" ? "clear" : "none",
        matching_features: ["Blue crate with broken left handle"],
        visible_differences: ["Different object"],
        contradictions: [],
        description_conflict: "none",
        continuity_concern: "none",
      },
      condition_matches:
        request.mode === "context"
          ? [
              {
                evidence: {
                  visual_identity: "clear",
                  issue_mapping: "clear",
                  matching_features: ["Blue crate with broken left handle"],
                  visible_differences: [],
                  contradictions: [],
                  description_conflict: "none",
                  continuity_concern: "none",
                },
                source_condition_id:
                  request.source.context?.conditions[0]?.id ?? "missing-source",
                candidate_condition_id:
                  c.context?.conditions[0]?.id ?? "missing-candidate",
              },
            ]
          : [],
    })),
  }));
  return {
    current,
    target,
    projection,
    event: {
      Records: [
        {
          messageId: "message",
          body: JSON.stringify({
            siteId: "site",
            checkId: "source",
            artifactId: "photo",
            revision: analysisRevision(current),
          }),
        },
      ],
    },
  };
}
it("matches late-available prior captures without waiting for client guidance; writes atomic target checks", async () => {
  const { event, current } = setup();
  const result = await handler(
    /** @type {import("aws-lambda").SQSEvent} */ (event),
    /** @type {import("aws-lambda").Context} */ ({}),
    () => {},
  );
  expect(result).toEqual({ batchItemFailures: [] });
  expect(state.compare).toHaveBeenCalledTimes(2);
  const verification = state.compare.mock.calls[1][0];
  expect(verification.mode).toBe("context");
  expect(verification.purpose).toBe("visual_verification");
  expect(verification.source.id).toBe("target:photo");
  expect(verification.candidates[0].id).toBe("source:photo");
  expect(verification.source.image?.base64).toBeTruthy();
  expect(verification.candidates[0].image?.base64).toBeTruthy();
  const saved = state.records.get(
    `DUP_RESULT#source:photo#${analysisRevision(current)}`,
  );
  const issueKey = `DUP_ISSUE#source:photo#${analysisRevision(current)}#s1`;
  expect(state.records.get(issueKey).possibleDuplicate).toBe(true);
  const puts = state.writes.flatMap((w) =>
    "TransactItems" in w
      ? (w.TransactItems ?? []).map((e) => e.Put?.Item?.sk)
      : [w.Item?.sk],
  );
  expect(puts.indexOf(issueKey)).toBeLessThan(
    puts.indexOf(`DUP_RESULT#source:photo#${analysisRevision(current)}`),
  );
  expect(saved.latency.totalMs).toBeGreaterThanOrEqual(0);
  expect(saved.shadow).toBe(false);
  expect(saved.conditionResults[0].duplicateOf.conditionId).toBe("t1");
  expect(
    state.writes.some(
      (input) =>
        "TransactItems" in input &&
        input.TransactItems?.some(
          (entry) =>
            entry.ConditionCheck?.Key?.sk === "CHECK#target#ANALYSIS#photo",
        ),
    ),
  ).toBe(true);
});
it("records incomplete coverage and requeues the search when the amended projection is published", async () => {
  const { event, current, target } = setup();
  const compare = state.compare.getMockImplementation();
  if (!compare) throw new Error("Missing test comparison implementation");
  const amended = {
    ...target,
    concerns: [{ ...target.concerns[0], explanation: "changed" }],
  };
  state.compare.mockImplementationOnce(async (request) => {
    const result = await compare(request);
    state.records.set(target.sk, amended);
    return result;
  });

  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  const key = `DUP_RESULT#source:photo#${analysisRevision(current)}`;
  expect(state.records.get(key)).toMatchObject({
    processingState: "incomplete",
    possibleDuplicate: null,
    failedCandidateIds: ["target:photo"],
    candidateRevisions: [],
  });

  expect(
    await runJob({
      Records: [
        {
          messageId: "amended",
          body: JSON.stringify({
            siteId: "site",
            checkId: "target",
            artifactId: "photo",
            revision: analysisRevision(amended),
          }),
        },
      ],
    }),
  ).toEqual({ batchItemFailures: [] });
  expect(state.sends).toContainEqual({
    QueueUrl: "queue",
    MessageBody: event.Records[0].body,
  });
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(state.records.get(key)).toMatchObject({
    processingState: "complete",
    possibleDuplicate: true,
  });
});

it("finds a current match even when another candidate projection is stale", async () => {
  const { event, current, target } = setup();
  const other = addPeer("other", "2026-10-14T09:30:00.000Z");
  state.records.set(other.sk, {
    ...other,
    s3Key: "site/other",
    contentType: "image/jpeg",
  });
  state.records.set(target.sk, {
    ...target,
    concerns: [{ ...target.concerns[0], explanation: "changed" }],
  });

  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(
    state.records.get(`DUP_RESULT#source:photo#${analysisRevision(current)}`),
  ).toMatchObject({
    possibleDuplicate: true,
    failedCandidateIds: ["target:photo"],
    conditionResults: [{ duplicateOf: { observationId: "other:photo" } }],
  });
});

it.each([
  ["2026-10-14T10:00:00Z", "complete", false],
  ["2026-10-14T10:02:00Z", "incomplete", null],
])(
  "respects historical eligibility when the candidate was resolved at %s",
  async (resolvedAt, processingState, possibleDuplicate) => {
    const { event, current, projection } = setup();
    state.records.set(projection.sk, { ...projection, resolvedAt });
    expect(await runJob(event)).toEqual({ batchItemFailures: [] });
    expect(state.compare).not.toHaveBeenCalled();
    expect(
      state.records.get(`DUP_RESULT#source:photo#${analysisRevision(current)}`),
    ).toMatchObject({
      processingState,
      possibleDuplicate,
    });
  },
);

it("returns the SQS failure before restarting a search close to Lambda timeout", async () => {
  const { event, current, target } = setup();
  const compare = state.compare.getMockImplementation();
  if (!compare) throw new Error("Missing comparison stub");
  state.compare.mockImplementationOnce(async (request) => {
    const response = await compare(request);
    state.records.delete(target.sk);
    return response;
  });
  const remainingTime = vi.fn(() => 5_000);
  expect(
    await handler(
      /** @type {import("aws-lambda").SQSEvent} */ (event),
      {
        .../** @type {import("aws-lambda").Context} */ ({}),
        getRemainingTimeInMillis: remainingTime,
      },
      () => {},
    ),
  ).toEqual({ batchItemFailures: [{ itemIdentifier: "message" }] });
  expect(remainingTime).toHaveBeenCalledOnce();
  expect(
    state.records.has(`DUP_RESULT#source:photo#${analysisRevision(current)}`),
  ).toBe(false);
});
it("an old source revision does no model work", async () => {
  const { event, current } = setup();
  state.records.set(current.sk, { ...current, concerns: [] });
  const result = await handler(
    /** @type {import("aws-lambda").SQSEvent} */ (event),
    /** @type {import("aws-lambda").Context} */ ({}),
    () => {},
  );
  expect(result).toEqual({ batchItemFailures: [] });
  expect(state.compare).not.toHaveBeenCalled();
});

it("does not publish incremental positives for an artifact removed during comparison", async () => {
  const { event } = setup();
  const compare = state.compare.getMockImplementation();
  if (!compare) throw new Error("Missing comparison stub");
  state.compare.mockImplementation(async (request) => {
    const response = await compare(request);
    state.records.delete("CHECK#target#ART#photo");
    return response;
  });
  const result = await handler(
    /** @type {import("aws-lambda").SQSEvent} */ (event),
    /** @type {import("aws-lambda").Context} */ ({}),
    () => {},
  );
  expect(result).toEqual({ batchItemFailures: [] });
  expect(
    [...state.records.keys()].some((key) => key.startsWith("DUP_ISSUE#")),
  ).toBe(false);
  expect(
    [...state.records.values()].some(
      (row) =>
        row.sk?.startsWith("DUP_RESULT#") && row.possibleDuplicate === true,
    ),
  ).toBe(false);
});

it("rebuilds against the amended candidate when its new projection is available", async () => {
  const { event, current, target, projection } = setup();
  const compare = state.compare.getMockImplementation();
  if (!compare) throw new Error("Missing comparison stub");
  state.compare.mockImplementationOnce(async (request) => {
    const response = await compare(request);
    const amended = {
      ...target,
      concerns: [{ ...target.concerns[0], explanation: "changed" }],
    };
    state.records.set(target.sk, amended);
    state.records.set(projection.sk, {
      ...projection,
      revision: analysisRevision(amended),
    });
    return response;
  });
  const result = await handler(
    /** @type {import("aws-lambda").SQSEvent} */ (event),
    /** @type {import("aws-lambda").Context} */ ({}),
    () => {},
  );
  expect(result).toEqual({ batchItemFailures: [] });
  const saved = state.records.get(
    `DUP_RESULT#source:photo#${analysisRevision(current)}`,
  );
  expect(saved.conditionResults[0].duplicateOf.revision).toBe(
    analysisRevision(state.records.get(target.sk)),
  );
});

it("acknowledges a source deleted during a guarded write", async () => {
  const { event, current } = setup();
  state.beforeTransaction.mockImplementation(
    (
      /** @type {import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput} */ input,
    ) => {
      if (
        !input.TransactItems?.some((entry) =>
          entry.Put?.Item?.sk.startsWith("DUP_ISSUE#"),
        )
      )
        return;
      state.records.delete("CHECK#source#ART#photo");
      throw Object.assign(new Error("private transaction detail"), {
        name: "TransactionCanceledException",
        CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
      });
    },
  );
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await handler(
      /** @type {import("aws-lambda").SQSEvent} */ (event),
      /** @type {import("aws-lambda").Context} */ ({}),
      () => {},
    );
    expect(result).toEqual({ batchItemFailures: [] });
    expect(
      state.records.has(`DUP_RESULT#source:photo#${analysisRevision(current)}`),
    ).toBe(false);
    const logs = log.mock.calls.map(([line]) => JSON.parse(line));
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "duplicate_match_guard_failed",
        reason: "match_write_condition_changed",
        outcome: "refreshing",
      }),
    );
    expect(JSON.stringify(logs)).not.toContain("private transaction detail");
  } finally {
    log.mockRestore();
  }
});

it("bootstraps missing candidate history without calling normal analysis", async () => {
  const { event, current } = setup();
  state.records.delete("DUP_COVERAGE");
  await handler(
    /** @type {import("aws-lambda").SQSEvent} */ (event),
    /** @type {import("aws-lambda").Context} */ ({}),
    () => {},
  );
  const saved = state.records.get(
    `DUP_RESULT#source:photo#${analysisRevision(current)}`,
  );
  expect(state.records.get("DUP_COVERAGE")?.coverageFrom).toBeDefined();
  expect(saved.status).toBe("evaluated");
});

it("prepares newly registered uploads independently before any analysis exists", async () => {
  state.records.set("CHECK#source#ART#photo", {
    s3Key: "checks/site/source/photo",
    contentType: "image/jpeg",
  });
  const result = await handler(
    /** @type {import('aws-lambda').SQSEvent} */ (
      /** @type {unknown} */ ({
        Records: [
          {
            messageId: "prepare",
            body: JSON.stringify({
              siteId: "site",
              checkId: "source",
              artifactId: "photo",
              prepareOnly: true,
            }),
          },
        ],
      })
    ),
    /** @type {import('aws-lambda').Context} */ (/** @type {unknown} */ ({})),
    () => {},
  );
  expect(result).toEqual({ batchItemFailures: [] });
  expect(state.compare).not.toHaveBeenCalled();
  expect(state.writes).toHaveLength(0);
});

it("acknowledges permanent preparation rejections and retries only storage failures in the same batch", async () => {
  const { prepareImage } = await import(
    "../analysis/duplicates/image-features.js"
  );
  /** @type {typeof import("../analysis/duplicates/image-features.js")} */
  const real = await vi.importActual(
    "../analysis/duplicates/image-features.js",
  );
  vi.mocked(prepareImage)
    .mockImplementationOnce(real.prepareImage)
    .mockImplementationOnce(real.prepareImage);
  const heic = await readFile(
    new URL("../media/fixtures/synthetic.heic", import.meta.url),
  );
  const images = new Map([
    ["mislabeled", heic],
    ["corrupt", Buffer.from("not an image")],
    ["oversized", Buffer.alloc(10 * 1024 * 1024 + 1)],
  ]);
  state.readImage.mockImplementation(async ({ key }) => {
    if (key.startsWith("duplicate-prepared/"))
      throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
    if (key === "storage")
      throw Object.assign(new Error("private storage detail"), {
        name: "AccessDenied",
      });
    return { bytes: images.get(key) };
  });
  const Records = [...images.keys(), "storage"].map((artifactId) => {
    state.records.set(`CHECK#source#ART#${artifactId}`, {
      s3Key: artifactId,
      contentType: "image/jpeg",
    });
    return {
      messageId: artifactId,
      body: JSON.stringify({
        siteId: "site",
        checkId: "source",
        artifactId,
        prepareOnly: true,
      }),
    };
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await handler(
      /** @type {import("aws-lambda").SQSEvent} */ ({ Records }),
      /** @type {import("aws-lambda").Context} */ ({}),
      () => {},
    );
    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: "storage" }],
    });
    const logs = log.mock.calls.map(([line]) => JSON.parse(line));
    for (const [messageId, reason] of [
      ["mislabeled", "image_type_mismatch"],
      ["corrupt", "undecodable_input"],
      ["oversized", "input_too_large"],
    ]) {
      expect(logs).toContainEqual(
        expect.objectContaining({
          event: "duplicate_worker_complete",
          jobKind: "prepare",
          messageId,
          reason,
          outcome: "rejected",
          DuplicateWorkerFailures: 0,
        }),
      );
    }
    expect(JSON.stringify(logs)).not.toContain("private storage detail");
    expect(state.compare).not.toHaveBeenCalled();
    expect(state.writes).toHaveLength(0);
  } finally {
    log.mockRestore();
  }
});

it("acknowledges a terminal incomplete search without publishing a negative or retrying the queue", async () => {
  const { event, current } = setup();
  state.compare.mockRejectedValue(new Error("temporary outage"));
  const result = await handler(
    /** @type {import("aws-lambda").SQSEvent} */ (event),
    /** @type {import("aws-lambda").Context} */ ({}),
    () => {},
  );
  expect(result).toEqual({ batchItemFailures: [] });
  const saved = state.records.get(
    `DUP_RESULT#source:photo#${analysisRevision(current)}`,
  );
  expect(saved.processingState).toBe("incomplete");
  expect(saved.status).toBe("incomplete");
  expect(saved.possibleDuplicate).toBeNull();
  expect(saved.unassessedCandidateIds).toEqual(saved.failedCandidateIds);
  expect(saved.conditionResults[0]).toMatchObject({
    possibleDuplicate: null,
    assessmentOutcome: "incomplete",
    failedCandidateCount: 1,
  });
});

it("builds a missing prepared image and continues matching", async () => {
  const { event } = setup();
  state.readImage.mockImplementation(async ({ key }) => {
    if (key.startsWith("duplicate-prepared/"))
      throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
    return { bytes: Buffer.from("image"), contentLength: 5 };
  });
  const result = await handler(
    /** @type {import("aws-lambda").SQSEvent} */ (event),
    /** @type {import("aws-lambda").Context} */ ({}),
    () => {},
  );
  expect(result).toEqual({ batchItemFailures: [] });
  expect(state.compare).toHaveBeenCalled();
});

it("retries actual cache permission errors and emits safe job diagnostics", async () => {
  const { event } = setup();
  state.readImage.mockRejectedValue(
    Object.assign(new Error("private image location"), {
      name: "AccessDenied",
    }),
  );
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await handler(
      /** @type {import("aws-lambda").SQSEvent} */ (event),
      /** @type {import("aws-lambda").Context} */ ({}),
      () => {},
    );
    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: "message" }],
    });
    expect(state.compare).not.toHaveBeenCalled();
    const logs = log.mock.calls.map(([line]) => JSON.parse(line));
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "duplicate_worker_failed",
        errorName: "AccessDenied",
        siteId: "site",
        observationId: "source:photo",
        messageId: "message",
        jobKind: "compare",
      }),
    );
    expect(JSON.stringify(logs)).not.toContain("private image location");
  } finally {
    log.mockRestore();
  }
});

it("keeps lifecycle timing stable across redelivery", async () => {
  const { projection } = setup();
  const enqueuedAt = "2026-10-15T10:00:00.000Z";
  const event = {
    Records: [
      {
        messageId: "lifecycle",
        body: JSON.stringify({
          siteId: "site",
          checkId: "target",
          artifactId: "photo",
          revision: projection.revision,
          id: projection.id,
          observedAt: projection.observedAt,
          lifecycleChange: true,
          enqueuedAt,
        }),
      },
    ],
  };
  for (let i = 0; i < 2; i++) {
    await handler(
      /** @type {import("aws-lambda").SQSEvent} */ (event),
      /** @type {import("aws-lambda").Context} */ ({}),
      () => {},
    );
    expect(
      state.records.get(`DUP_RESULT#target:photo#${projection.revision}`)
        .queuedAt,
    ).toBe(enqueuedAt);
  }
});

it("wires configured aggregate pacing into uncached worker comparisons", async () => {
  const { event } = setup();
  process.env.DUPLICATE_COMPARISON_REQUESTS_PER_SECOND = "3";
  try {
    await handler(
      /** @type {import("aws-lambda").SQSEvent} */ (event),
      /** @type {import("aws-lambda").Context} */ ({}),
      () => {},
    );
    expect(state.clientOptions).toHaveLength(1);
    expect(state.clientOptions[0].pace).toBeTypeOf("function");
  } finally {
    delete process.env.DUPLICATE_COMPARISON_REQUESTS_PER_SECOND;
  }
});

/** @param {string} name @param {string} observedAt @param {string} category */
function addPeer(name, observedAt, category = "test-category") {
  const analysis = {
    pk: "SITE#site",
    sk: `CHECK#${name}#ANALYSIS#photo`,
    status: "analyzed",
    analysisId: `${name}-analysis`,
    checkId: name,
    artifactId: "photo",
    analyzedAt: observedAt,
    concerns: [
      {
        conditionId: `${name}-issue`,
        category,
        rating: 2,
        explanation: "pile",
      },
    ],
  };
  const peer = {
    ...projectionKey("site", observedAt, `${name}:photo`),
    id: `${name}:photo`,
    sourceId: `${name}:photo`,
    siteId: "site",
    checkId: name,
    artifactId: "photo",
    revision: analysisRevision(analysis),
    observedAt,
    availableAt: observedAt,
    conditions: [{ id: `${name}-issue`, category, description: "pile" }],
  };
  state.records.set(analysis.sk, analysis);
  state.records.set(`CHECK#${name}#ART#photo`, {});
  state.records.set(peer.sk, peer);
  state.records.set(`DUP_RESULT#${peer.id}#${peer.revision}`, {
    status: "evaluated",
    evaluatedAt: observedAt,
    candidateRevisions: [],
  });
  return peer;
}

/** @param {{Records:{messageId:string,body:string}[]}} event */
async function runJob(event) {
  return handler(
    /** @type {import("aws-lambda").SQSEvent} */ (event),
    /** @type {import("aws-lambda").Context} */ ({}),
    () => {},
  );
}

it("does not fan out again when a completed source job is redelivered and peers omit it", async () => {
  const { event } = setup();
  addPeer("newer", "2026-10-14T11:00:00.000Z");
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(state.sends).toHaveLength(1);
  // The peer has not run yet; its candidate list still omits this source.
  for (let i = 0; i < 4; i++)
    expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(state.sends).toHaveLength(1);
});

it("does not enqueue peers for excluded categories, shared sources, or the 72-hour boundary", async () => {
  const { event } = setup();
  addPeer("other-category", "2026-10-14T11:00:00.000Z", "other-category");
  addPeer("boundary", "2026-10-17T10:01:00.000Z");
  const missing = addPeer("missing-category", "2026-10-14T12:00:00.000Z");
  missing.conditions = [];
  const sameSource = addPeer("same-source", "2026-10-14T13:00:00.000Z");
  sameSource.sourceId = "source:photo";
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(state.sends).toHaveLength(0);
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(state.sends).toHaveLength(0);
});

it("still schedules an eligible late-available source missing from an evaluated peer", async () => {
  const { event, current } = setup();
  current.generatedAt = "2026-10-14T10:00:00.000Z";
  current.analyzedAt = "2026-10-14T13:00:00.000Z";
  event.Records[0].body = JSON.stringify({
    siteId: "site",
    checkId: "source",
    artifactId: "photo",
    revision: analysisRevision(current),
  });
  const peer = addPeer("newer", "2026-10-14T11:00:00.000Z");
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(state.sends).toEqual([
    {
      QueueUrl: "queue",
      MessageBody: JSON.stringify({
        siteId: "site",
        checkId: peer.checkId,
        artifactId: peer.artifactId,
        revision: peer.revision,
      }),
    },
  ]);
});

it("a new source revision gets its own peer reconciliation pass", async () => {
  const { event, current } = setup();
  addPeer("newer", "2026-10-14T11:00:00.000Z");
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  current.analysisId = "amended-analysis";
  event.Records[0].body = JSON.stringify({
    siteId: "site",
    checkId: "source",
    artifactId: "photo",
    revision: analysisRevision(current),
  });
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(state.sends).toHaveLength(2);
});

it("retries partial peer sends before checkpointing, then stops fanout on redelivery", async () => {
  const { event, current } = setup();
  addPeer("newer-one", "2026-10-14T11:00:00.000Z");
  addPeer("newer-two", "2026-10-14T12:00:00.000Z");
  state.beforeSend
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("SQS unavailable"));
  expect(await runJob(event)).toEqual({
    batchItemFailures: [{ itemIdentifier: "message" }],
  });
  const checkpoint = `DUP_PEER_RECONCILIATION#source:photo#${analysisRevision(current)}`;
  expect(state.records.get(checkpoint)?.completedAt).toBeUndefined();
  expect(state.sends).toHaveLength(1);
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(state.sends).toHaveLength(2);
  expect(state.records.has(checkpoint)).toBe(true);
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(state.sends).toHaveLength(2);
});

it("does not cascade when queued peer jobs themselves are repeatedly delivered", async () => {
  const { event } = setup();
  addPeer("newer-one", "2026-10-14T11:00:00.000Z");
  addPeer("newer-two", "2026-10-14T12:00:00.000Z");
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  // Simulate SQS redelivery of every generated job, including jobs generated
  // during the drain. A missing-candidate-only guard repeatedly schedules peers.
  let consumed = 0;
  while (consumed < state.sends.length && consumed < 20) {
    const sent = /** @type {{MessageBody:string}} */ (state.sends[consumed++]);
    const job = {
      Records: [{ messageId: `peer-${consumed}`, body: sent.MessageBody }],
    };
    for (let i = 0; i < 3; i++)
      expect(await runJob(job)).toEqual({ batchItemFailures: [] });
  }
  expect(consumed).toBe(state.sends.length);
  expect(state.sends.length).toBeLessThanOrEqual(3);
});

it("reconciles a peer's pending original link after same-revision recovery without restarting fanout", async () => {
  const { event, current, target } = setup();
  const peer = addPeer("newer", "2026-10-14T11:00:00.000Z");
  const sourceRevision = analysisRevision(current);
  const sourceRef = {
    observationId: "source:photo",
    conditionId: "s1",
    revision: sourceRevision,
  };
  const peerResult = state.records.get(
    `DUP_RESULT#${peer.id}#${peer.revision}`,
  );
  Object.assign(peerResult, {
    candidateRevisions: [{ id: "source:photo", revision: sourceRevision }],
    conditionResults: [
      {
        conditionId: "newer-issue",
        possibleDuplicate: true,
        matchStrength: "strong",
        duplicateOf: sourceRef,
      },
    ],
  });
  // Real guidance/task records allow the worker's actual reconciliation code
  // to publish a link once the source's previously incomplete chain recovers.
  for (const [name, conditionId] of [
    ["source", "s1"],
    ["target", "t1"],
    ["newer", "newer-issue"],
  ]) {
    const task = {
      pk: "SITE#site",
      sk: `TASK#${name}`,
      taskId: name,
      checkId: name,
      assessmentId: name,
      conditionId,
      sourceArtifactIds: ["photo"],
      status: "open",
      createdAt: "2026-10-14T09:00:00Z",
      updatedAt: "2026-10-14T09:00:00Z",
      shortId: name,
    };
    state.records.set(task.sk, task);
    state.records.set(`GUIDANCE_CURRENT#${JSON.stringify([name, "photo"])}`, {
      assessmentId: name,
    });
    state.records.set(`ASSESSMENT#${name}#COND#${conditionId}`, {
      taskIds: [name],
    });
  }
  state.records.set(`DUP_RESULT#target:photo#${analysisRevision(target)}`, {
    status: "evaluated",
    conditionResults: [
      { conditionId: "t1", possibleDuplicate: false, status: "evaluated" },
    ],
  });
  const compare = state.compare.getMockImplementation();
  state.compare.mockRejectedValue(new Error("temporary outage"));
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(
    state.records.get(`DUP_RESULT#source:photo#${sourceRevision}`).status,
  ).toBe("incomplete");
  expect(state.records.get("DUP_LINK#newer")).toBeUndefined();
  const checkpoint = state.records.get(
    `DUP_PEER_RECONCILIATION#source:photo#${sourceRevision}`,
  );
  expect(checkpoint.completedAt).toBeDefined();
  expect(state.sends).toHaveLength(0);
  if (!compare) throw new Error("Missing comparison stub");
  state.compare.mockImplementation(compare);
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(state.records.get("DUP_LINK#newer")).toMatchObject({
    originalTaskId: "target",
    matchedObservationId: "source:photo",
  });
  expect(state.sends).toHaveLength(0);
  expect(
    state.records.get(`DUP_PEER_RECONCILIATION#source:photo#${sourceRevision}`)
      .completedAt,
  ).toBe(checkpoint.completedAt);
});

it("overlapping worker deliveries retry the contender and send peers only once", async () => {
  const { event } = setup();
  addPeer("newer", "2026-10-14T11:00:00.000Z");
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  state.beforeSend.mockImplementationOnce(async () => {
    await gate;
  });
  const first = runJob(event);
  await vi.waitFor(() => expect(state.beforeSend).toHaveBeenCalledTimes(1));
  expect(await runJob(event)).toEqual({
    batchItemFailures: [{ itemIdentifier: "message" }],
  });
  release();
  expect(await first).toEqual({ batchItemFailures: [] });
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(state.sends).toHaveLength(1);
});

it("delivers every peer when sequential SQS sends take longer than the original lease", async () => {
  vi.useFakeTimers();
  const { event, current } = setup();
  // Insert peers backwards to verify that saved progress uses stable sorted
  // projection keys, rather than query/array order.
  for (let i = 8; i >= 1; i--)
    addPeer(`peer-${i}`, `2026-10-14T11:0${i}:00.000Z`);
  state.beforeSend.mockImplementation(async () => {
    await vi.advanceTimersByTimeAsync(12_000);
  });
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(
    state.sends.map(
      (sent) =>
        JSON.parse(/** @type {{MessageBody:string}} */ (sent).MessageBody)
          .checkId,
    ),
  ).toEqual([
    "peer-1",
    "peer-2",
    "peer-3",
    "peer-4",
    "peer-5",
    "peer-6",
    "peer-7",
    "peer-8",
  ]);
  const checkpoint = state.records.get(
    `DUP_PEER_RECONCILIATION#source:photo#${analysisRevision(current)}`,
  );
  expect(checkpoint.completedAt).toBeDefined();
  expect(checkpoint.lastPeerKey).toContain("peer-8:photo");
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(state.sends).toHaveLength(8);
});

it("persists partial coverage without caching the partial analyzer response", async () => {
  const { event, current } = setup();
  addPeer("other", "2026-10-14T08:00:00.000Z");
  const success = state.compare.getMockImplementation();
  if (!success) throw new Error("missing comparison fixture");
  state.compare.mockImplementationOnce(async (request) => {
    const response = await success(request);
    const valid = response.comparisons.find(
      (row) => row.candidate_id === "target:photo",
    );
    if (!valid) throw new Error("missing target");
    return {
      ...response,
      comparison_version: "issue-structured-v14",
      status: "partial",
      comparisons: [
        { ...valid, verdict: "different_issue", condition_matches: [] },
      ],
      failed_candidates: [
        {
          candidate_id: "other:photo",
          reason: "identity_details",
          attempts: 2,
        },
      ],
    };
  });
  const result = await runJob(event);
  expect(result).toEqual({ batchItemFailures: [] });
  const saved = state.records.get(
    `DUP_RESULT#source:photo#${analysisRevision(current)}`,
  );
  expect(saved.failedCandidateIds).toEqual(["other:photo"]);
  expect(saved.processingState).toBe("incomplete");
  expect(saved.comparisons).toHaveLength(1);
  expect(
    [...state.records.keys()].filter((key) =>
      key.startsWith("DUP_COMPARISON#"),
    ),
  ).toEqual([]);
});

it.each([true, false])(
  "records an incomplete source after permanent rejection (history: %s)",
  async (history) => {
    const { event, current, projection } = setup();
    if (!history) state.records.delete(projection.sk);
    const { prepareImage } = await import(
      "../analysis/duplicates/image-features.js"
    );
    if (history) {
      // High-frequency pixels survive the foreground downscale but exceed
      // the comparison JPEG limit. Keep the fixture synthetic and in memory.
      const { default: sharp } = await import("sharp");
      const pixels = Buffer.alloc(1200 * 1200 * 3);
      let seed = 11;
      for (let i = 0; i < pixels.length; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        pixels[i] = seed >>> 24;
      }
      const bytes = await sharp(pixels, {
        raw: { width: 1200, height: 1200, channels: 3 },
      })
        .png()
        .toBuffer();
      state.records.get("CHECK#source#ART#photo").contentType = "image/png";
      state.readImage.mockImplementation(async ({ key }) => {
        if (key.startsWith("duplicate-prepared/"))
          throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
        return { bytes };
      });
      /** @type {typeof import("../analysis/duplicates/image-features.js")} */
      const real = await vi.importActual(
        "../analysis/duplicates/image-features.js",
      );
      vi.mocked(prepareImage).mockImplementationOnce(real.prepareImage);
    } else {
      const { DownscaleError } = await import("../media/downscale.js");
      vi.mocked(prepareImage).mockRejectedValueOnce(
        new DownscaleError("private detail", "normalized_too_large"),
      );
    }
    expect(await runJob(event)).toEqual({ batchItemFailures: [] });
    const saved = state.records.get(
      `DUP_RESULT#source:photo#${analysisRevision(current)}`,
    );
    expect(saved).toMatchObject({
      status: "incomplete",
      processingState: "incomplete",
      possibleDuplicate: null,
      reason: "normalized_too_large",
      comparisons: [],
      conditionResults: [
        { assessmentOutcome: "incomplete", possibleDuplicate: null },
      ],
    });
    expect(saved.unassessedCandidateIds).toEqual(
      history ? ["target:photo"] : [],
    );
    expect(JSON.stringify(saved)).not.toContain("private detail");
    expect(state.compare).not.toHaveBeenCalled();
  },
);

it("excludes only the permanently rejected candidate and verifies the valid neighbor", async () => {
  const { event, current } = setup();
  const peer = addPeer("valid", "2026-10-14T08:00:00.000Z");
  Object.assign(peer, { s3Key: "site/valid", contentType: "image/jpeg" });
  const { prepareImage } = await import(
    "../analysis/duplicates/image-features.js"
  );
  const { DownscaleError } = await import("../media/downscale.js");
  const mock = vi.mocked(prepareImage);
  const success = mock.getMockImplementation();
  if (!success) throw new Error("missing fixture");
  mock
    .mockImplementationOnce(success)
    .mockRejectedValueOnce(
      new DownscaleError("private detail", "image_type_mismatch"),
    );
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  const saved = state.records.get(
    `DUP_RESULT#source:photo#${analysisRevision(current)}`,
  );
  expect(saved.failedCandidateIds).toEqual(["target:photo"]);
  expect(saved.unassessedCandidateIds).toEqual(["target:photo"]);
  expect(saved.conditionResults[0].duplicateOf?.observationId).toBe(
    "valid:photo",
  );
  expect(
    state.compare.mock.calls.map(([request]) =>
      request.candidates.map((c) => c.id),
    ),
  ).toEqual([["valid:photo"], ["source:photo"]]);
  expect(state.compare.mock.calls[1][0].source.image?.base64).toBe("image");
});

it("does not send an empty batch or publish a negative when every candidate is rejected", async () => {
  const { event, current } = setup();
  const { prepareImage } = await import(
    "../analysis/duplicates/image-features.js"
  );
  const { DownscaleError } = await import("../media/downscale.js");
  const mock = vi.mocked(prepareImage);
  const success = mock.getMockImplementation();
  if (!success) throw new Error("missing fixture");
  mock
    .mockImplementationOnce(success)
    .mockRejectedValueOnce(new DownscaleError("invalid"));
  expect(await runJob(event)).toEqual({ batchItemFailures: [] });
  expect(state.compare).not.toHaveBeenCalled();
  expect(
    state.records.get(`DUP_RESULT#source:photo#${analysisRevision(current)}`),
  ).toMatchObject({
    processingState: "incomplete",
    possibleDuplicate: null,
    failedCandidateIds: ["target:photo"],
  });
});

it("retries a candidate storage error instead of recording a permanent rejection", async () => {
  const { event, current } = setup();
  state.readImage.mockImplementation(async ({ key }) => {
    if (key === "site/target")
      throw Object.assign(new Error("private"), { name: "AccessDenied" });
    return { bytes: Buffer.from("image") };
  });
  expect(await runJob(event)).toEqual({
    batchItemFailures: [{ itemIdentifier: "message" }],
  });
  expect(state.compare).not.toHaveBeenCalled();
  expect(
    state.records.has(`DUP_RESULT#source:photo#${analysisRevision(current)}`),
  ).toBe(false);
});
