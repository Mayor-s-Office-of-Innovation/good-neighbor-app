import {
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";

const enqueue = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../analysis/translate-enqueue.js", async (original) => ({
  ...(await original()),
  enqueueTranslateArtifact: enqueue,
}));

// Mock the Document Client so the handlers' writes hit a spy, not AWS.
const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../db.js", () => ({ ddb: { send } }));

const { readCheckPolicy } = await import(
  "../analysis/guidance/check-policy.js"
);
const { getConfig } = await import("../config.js");

const {
  createCheck,
  completeCheck,
  listChecks,
  getCheck,
  getCheckEvidenceBatch,
  getCaptureGuidance,
  evidenceSummary,
} = await import("./checks.js");

/**
 * @param {object} opts
 * @param {string} [opts.checkId] idempotency-key header
 * @param {string} [opts.siteClaim] custom:siteId JWT claim
 * @param {unknown} [opts.body]
 * @returns {import("aws-lambda").APIGatewayProxyEventV2WithJWTAuthorizer}
 */
function checkEvent({ checkId, siteClaim, body }) {
  return /** @type {any} */ ({
    headers: checkId ? { "idempotency-key": checkId } : {},
    requestContext: siteClaim
      ? { authorizer: { jwt: { claims: { "custom:siteId": siteClaim } } } }
      : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * @param {any} event
 * @returns {Promise<any>}
 */
const invoke = (event) =>
  /** @type {any} */ (createCheck(event, /** @type {any} */ ({}), () => {}));

describe("createCheck", () => {
  beforeEach(() => {
    send.mockReset();
    process.env.S3_UPLOAD_BUCKET = "bucket";
    process.env.SQS_QUEUE_URL = "queue";
    process.env.DYNAMO_TABLE = "gnp-test-app";
  });

  it("400s without an idempotency-key", async () => {
    const res = await invoke(checkEvent({ siteClaim: "site-1" }));
    expect(res.statusCode).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it("writes the header conditionally, keyed to the derived siteId", async () => {
    send.mockResolvedValueOnce({}).mockResolvedValueOnce({});

    const res = await invoke(
      checkEvent({ checkId: "chk_01", siteClaim: "site-1", body: {} }),
    );

    expect(res.statusCode).toBe(201);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetCommand);
    const cmd = send.mock.calls[1][0];
    expect(cmd).toBeInstanceOf(PutCommand);
    expect(cmd.input.TableName).toBe("gnp-test-app");
    // pk is the shared tenant partition, so idempotency conditions on sk.
    expect(cmd.input.ConditionExpression).toBe("attribute_not_exists(sk)");
    expect(cmd.input.Item).toMatchObject({
      pk: "SITE#site-1",
      sk: "CHECK#chk_01",
      gsi1pk: "SITE#site-1",
      checkId: "chk_01",
      status: "in_progress",
      policyBinding: {
        rubricId: "good-neighbor-app",
        rubricVersion: "3.0.0",
        policyVersion: "actions-escalations-v11",
      },
      issueCount: 0,
      maxSeverity: 0,
    });
    // gsi1sk mirrors startedAt so the timeline query sorts chronologically.
    expect(cmd.input.Item.gsi1sk).toBe(cmd.input.Item.startedAt);
  });

  it("pins only new checks to the active release and uses the bundled pair after rollback", async () => {
    const releaseId = "bf37625e-a5e0-45f3-a342-0bedc321f86a";
    const policyVersion = `policy-${releaseId}`;
    const analyzerBase = { id: "good-neighbor-app", version: "3.0.0" };
    const rubric = { id: analyzerBase.id, version: `release-${releaseId}` };
    const digest = "a".repeat(64);
    let active = /** @type {string | null} */ (null);
    const headers = new Map();
    send.mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        /** @type {Record<string, unknown>} */
        const items = {
          ACTIVE: { revision: 1, releaseId: active },
          [`PUBLICATION#${releaseId}`]: {
            releaseId,
            policyVersion,
            analyzerBase,
            rubric,
            sourceDigest: digest,
            artifactDigest: digest,
          },
          [`RELEASE#${releaseId}`]: {
            releaseId,
            analyzerBase,
            digest,
            catalog: { policyVersion },
          },
        };
        return { Item: items[command.input.Key?.sk] };
      }
      expect(command).toBeInstanceOf(PutCommand);
      const item = command.input.Item;
      if (headers.has(item.checkId)) {
        throw Object.assign(new Error("exists"), {
          name: "ConditionalCheckFailedException",
        });
      }
      headers.set(item.checkId, item);
      return {};
    });
    /** @param {string} checkId */
    const start = (checkId) =>
      invoke(checkEvent({ checkId, siteClaim: "site-1" }));
    expect((await start("before")).statusCode).toBe(201);
    active = releaseId;
    expect((await start("after")).statusCode).toBe(201);
    expect((await start("before")).statusCode).toBe(200);
    active = null;
    expect((await start("restored")).statusCode).toBe(201);
    // Subsequent registration/evaluation sees the header binding after rollback.
    const { dynamoTable } = getConfig();
    expect(await readCheckPolicy(dynamoTable, "site-1", "before")).toEqual(
      headers.get("before").policyBinding,
    );
    expect(await readCheckPolicy(dynamoTable, "site-1", "after")).toEqual(
      headers.get("after").policyBinding,
    );
    expect(
      send.mock.calls
        .map(([command]) => command)
        .filter((command) => command instanceof GetCommand)
        .map((command) => command.input.Key?.sk),
    ).toEqual(["ACTIVE", "ACTIVE", "ACTIVE", "ACTIVE"]);
    expect(headers.get("before").policyBinding.policyVersion).toBe(
      "actions-escalations-v11",
    );
    expect(headers.get("after").policyBinding).toEqual({
      policyVersion,
      rubricId: rubric.id,
      rubricVersion: rubric.version,
    });
    expect(headers.get("restored").policyBinding).toEqual(
      headers.get("before").policyBinding,
    );
  });

  it("emits one CheckStarted metric line on a fresh header", async () => {
    send.mockResolvedValueOnce({}).mockResolvedValueOnce({});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await invoke(
      checkEvent({ checkId: "chk_01", siteClaim: "site-1", body: {} }),
    );

    const lines = log.mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(lines).toEqual([
      expect.objectContaining({
        marker: "CheckStarted",
        FlowType: "perimeter",
        CheckStarted: 1,
        siteId: "site-1",
        checkId: "chk_01",
      }),
    ]);
    log.mockRestore();
  });

  it("preserves an offline start separately from server receipt", async () => {
    send.mockResolvedValueOnce({}).mockResolvedValueOnce({});
    const res = await invoke(
      checkEvent({
        checkId: "chk_01",
        siteClaim: "site-1",
        body: { startedAt: "2026-10-12T23:59:00-07:00" },
      }),
    );
    expect(res.statusCode).toBe(201);
    const row = send.mock.calls.find(
      ([command]) => command instanceof PutCommand,
    )?.[0].input.Item;
    expect(row.startedAt).toBe("2026-10-13T06:59:00.000Z");
    expect(row.gsi1sk).toBe(row.startedAt);
    expect(row.startedAtSource).toBe("client");
    expect(row.receivedAt > row.startedAt).toBe(true);
  });

  it.each(["", null, "2026-02-30T00:00:00Z", "2026-10-12 23:59:00"])(
    "rejects invalid start %s before writing",
    async (startedAt) => {
      const res = await invoke(
        checkEvent({
          checkId: "chk_01",
          siteClaim: "site-1",
          body: { startedAt },
        }),
      );
      expect(res.statusCode).toBe(400);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("stores receipt time for a start from a fast device clock", async () => {
    send.mockResolvedValueOnce({}).mockResolvedValueOnce({});
    const res = await invoke(
      checkEvent({
        checkId: "chk_01",
        siteClaim: "site-1",
        body: { startedAt: "2999-01-01T00:00:00Z" },
      }),
    );
    expect(res.statusCode).toBe(201);
    const row = send.mock.calls.find(
      ([command]) => command instanceof PutCommand,
    )?.[0].input.Item;
    expect(row.startedAt).toBe(row.receivedAt);
    expect(row.startedAtSource).toBe("client");
  });

  it("emits no CheckStarted metric on an idempotent replay", async () => {
    send.mockResolvedValueOnce({}).mockRejectedValueOnce(
      Object.assign(new Error("exists"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const res = await invoke(
      checkEvent({ checkId: "chk_01", siteClaim: "site-1", body: {} }),
    );

    expect(res.statusCode).toBe(200);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("ignores a legacy places list in the body", async () => {
    send.mockResolvedValueOnce({}).mockResolvedValueOnce({});

    const res = await invoke(
      checkEvent({
        checkId: "chk_01",
        siteClaim: "site-1",
        body: {
          places: [
            { placeId: "place-north", placeName: "North", skipped: false },
          ],
        },
      }),
    );

    expect(res.statusCode).toBe(201);
    expect(send.mock.calls[1][0].input.Item).not.toHaveProperty("places");
  });

  it("400s on a malformed JSON body", async () => {
    const res = await invoke(
      /** @type {any} */ ({
        headers: { "idempotency-key": "chk_01" },
        requestContext: {
          authorizer: { jwt: { claims: { "custom:siteId": "site-1" } } },
        },
        body: "{not json",
      }),
    );
    expect(res.statusCode).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it("never takes siteId from the body", async () => {
    send.mockResolvedValueOnce({}).mockResolvedValueOnce({});

    await invoke(
      checkEvent({
        checkId: "chk_01",
        siteClaim: "site-1",
        body: { siteId: "evil-site" },
      }),
    );

    const cmd = send.mock.calls[1][0];
    expect(cmd.input.Item.pk).toBe("SITE#site-1");
  });

  it("treats a replayed checkId as an idempotent success", async () => {
    send.mockResolvedValueOnce({}).mockRejectedValueOnce(
      Object.assign(new Error("exists"), {
        name: "ConditionalCheckFailedException",
      }),
    );

    const res = await invoke(
      checkEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      checkId: "chk_01",
      status: "in_progress",
    });
  });

  it("rethrows a non-conditional DynamoDB error", async () => {
    send.mockRejectedValueOnce(new Error("throughput exceeded"));
    await expect(
      invoke(checkEvent({ checkId: "chk_01", siteClaim: "site-1" })),
    ).rejects.toThrow("throughput exceeded");
  });
});

/**
 * @param {object} opts
 * @param {string} [opts.checkId] path param
 * @param {string} [opts.siteClaim] custom:siteId JWT claim
 * @param {unknown} [opts.body]
 * @returns {import("aws-lambda").APIGatewayProxyEventV2WithJWTAuthorizer}
 */
function completeEvent({ checkId, siteClaim, body }) {
  return /** @type {any} */ ({
    pathParameters: checkId ? { checkId } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
    requestContext: siteClaim
      ? { authorizer: { jwt: { claims: { "custom:siteId": siteClaim } } } }
      : {},
  });
}

/**
 * @param {any} event
 * @returns {Promise<any>}
 */
const invokeComplete = (event) =>
  /** @type {any} */ (completeCheck(event, /** @type {any} */ ({}), () => {}));

/**
 * The CHECK# header item, as the children query returns it alongside artifacts
 * and analyses.
 * @param {string} [status]
 * @returns {object}
 */
const headerItem = (status = "in_progress") => ({
  sk: "CHECK#chk_01",
  checkId: "chk_01",
  status,
});

/**
 * A registered ART# item (one per captured photo). `completeCheck` gates on
 * every one of these having a matching ANALYSIS# item. Carries an image
 * contentType + s3Key like a real photo registration so the evidence summary
 * counts it as a photo.
 * @param {string} artifactId
 * @param {string} placeId
 * @param {string} placeName
 * @returns {object}
 */
const artifactItem = (artifactId, placeId, placeName = placeId) => ({
  sk: `CHECK#chk_01#ART#${placeId}#${artifactId}`,
  artifactId,
  placeId,
  placeName,
  contentType: "image/jpeg",
  s3Key: `checks/site-1/chk_01/${placeId}/${artifactId}`,
});

/**
 * A registered text-only ART# item (the "describe instead" path): `text`, no
 * `s3Key`, no contentType.
 * @param {string} artifactId
 * @param {string} placeId
 * @returns {object}
 */
const textArtifactItem = (artifactId, placeId) => ({
  sk: `CHECK#chk_01#ART#${placeId}#${artifactId}`,
  artifactId,
  placeId,
  text: "The whole block is clear, no litter or encampments.",
});

/**
 * @param {string} artifactId
 * @param {string} placeId
 * @param {string} placeName
 * @param {string} grade
 * @param {string} category
 * @param {number} rating
 */
const analyzedItem = (
  artifactId,
  placeId,
  placeName,
  grade,
  category,
  rating,
) => ({
  sk: `CHECK#chk_01#ANALYSIS#${artifactId}`,
  status: "analyzed",
  artifactId,
  placeId,
  placeName,
  grade,
  gradeDescription: `${placeName} summary (${grade})`,
  rubricVersion: "1.0.0",
  concerns: [{ category, rating, explanation: "x", evidenceIndices: [] }],
});

/**
 * A permanent-failure ANALYSIS# marker: carries no concerns, but still counts
 * toward coverage so a failed photo can't block completion.
 * @param {string} artifactId
 * @returns {object}
 */
const failedItem = (artifactId) => ({
  sk: `CHECK#chk_01#ANALYSIS#${artifactId}`,
  status: "failed",
  artifactId,
  error: { code: "invalid_request", message: "bad" },
});

describe("completeCheck", () => {
  beforeEach(() => {
    send.mockReset();
    process.env.S3_UPLOAD_BUCKET = "bucket";
    process.env.SQS_QUEUE_URL = "queue";
    process.env.DYNAMO_TABLE = "gnp-test-app";
  });

  it("keeps offline finish and start times through completion and replay", async () => {
    const startedAt = "2026-10-13T06:59:00.000Z";
    const completedAt = "2026-10-13T07:03:00.000Z";
    const header = {
      ...headerItem(),
      startedAt,
      receivedAt: "2026-10-14T18:00:00.000Z",
      startedAtSource: "client",
    };
    send.mockResolvedValueOnce({ Items: [header] }).mockResolvedValueOnce({});
    const event = completeEvent({
      checkId: "chk_01",
      siteClaim: "site-1",
      body: { completedAt },
    });
    expect((await invokeComplete(event)).statusCode).toBe(200);
    const writes = send.mock.calls[1][0].input.TransactItems;
    expect(writes[0].Update.ExpressionAttributeValues[":completedAt"]).toBe(
      completedAt,
    );
    expect(
      writes[0].Update.ExpressionAttributeValues[":now"] > completedAt,
    ).toBe(true);
    expect(writes[1].Put.Item).toMatchObject({ startedAt, completedAt });
    send
      .mockResolvedValueOnce({ Items: [{ ...header, status: "completed" }] })
      .mockRejectedValueOnce(
        Object.assign(new Error("already complete"), {
          name: "TransactionCanceledException",
        }),
      );
    expect((await invokeComplete(event)).statusCode).toBe(200);
    expect(send.mock.calls[3][0].input.TransactItems[1].Put.Item).toEqual(
      writes[1].Put.Item,
    );
  });

  it.each(["", null, "2026-02-30T00:00:00Z", "2026-10-12 23:59:00"])(
    "rejects invalid completion %s without writing",
    async (completedAt) => {
      send.mockResolvedValueOnce({ Items: [headerItem()] });
      const res = await invokeComplete(
        completeEvent({
          checkId: "chk_01",
          siteClaim: "site-1",
          body: { completedAt },
        }),
      );
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe("invalid_completed_at");
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it("replays a completed check whatever finish time the body holds", async () => {
    send
      .mockResolvedValueOnce({
        Items: [{ ...headerItem(), status: "completed" }],
      })
      .mockRejectedValueOnce(
        Object.assign(new Error("already complete"), {
          name: "TransactionCanceledException",
        }),
      );
    const res = await invokeComplete(
      completeEvent({
        checkId: "chk_01",
        siteClaim: "site-1",
        body: { completedAt: "garbage" },
      }),
    );
    expect(res.statusCode).toBe(200);
  });

  it("treats an unreadable body as an omitted finish time", async () => {
    send
      .mockResolvedValueOnce({ Items: [headerItem()] })
      .mockResolvedValueOnce({});
    const event = completeEvent({ checkId: "chk_01", siteClaim: "site-1" });
    event.body = "{not json";
    const res = await invokeComplete(event);
    expect(res.statusCode).toBe(200);
    const values =
      send.mock.calls[1][0].input.TransactItems[0].Update
        .ExpressionAttributeValues;
    expect(values[":completedAt"]).toBe(values[":now"]);
  });

  it("stores receipt time for a finish from a fast device clock", async () => {
    send
      .mockResolvedValueOnce({ Items: [headerItem()] })
      .mockResolvedValueOnce({});
    const res = await invokeComplete(
      completeEvent({
        checkId: "chk_01",
        siteClaim: "site-1",
        body: { completedAt: "2999-01-01T00:00:00Z" },
      }),
    );
    expect(res.statusCode).toBe(200);
    const values =
      send.mock.calls[1][0].input.TransactItems[0].Update
        .ExpressionAttributeValues;
    expect(values[":completedAt"]).toBe(values[":now"]);
  });

  it("records a zero-length check when the finish precedes a client start", async () => {
    const startedAt = "2026-10-13T18:00:00.000Z";
    send
      .mockResolvedValueOnce({
        Items: [
          {
            ...headerItem(),
            startedAt,
            receivedAt: startedAt,
            startedAtSource: "client",
          },
        ],
      })
      .mockResolvedValueOnce({});
    const res = await invokeComplete(
      completeEvent({
        checkId: "chk_01",
        siteClaim: "site-1",
        body: { completedAt: "2026-10-13T17:00:00Z" },
      }),
    );
    expect(res.statusCode).toBe(200);
    const writes = send.mock.calls[1][0].input.TransactItems;
    expect(writes[0].Update.ExpressionAttributeValues[":completedAt"]).toBe(
      startedAt,
    );
    expect(writes[1].Put.Item).toMatchObject({
      startedAt,
      completedAt: startedAt,
    });
  });

  it.each([undefined, "server"])(
    "records a zero-length check when an offline finish precedes an upload-time start (%s)",
    async (startedAtSource) => {
      const startedAt = "2026-10-14T18:00:00.000Z";
      send
        .mockResolvedValueOnce({
          Items: [{ ...headerItem(), startedAt, startedAtSource }],
        })
        .mockResolvedValueOnce({});
      const res = await invokeComplete(
        completeEvent({
          checkId: "chk_01",
          siteClaim: "site-1",
          body: { completedAt: "2026-10-13T17:00:00Z" },
        }),
      );
      expect(res.statusCode).toBe(200);
      const writes = send.mock.calls[1][0].input.TransactItems;
      expect(writes[0].Update.ExpressionAttributeValues[":completedAt"]).toBe(
        startedAt,
      );
      expect(writes[1].Put.Item).toMatchObject({
        startedAt,
        completedAt: startedAt,
      });
    },
  );

  it("does not record single-problem completions in capture guidance", async () => {
    send
      .mockResolvedValueOnce({
        Items: [{ ...headerItem(), flowType: "single-problem" }],
      })
      .mockResolvedValueOnce({});
    await invokeComplete(
      completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );
    expect(send.mock.calls[1][0].input.TransactItems).toHaveLength(1);
  });

  it("400s without a checkId", async () => {
    const res = await invokeComplete(completeEvent({ siteClaim: "site-1" }));
    expect(res.statusCode).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it("synthesizes the worst grade, writes the scorecard, and returns it", async () => {
    send.mockResolvedValueOnce({
      Items: [
        headerItem(),
        artifactItem("art_1", "place-north", "North"),
        artifactItem("art_2", "place-south", "South"),
        analyzedItem("art_1", "place-north", "North", "Fair", "Litter", 2),
        analyzedItem(
          "art_2",
          "place-south",
          "South",
          "Poor",
          "Hazardous Waste",
          4,
        ),
      ],
    });
    send.mockResolvedValueOnce({});

    const res = await invokeComplete(
      completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );

    // Reads this check's header + children in one query, scoped to the site.
    const q = send.mock.calls[0][0];
    expect(q).toBeInstanceOf(QueryCommand);
    expect(q.input.ExpressionAttributeValues[":pk"]).toBe("SITE#site-1");
    expect(q.input.ExpressionAttributeValues[":prefix"]).toBe("CHECK#chk_01");

    const tx = send.mock.calls[1][0];
    expect(tx).toBeInstanceOf(TransactWriteCommand);
    const items = /** @type {any[]} */ (tx.input.TransactItems);

    // Header: worst grade across places (Poor), completed exactly once.
    const header = items[0].Update;
    expect(header.Key).toEqual({ pk: "SITE#site-1", sk: "CHECK#chk_01" });
    expect(header.ConditionExpression).toBe(
      "attribute_exists(sk) AND #status <> :completed",
    );
    expect(header.ExpressionAttributeValues[":grade"]).toBe("Poor");
    // Overall summary = the worst-graded place's analyzer description (South/Poor).
    expect(header.ExpressionAttributeValues[":summary"]).toBe(
      "South summary (Poor)",
    );
    expect(header.ExpressionAttributeValues[":issueCount"]).toBe(2);
    expect(header.ExpressionAttributeValues[":maxSeverity"]).toBe(4);
    // Evidence mix rides along on the same update: two photos, no text.
    expect(header.UpdateExpression).toContain("photoCount = :photoCount");
    expect(header.UpdateExpression).toContain("textCount = :textCount");
    expect(header.UpdateExpression).toContain("evidenceKind = :evidenceKind");
    expect(header.ExpressionAttributeValues[":photoCount"]).toBe(2);
    expect(header.ExpressionAttributeValues[":textCount"]).toBe(0);
    expect(header.ExpressionAttributeValues[":evidenceKind"]).toBe("photos");

    // Header and completion marker commit together; no task writes here.
    expect(items).toHaveLength(2);
    expect(items[1].Put.ConditionExpression).toBe("attribute_not_exists(sk)");
    expect(items[1].Put.Item).toMatchObject({
      pk: "SITE#site-1",
      checkId: "chk_01",
      completedAt: header.ExpressionAttributeValues[":now"],
    });
    expect(items[1].Put.Item.sk).toMatch(/^CHECK_COMPLETION#/);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      status: "completed",
      grade: "Poor",
      photoCount: 2,
      textCount: 0,
      evidenceKind: "photos",
    });
  });

  it("emits one CheckCompleted metric line on the closing write only", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    send.mockResolvedValueOnce({
      Items: [
        headerItem(),
        artifactItem("art_1", "place-north", "North"),
        analyzedItem("art_1", "place-north", "North", "Fair", "Litter", 2),
      ],
    });
    send.mockResolvedValueOnce({});

    await invokeComplete(
      completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );

    const lines = log.mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(lines).toEqual([
      expect.objectContaining({
        marker: "CheckCompleted",
        FlowType: "perimeter",
        EvidenceKind: "photos",
        CheckCompleted: 1,
        CheckPhotoCount: 1,
        CheckTextCount: 0,
        siteId: "site-1",
        checkId: "chk_01",
        grade: "Fair",
        issueCount: 1,
        maxSeverity: 2,
      }),
    ]);

    // Re-completing is an idempotent 200 with no second metric line.
    log.mockClear();
    send.mockResolvedValueOnce({
      Items: [
        headerItem(),
        artifactItem("art_1", "place-north", "North"),
        analyzedItem("art_1", "place-north", "North", "Fair", "Litter", 2),
      ],
    });
    send.mockRejectedValueOnce(
      Object.assign(new Error("already"), {
        name: "TransactionCanceledException",
      }),
    );
    const again = await invokeComplete(
      completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );
    expect(again.statusCode).toBe(200);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("records mixed photo + description evidence counts on the header", async () => {
    send.mockResolvedValueOnce({
      Items: [
        headerItem(),
        artifactItem("art_1", "perimeter"),
        textArtifactItem("art_text", "perimeter"),
        analyzedItem("art_1", "perimeter", "perimeter", "Good", "Litter", 1),
        analyzedItem(
          "art_text",
          "perimeter",
          "perimeter",
          "Excellent",
          "Litter",
          0,
        ),
      ],
    });
    send.mockResolvedValueOnce({});

    const res = await invokeComplete(
      completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );

    const header = /** @type {any[]} */ (
      send.mock.calls[1][0].input.TransactItems
    )[0].Update;
    expect(header.ExpressionAttributeValues[":photoCount"]).toBe(1);
    expect(header.ExpressionAttributeValues[":textCount"]).toBe(1);
    expect(header.ExpressionAttributeValues[":evidenceKind"]).toBe("mixed");
    expect(JSON.parse(res.body)).toMatchObject({
      status: "completed",
      photoCount: 1,
      textCount: 1,
      evidenceKind: "mixed",
    });
  });

  it("records a description-only run as evidenceKind description", async () => {
    send.mockResolvedValueOnce({
      Items: [
        headerItem(),
        textArtifactItem("art_text", "perimeter"),
        analyzedItem("art_text", "perimeter", "perimeter", "Fair", "Litter", 2),
      ],
    });
    send.mockResolvedValueOnce({});

    const res = await invokeComplete(
      completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );

    const header = /** @type {any[]} */ (
      send.mock.calls[1][0].input.TransactItems
    )[0].Update;
    expect(header.ExpressionAttributeValues[":photoCount"]).toBe(0);
    expect(header.ExpressionAttributeValues[":textCount"]).toBe(1);
    expect(header.ExpressionAttributeValues[":evidenceKind"]).toBe(
      "description",
    );
    expect(JSON.parse(res.body)).toMatchObject({
      photoCount: 0,
      textCount: 1,
      evidenceKind: "description",
    });
  });

  it("counts a failed marker toward coverage but excludes it from synthesis", async () => {
    send.mockResolvedValueOnce({
      Items: [
        headerItem(),
        artifactItem("art_1", "place-north", "North"),
        artifactItem("art_9", "place-south", "South"),
        analyzedItem("art_1", "place-north", "North", "Fair", "Litter", 2),
        // art_9 failed permanently: no grade/concerns to fold in, but its marker
        // satisfies coverage so the run isn't blocked forever.
        failedItem("art_9"),
      ],
    });
    send.mockResolvedValueOnce({});

    await invokeComplete(
      completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );

    const items = /** @type {any[]} */ (
      send.mock.calls[1][0].input.TransactItems
    );
    // Grade comes only from the analyzed artifact; no tasks are written here.
    expect(items[0].Update.ExpressionAttributeValues[":grade"]).toBe("Fair");
    expect(items).toHaveLength(2);
  });

  it("excludes a deleted artifact's stale analysis from the fold", async () => {
    // A description was registered, analyzed, then deleted (the client replaces
    // it on edit). Its ANALYSIS# item remains, but the ART# row is gone — the
    // stale analysis must not reach the scorecard.
    send.mockResolvedValueOnce({
      Items: [
        headerItem(),
        artifactItem("art_1", "place-north", "North"),
        analyzedItem("art_1", "place-north", "North", "Good", "Litter", 1),
        analyzedItem(
          "art_deleted",
          "perimeter",
          "perimeter",
          "Very Poor",
          "Graffiti",
          5,
        ),
      ],
    });
    send.mockResolvedValueOnce({});

    const res = await invokeComplete(
      completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );

    // The deleted artifact's Very Poor grade must not drive the scorecard.
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      grade: "Good",
      issueCount: 1,
      maxSeverity: 1,
    });
    const items = /** @type {any[]} */ (
      send.mock.calls[1][0].input.TransactItems
    );
    expect(items[0].Update.ExpressionAttributeValues[":grade"]).toBe("Good");
  });

  it.each([false, true])(
    "finishes directly only after the review deadline, expired=%s",
    async (expired) => {
      const analysis = analyzedItem(
        "art_1",
        "north",
        "North",
        "Good",
        "Graffiti",
        1,
      );
      send.mockResolvedValueOnce({
        Items: [
          headerItem(),
          { ...artifactItem("art_1", "north"), analysisGeneration: "g" },
          {
            ...analysis,
            checkId: "chk_01",
            analysisGeneration: "g",
            analysisId: "a",
            concerns: [],
            siteRuleReview: {
              mode: "active",
              expiresAt: Date.now() + (expired ? -1 : 60000),
              entries: [{ index: 0, concern: analysis.concerns[0] }],
            },
          },
        ],
      });
      const res = await invokeComplete(
        completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
      );
      expect(res.statusCode).toBe(expired ? 200 : 409);
      if (expired)
        expect(JSON.parse(res.body)).toMatchObject({
          issueCount: 1,
          maxSeverity: 1,
        });
      else expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it("409s (no write) when a registered artifact has no analysis yet", async () => {
    // Two photos registered, only one analyzed — the classic premature-complete
    // race. Must NOT fold a partial scorecard onto the header.
    send.mockResolvedValueOnce({
      Items: [
        headerItem(),
        artifactItem("art_1", "place-north", "North"),
        artifactItem("art_2", "place-south", "South"),
        analyzedItem("art_1", "place-north", "North", "Excellent", "Litter", 0),
      ],
    });

    const res = await invokeComplete(
      completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({
      checkId: "chk_01",
      status: "analyzing",
      expected: 2,
      analyzed: 1,
      pending: 1,
    });
    // Only the read happened — no TransactWrite, so the header stays open.
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("404s when the header is absent (children but no header)", async () => {
    send.mockResolvedValueOnce({
      Items: [
        artifactItem("art_1", "place-north", "North"),
        analyzedItem("art_1", "place-north", "North", "Good", "Litter", 1),
      ],
    });

    const res = await invokeComplete(
      completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );

    expect(res.statusCode).toBe(404);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("completes a check with no artifacts (null grade, empty summary)", async () => {
    send.mockResolvedValueOnce({ Items: [headerItem()] });
    send.mockResolvedValueOnce({});

    const res = await invokeComplete(
      completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );

    const items = /** @type {any[]} */ (
      send.mock.calls[1][0].input.TransactItems
    );
    // Header and completion marker transaction — no tasks.
    expect(items).toHaveLength(2);
    expect(items[0].Update.ExpressionAttributeValues[":grade"]).toBeNull();
    expect(items[0].Update.ExpressionAttributeValues[":summary"]).toBeNull();
    expect(items[0].Update.ExpressionAttributeValues[":photoCount"]).toBe(0);
    expect(items[0].Update.ExpressionAttributeValues[":textCount"]).toBe(0);
    expect(items[0].Update.ExpressionAttributeValues[":evidenceKind"]).toBe(
      "none",
    );
    expect(JSON.parse(res.body)).toMatchObject({
      status: "completed",
      photoCount: 0,
      textCount: 0,
      evidenceKind: "none",
    });
  });

  it("treats a re-completed check as an idempotent success (gate skipped)", async () => {
    // Already-completed header: the coverage gate is skipped even though this
    // read shows an un-analyzed artifact, and the conditional write no-ops.
    send.mockResolvedValueOnce({
      Items: [headerItem("completed"), artifactItem("art_1", "place-north")],
    });
    send.mockRejectedValueOnce(
      Object.assign(new Error("cancelled"), {
        name: "TransactionCanceledException",
      }),
    );

    const res = await invokeComplete(
      completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );

    expect(res.statusCode).toBe(200);
    // The replay response still carries the counts from this read.
    expect(JSON.parse(res.body)).toMatchObject({
      checkId: "chk_01",
      status: "completed",
      photoCount: 1,
      textCount: 0,
      evidenceKind: "photos",
    });
  });

  it("reads all DynamoDB pages before checking coverage and synthesis", async () => {
    send.mockResolvedValueOnce({
      Items: [headerItem(), artifactItem("art_1", "place-north")],
      LastEvaluatedKey: {
        pk: "SITE#site-1",
        sk: "CHECK#chk_01#ART#place-north#art_1",
      },
    });
    send.mockResolvedValueOnce({
      Items: [
        artifactItem("art_2", "place-south", "South"),
        analyzedItem("art_1", "place-north", "North", "Fair", "Litter", 2),
        analyzedItem(
          "art_2",
          "place-south",
          "South",
          "Poor",
          "Hazardous Waste",
          4,
        ),
      ],
    });
    send.mockResolvedValueOnce({});

    const res = await invokeComplete(
      completeEvent({ checkId: "chk_01", siteClaim: "site-1" }),
    );

    expect(res.statusCode).toBe(200);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[1][0]).toBeInstanceOf(QueryCommand);
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({
      pk: "SITE#site-1",
      sk: "CHECK#chk_01#ART#place-north#art_1",
    });
    expect(JSON.parse(res.body)).toMatchObject({
      status: "completed",
      grade: "Poor",
      issueCount: 2,
      maxSeverity: 4,
    });
  });
});

describe("evidenceSummary", () => {
  /**
   * @param {string} id
   * @returns {Record<string, unknown>} a photo ART# item
   */
  const photo = (id) => ({
    artifactId: id,
    contentType: "image/jpeg",
    s3Key: `checks/s/c/perimeter/${id}`,
  });
  /**
   * @param {string} id
   * @returns {Record<string, unknown>} a text-only ART# item
   */
  const text = (id) => ({ artifactId: id, text: "description" });

  it("reports none for an empty run", () => {
    expect(evidenceSummary([])).toEqual({
      photoCount: 0,
      textCount: 0,
      evidenceKind: "none",
    });
  });

  it("counts image artifacts as photos", () => {
    expect(evidenceSummary([photo("a"), photo("b"), photo("c")])).toEqual({
      photoCount: 3,
      textCount: 0,
      evidenceKind: "photos",
    });
  });

  it("counts text-without-s3Key artifacts as descriptions", () => {
    expect(evidenceSummary([text("t")])).toEqual({
      photoCount: 0,
      textCount: 1,
      evidenceKind: "description",
    });
  });

  it("reports mixed when both kinds are present", () => {
    expect(evidenceSummary([photo("a"), text("t"), photo("b")])).toEqual({
      photoCount: 2,
      textCount: 1,
      evidenceKind: "mixed",
    });
  });

  it("does not count a photo that also carries a caption as text", () => {
    // A photo registered with a note has both s3Key and text: one photo, no
    // standalone description.
    expect(
      evidenceSummary([{ ...photo("a"), text: "north gate clear" }]),
    ).toEqual({ photoCount: 1, textCount: 0, evidenceKind: "photos" });
  });

  it("ignores artifacts with a non-image contentType and no text", () => {
    expect(
      evidenceSummary([{ artifactId: "x", contentType: "audio/webm" }]),
    ).toEqual({ photoCount: 0, textCount: 0, evidenceKind: "none" });
  });
});

/**
 * @param {object} opts
 * @param {string} [opts.siteClaim] custom:siteId JWT claim
 * @param {Record<string, string>} [opts.query] queryStringParameters
 * @param {string} [opts.checkId] path param
 * @returns {import("aws-lambda").APIGatewayProxyEventV2WithJWTAuthorizer}
 */
function readEvent({ siteClaim, query, checkId }) {
  return /** @type {any} */ ({
    ...(query ? { queryStringParameters: query } : {}),
    ...(checkId !== undefined ? { pathParameters: { checkId } } : {}),
    requestContext: siteClaim
      ? { authorizer: { jwt: { claims: { "custom:siteId": siteClaim } } } }
      : {},
  });
}

describe("listChecks", () => {
  beforeEach(() => {
    send.mockReset();
    process.env.DYNAMO_TABLE = "gnp-test-app";
  });

  it("queries GSI1 for the site, newest-first", async () => {
    send.mockResolvedValueOnce({
      Items: [{ checkId: "chk_02" }, { checkId: "chk_01" }],
    });

    const res = await /** @type {any} */ (
      listChecks(
        readEvent({ siteClaim: "site-1" }),
        /** @type {any} */ ({}),
        () => {},
      )
    );

    expect(res.statusCode).toBe(200);
    const q = send.mock.calls[0][0];
    expect(q).toBeInstanceOf(QueryCommand);
    expect(q.input.IndexName).toBe("GSI1");
    expect(q.input.KeyConditionExpression).toBe("gsi1pk = :pk");
    expect(q.input.ExpressionAttributeValues[":pk"]).toBe("SITE#site-1");
    expect(q.input.ScanIndexForward).toBe(false);
    expect(q.input.Limit).toBeUndefined();
    expect(JSON.parse(res.body).checks).toHaveLength(2);
  });

  it("passes a limit and round-trips an opaque nextToken cursor", async () => {
    const lastKey = { pk: "SITE#site-1", sk: "CHECK#chk_05" };
    send.mockResolvedValueOnce({ Items: [], LastEvaluatedKey: lastKey });

    const res = await /** @type {any} */ (
      listChecks(
        readEvent({ siteClaim: "site-1", query: { limit: "5" } }),
        /** @type {any} */ ({}),
        () => {},
      )
    );

    const q = send.mock.calls[0][0];
    expect(q.input.Limit).toBe(5);
    const { nextToken } = JSON.parse(res.body);
    expect(nextToken).toBeTruthy();

    // Feeding the cursor back decodes to the exact LastEvaluatedKey.
    send.mockResolvedValueOnce({ Items: [] });
    await /** @type {any} */ (
      listChecks(
        readEvent({ siteClaim: "site-1", query: { nextToken } }),
        /** @type {any} */ ({}),
        () => {},
      )
    );
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual(lastKey);
  });
});

describe("getCheck", () => {
  beforeEach(() => {
    send.mockReset();
    process.env.DYNAMO_TABLE = "gnp-test-app";
  });

  it("400s without a checkId", async () => {
    const res = await /** @type {any} */ (
      getCheck(
        readEvent({ siteClaim: "site-1", checkId: "" }),
        /** @type {any} */ ({}),
        () => {},
      )
    );
    expect(res.statusCode).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "returns only provisional cards until the rule deadline, expired=%s",
    async (expired) => {
      enqueue.mockClear();
      const concern = {
        userFriendlyLabel: "Wall",
        explanation: "Paint",
        conditionId: "wall",
        category: "Graffiti",
        rating: 2,
      };
      const ids = {
        checkId: "chk_01",
        artifactId: "art_1",
        analysisGeneration: "g",
      };
      send.mockResolvedValueOnce({
        Items: [
          { sk: "CHECK#chk_01", checkId: "chk_01", status: "in_progress" },
          { ...ids, sk: "CHECK#chk_01#ART#north#art_1" },
          {
            ...ids,
            sk: "CHECK#chk_01#ANALYSIS#art_1",
            status: "analyzed",
            analysisId: "a",
            concerns: [],
            siteRuleReview: {
              entries: [{ index: 0, concern }],
              mode: "active",
              expiresAt: Date.now() + (expired ? -1 : 60000),
            },
          },
        ],
      });
      const res = await /** @type {any} */ (
        getCheck(
          readEvent({ siteClaim: "site-1", checkId: "chk_01" }),
          /** @type {any} */ ({}),
          () => {},
        )
      );
      const payload = JSON.parse(res.body);
      if (expired) {
        expect(payload.analyses[0].concerns).toEqual([concern]);
        expect(payload.pendingReviews).toBeUndefined();
        expect(send).toHaveBeenCalledTimes(4);
        expect(send.mock.calls[2][0].input.UpdateExpression).toContain(
          "ADD issueCount",
        );
        expect(send.mock.calls[3][0].input.UpdateExpression).toContain(
          "SET maxSeverity",
        );
        expect(enqueue).toHaveBeenCalledWith(
          expect.objectContaining({
            artifactId: "art_1",
            items: [{ user_friendly_label: "Wall", description: "Paint" }],
          }),
        );
      } else {
        expect(enqueue).not.toHaveBeenCalled();
        expect(payload.analyses).toEqual([]);
        expect(payload.pendingReviews[0].conditionIds).toEqual(["wall"]);
        expect(send).toHaveBeenCalledTimes(1);
      }
    },
  );
  it("splits the single query into header, artifacts, and analyses", async () => {
    send.mockResolvedValueOnce({
      Items: [
        { sk: "CHECK#chk_01", checkId: "chk_01", status: "in_progress" },
        { sk: "CHECK#chk_01#ART#north#art_1", artifactId: "art_1" },
        { sk: "CHECK#chk_01#ANALYSIS#art_1", status: "analyzed" },
      ],
    });

    const res = await /** @type {any} */ (
      getCheck(
        readEvent({ siteClaim: "site-1", checkId: "chk_01" }),
        /** @type {any} */ ({}),
        () => {},
      )
    );

    expect(res.statusCode).toBe(200);
    const q = send.mock.calls[0][0];
    expect(q.input.KeyConditionExpression).toBe(
      "pk = :pk AND begins_with(sk, :prefix)",
    );
    expect(q.input.ExpressionAttributeValues[":pk"]).toBe("SITE#site-1");
    expect(q.input.ExpressionAttributeValues[":prefix"]).toBe("CHECK#chk_01");

    const payload = JSON.parse(res.body);
    expect(payload.check.checkId).toBe("chk_01");
    expect(payload.artifacts).toHaveLength(1);
    expect(payload.artifacts[0].artifactId).toBe("art_1");
    expect(payload.analyses).toHaveLength(1);
    expect(payload.analyses[0].sk).toBe("CHECK#chk_01#ANALYSIS#art_1");
  });

  it("uses a current snapshot and hides an old failure after restart", async () => {
    send.mockResolvedValueOnce({
      Items: [
        { sk: "CHECK#chk_01", checkId: "chk_01", status: "in_progress" },
        {
          sk: "CHECK#chk_01#ART#art_1",
          artifactId: "art_1",
          analysisGeneration: "restart-1",
        },
        {
          sk: "CHECK#chk_01#ANALYSIS#art_1",
          artifactId: "art_1",
          status: "failed",
          analysisGeneration: "initial",
        },
      ],
    });
    const response = await /** @type {any} */ (
      getCheck(
        readEvent({ siteClaim: "site-1", checkId: "chk_01" }),
        /** @type {any} */ ({}),
        () => {},
      )
    );
    expect(send.mock.calls[0][0].input.ConsistentRead).toBe(true);
    expect(JSON.parse(response.body).analyses).toEqual([]);
  });
  it("404s when the header is absent (children but no header)", async () => {
    send.mockResolvedValueOnce({
      Items: [{ sk: "CHECK#chk_01#ART#north#art_1", artifactId: "art_1" }],
    });

    const res = await /** @type {any} */ (
      getCheck(
        readEvent({ siteClaim: "site-1", checkId: "chk_01" }),
        /** @type {any} */ ({}),
        () => {},
      )
    );

    expect(res.statusCode).toBe(404);
  });
});

describe("getCheckEvidenceBatch", () => {
  beforeEach(() => {
    process.env.DYNAMO_TABLE = "gnp-test-app";
    send.mockReset();
  });

  /** @param {unknown} checkIds */
  const read = (checkIds) =>
    /** @type {any} */ (getCheckEvidenceBatch)(
      checkEvent({ siteClaim: "site-1", body: { checkIds, siteId: "other" } }),
    );

  it.each([
    [[]],
    [[1]],
    [[""]],
    [["x".repeat(1024)]],
    [Array(6).fill("check")],
  ])("rejects invalid batches before any query", async (ids) => {
    expect((await read(ids)).statusCode).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it("starts distinct reads together and keeps successful siblings when a query fails", async () => {
    /** @type {(value: object) => void} */
    let finish = () => {};
    const slow = new Promise((resolve) => {
      finish = resolve;
    });
    send
      .mockReturnValueOnce(slow)
      .mockResolvedValueOnce({ Items: [] })
      .mockRejectedValueOnce(new Error("synthetic read failure"));
    const pending = read(["a", "b", "c", "a"]);
    expect(send).toHaveBeenCalledTimes(3);
    for (const [cmd] of send.mock.calls) {
      expect(cmd.input.ConsistentRead).toBe(true);
      expect(cmd.input.ProjectionExpression).toContain("analysisGeneration");
      expect(cmd.input.ExpressionAttributeValues[":pk"]).toBe("SITE#site-1");
    }
    finish({
      Items: [
        { sk: "CHECK#a" },
        {
          sk: "CHECK#a#ART#p",
          artifactId: "p",
          placeName: "North",
          internalField: "omitted",
        },
      ],
    });
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).results).toEqual([
      {
        checkId: "a",
        status: 200,
        artifacts: [{ artifactId: "p", placeName: "North" }],
        analyses: [],
      },
      { checkId: "b", status: 404 },
      { checkId: "c", status: 500 },
    ]);
  });

  it("adds viewer media paths for photos when media cookies are on", async () => {
    vi.stubEnv("MEDIA_KEY_PAIR_ID", "K2EXAMPLE");
    vi.stubEnv("MEDIA_SIGNING_KEY_SECRET_ARN", "arn:secret");
    vi.stubEnv("PROVIDER_APP_URL", "https://app.example.org/");
    try {
      send.mockResolvedValueOnce({
        Items: [
          { sk: "CHECK#a" },
          {
            sk: "CHECK#a#ART#p",
            artifactId: "p",
            contentType: "image/jpeg",
            s3Key: "checks/site-1/a/p",
            thumbS3Key: "checks/site-1/a/p.thumb.webp",
          },
          {
            sk: "CHECK#a#ART#t",
            artifactId: "t",
            contentType: "text/plain",
            text: "note",
          },
        ],
      });
      const response = await read(["a"]);
      expect(send.mock.calls[0][0].input.ProjectionExpression).toContain(
        "thumbS3Key",
      );
      expect(JSON.parse(response.body).results[0].artifacts).toEqual([
        {
          artifactId: "p",
          contentType: "image/jpeg",
          s3Key: "checks/site-1/a/p",
          mediaPath: "/checks/site-1/a/p",
          thumbnailPath: "/checks/site-1/a/p.thumb.webp",
        },
        { artifactId: "t", contentType: "text/plain", text: "note" },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("getCaptureGuidance", () => {
  beforeEach(() => {
    send.mockReset();
    process.env.S3_UPLOAD_BUCKET = "bucket";
    process.env.SQS_QUEUE_URL = "queue";
    process.env.DYNAMO_TABLE = "gnp-test-app";
  });
  /**
   * @param {Record<string, string | undefined>} queryStringParameters
   * @returns {Promise<import("aws-lambda").APIGatewayProxyStructuredResultV2>}
   */
  const invokeGuidance = (queryStringParameters) =>
    /** @type {Promise<import("aws-lambda").APIGatewayProxyStructuredResultV2>} */ (
      getCaptureGuidance(
        /** @type {any} */ ({
          ...checkEvent({ siteClaim: "site-1" }),
          queryStringParameters,
        }),
        /** @type {any} */ ({}),
        () => {},
      )
    );
  it("rejects missing/invalid capture parameters without reading storage", async () => {
    for (const params of [{}, { startedAt: "invalid", checkId: "c" }]) {
      expect((await invokeGuidance(params)).statusCode).toBe(400);
    }
    expect(send).not.toHaveBeenCalled();
  });
  it("withholds guidance until historical completion migration finishes", async () => {
    send.mockResolvedValueOnce({});
    const res = await invokeGuidance({
      startedAt: "2026-10-13T19:00:00Z",
      checkId: "current",
    });
    expect(res.statusCode).toBe(503);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].input.ConsistentRead).toBe(true);
  });
  it("returns fresh completion counts scoped by authenticated site, not client site", async () => {
    send
      .mockResolvedValueOnce({ Item: { status: "ready" } })
      .mockResolvedValueOnce({
        Items: [
          {
            checkId: "old",
            startedAt: "2026-10-13T17:59:00.000Z",
            completedAt: "2026-10-13T18:00:00.000Z",
          },
        ],
      });
    const res = await invokeGuidance({
      startedAt: "2026-10-13T19:00:00Z",
      checkId: "current",
      siteId: "other-site",
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(String(res.body))).toEqual({ counts: [1, 0, 0, 0, 0] });
    expect(send.mock.calls[1][0].input.ExpressionAttributeValues[":pk"]).toBe(
      "SITE#site-1",
    );
    expect(send.mock.calls[1][0].input.ConsistentRead).toBe(true);
  });
});
