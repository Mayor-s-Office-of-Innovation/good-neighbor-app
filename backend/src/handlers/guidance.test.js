import {
  BatchGetCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { send, enqueueTranslateArtifact } = vi.hoisted(() => ({
  send: vi.fn(),
  enqueueTranslateArtifact: vi.fn(async () => true),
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
        : send(command),
  },
}));
// Shared-link validation is exercised in duplicates/links.test.js; these handler
// tests isolate request/response and existing completion behavior.
vi.mock("../analysis/duplicates/links.js", () => ({
  sharedActionTarget: async (
    /** @type {string} */ table,
    /** @type {string} */ site,
    /** @type {string} */ taskId,
  ) => ({ taskId, duplicateChecks: [] }),
}));
vi.mock("../analysis/translate-enqueue.js", async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  enqueueTranslateArtifact,
}));

const {
  completeTask,
  evaluateAssessment,
  getGuidance,
  submitConditionAnswers,
} = await import("./guidance.js");

/**
 * @param {object} opts
 * @param {Record<string, string>} [opts.pathParameters]
 * @param {unknown} [opts.body]
 * @returns {any}
 */
const event = ({ pathParameters, body } = {}) => ({
  pathParameters,
  requestContext: {
    authorizer: { jwt: { claims: { "custom:siteId": "site-1" } } },
  },
  body: body === undefined ? undefined : JSON.stringify(body),
});

/**
 * @param {any} handler
 * @param {any} ev
 * @returns {Promise<any>}
 */
const invoke = (handler, ev) =>
  /** @type {any} */ (handler(ev, /** @type {any} */ ({}), () => {}));

/**
 * @param {{ body?: string }} res
 * @returns {any}
 */
const parse = (res) => JSON.parse(res.body ?? "{}");

/**
 * @param {object} [opts]
 * @param {string} [opts.providerShortCode]
 * @param {string} [opts.siteShortCode]
 * @param {number} [opts.nextTaskDisplayNumber]
 */
function mockTaskShortIdAllocation({
  providerShortCode = "MOI",
  siteShortCode = "CIT",
  nextTaskDisplayNumber = 1,
} = {}) {
  send.mockResolvedValueOnce({
    Item: { providerShortCode, siteShortCode },
  });
  send.mockResolvedValueOnce({
    Attributes: { nextTaskDisplayNumber },
  });
}

describe("guidance handlers", () => {
  beforeEach(() => {
    send.mockReset();
    enqueueTranslateArtifact.mockClear();
    process.env.S3_UPLOAD_BUCKET = "bucket";
    process.env.SQS_QUEUE_URL = "queue";
    process.env.DYNAMO_TABLE = "table";
    delete process.env.GNP_311_SUBMISSION_ENABLED;
  });

  it.each([
    "",
    null,
    "2026-02-30T12:00:00Z",
    "2026-12-03 16:55:10",
    "2099-01-01T00:00:00Z",
  ])(
    "stores receipt time when reportedAt is %j, keeping the assessment",
    async (reportedAt) => {
      send.mockResolvedValue({});
      const before = Date.now();
      const result = await invoke(
        evaluateAssessment,
        event({ body: { reportedAt, conditions: [] } }),
      );
      expect(result.statusCode).toBe(201);
      const stored = JSON.stringify(send.mock.calls).match(
        /"reportedAt":"([^"]+)"/,
      )?.[1];
      expect(Date.parse(String(stored))).toBeGreaterThanOrEqual(before);
      expect(Date.parse(String(stored))).toBeLessThanOrEqual(Date.now());
    },
  );

  it("keeps an analyzer timestamp with microseconds", async () => {
    send.mockResolvedValue({});
    const result = await invoke(
      evaluateAssessment,
      event({
        body: {
          reportedAt: "2026-12-03T10:00:00.123456+00:00",
          conditions: [],
        },
      }),
    );
    expect(result.statusCode).toBe(201);
    expect(JSON.stringify(send.mock.calls)).toContain(
      '"reportedAt":"2026-12-03T10:00:00.123Z"',
    );
  });

  it.each([false, true])(
    "accepts 64 KiB of JSON (base64: %s)",
    async (encoded) => {
      send.mockResolvedValue({});
      const ev = event({
        body: {
          assessmentId: "large",
          conditions: [],
          rawAssessment: { summary: "" },
        },
      });
      const payload = JSON.parse(ev.body);
      payload.rawAssessment.summary = "x".repeat(
        65536 - Buffer.byteLength(ev.body),
      );
      const raw = JSON.stringify(payload);
      ev.body = encoded ? Buffer.from(raw).toString("base64") : raw;
      ev.isBase64Encoded = encoded;
      const res = await invoke(evaluateAssessment, ev);
      expect(res.statusCode).toBe(201);
      expect(send).toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "rejects oversized UTF-8 JSON before storage (base64: %s)",
    async (encoded) => {
      const ev = event({
        body: {
          assessmentId: "large",
          conditions: [],
          rawAssessment: { summary: "界".repeat(22000) },
        },
      });
      const requestBytes = Buffer.byteLength(ev.body);
      expect(ev.body.length).toBeLessThan(65536);
      ev.isBase64Encoded = encoded;
      if (encoded) ev.body = Buffer.from(ev.body).toString("base64");
      const log = vi.spyOn(console, "info").mockImplementation(() => {});
      try {
        const res = await invoke(evaluateAssessment, ev);
        expect(res.statusCode).toBe(413);
        expect(parse(res)).toEqual({
          error: "assessment_too_large",
          maxBytes: 65536,
        });
        expect(send).not.toHaveBeenCalled();
        expect(enqueueTranslateArtifact).not.toHaveBeenCalled();
        expect(JSON.parse(log.mock.calls[0][0])).toEqual({
          eventType: "AssessmentEvaluationRequestSize",
          siteId: "site-1",
          requestBytes,
          maxBytes: 65536,
          sizeRejected: true,
        });
      } finally {
        log.mockRestore();
      }
    },
  );

  it("rejects one byte over the limit before parsing JSON", async () => {
    const ev = event();
    ev.body = " ".repeat(65537);
    const res = await invoke(evaluateAssessment, ev);
    expect(res.statusCode).toBe(413);
    expect(send).not.toHaveBeenCalled();
  });

  it("evaluates an analyzer-style assessment and persists guidance records", async () => {
    readPolicy.mockResolvedValueOnce({
      Item: {
        policyBinding: {
          policyVersion: "actions-escalations-v10",
          rubricVersion: "2.0.0",
        },
      },
    });
    mockTaskShortIdAllocation();
    send.mockResolvedValueOnce({});

    const res = await invoke(
      evaluateAssessment,
      event({
        body: {
          assessmentId: "asm-1",
          checkId: "chk-1",
          assessment: {
            metadata: {
              reported_at: "2026-08-18T12:00:00.000Z",
              latitude: 37.7,
              longitude: -122.4,
              position_descriptor: "front",
            },
            general_conditions: { label: "Poor", description: "x" },
            identified_conditions_of_concern: [
              {
                category: "Litter",
                severity: 3,
                user_friendly_label: "Lots of trash in tree well",
                description: "trash",
                translations: {
                  language: "es",
                  user_friendly_label: "Montón de basura",
                  description: "basura",
                },
                sourceArtifactIds: ["art-1"],
              },
            ],
          },
        },
      }),
    );

    expect(res.statusCode).toBe(201);
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetCommand);
    expect(send.mock.calls[1][0]).toBeInstanceOf(UpdateCommand);
    const command = send.mock.calls[2][0];
    expect(command).toBeInstanceOf(TransactWriteCommand);
    const writes = /** @type {any[]} */ (command.input.TransactItems).filter(
      (item) => item.Put,
    );
    expect(writes[0].Put.Item).toMatchObject({
      pk: "SITE#site-1",
      sk: "ASSESSMENT#asm-1",
      policyVersion: "actions-escalations-v10",
      rubricVersion: "2.0.0",
      checkId: "chk-1",
      grade: "Poor",
      reportedAt: "2026-08-18T12:00:00.000Z",
    });
    expect(writes[1].Put.Item).toMatchObject({
      sk: "ASSESSMENT#asm-1#COND#001-litter",
      userFriendlyLabel: "Lots of trash in tree well",
      translations: {
        es: {
          user_friendly_label: "Montón de basura",
          description: "basura",
        },
      },
      source: {
        latitude: 37.7,
        longitude: -122.4,
        positionDescriptor: "front",
      },
    });
    expect(writes[2].Put.Item).toMatchObject({
      ruleId: "LITTER-2",
      checkId: "chk-1",
      shortId: "MOI-CIT-001",
      userFriendlyLabel: "Lots of trash in tree well",
      translations: {
        es: {
          user_friendly_label: "Montón de basura",
          description: "basura",
        },
      },
    });
    expect(parse(res).tasks).toHaveLength(1);
    // The stored copies still lack three locales, so the background translate
    // worker is asked to fill them, scoped to the condition's source artifact.
    expect(enqueueTranslateArtifact).toHaveBeenCalledTimes(1);
    expect(enqueueTranslateArtifact).toHaveBeenCalledWith({
      queueUrl: "queue",
      siteId: "site-1",
      checkId: "chk-1",
      artifactId: "art-1",
      items: [
        {
          user_friendly_label: "Lots of trash in tree well",
          description: "trash",
        },
      ],
    });
  });

  it("uses one binding read for repeated evaluations of the same check", async () => {
    readPolicy.mockClear();
    readPolicy.mockResolvedValueOnce({
      Item: {
        policyBinding: {
          rubricId: "good-neighbor-app",
          rubricVersion: "2.0.0",
          policyVersion: "actions-escalations-v10",
        },
      },
    });
    send.mockResolvedValue({});
    for (const assessmentId of ["pinned-first", "pinned-second"]) {
      const result = await invoke(
        evaluateAssessment,
        event({
          body: {
            assessmentId,
            checkId: "repeated-pinned-check",
            rubricVersion: "ignored-client-version",
            conditions: [],
          },
        }),
      );
      expect(result.statusCode).toBe(201);
      expect(parse(result).assessment).toMatchObject({
        rubricVersion: "2.0.0",
        policyVersion: "actions-escalations-v10",
      });
    }
    expect(readPolicy).toHaveBeenCalledTimes(1);
  });

  it("does not enqueue translation when the evaluate has no check", async () => {
    mockTaskShortIdAllocation();
    send.mockResolvedValueOnce({});
    const res = await invoke(
      evaluateAssessment,
      event({
        body: {
          assessmentId: "asm-1",
          reportedAt: "2026-08-18T12:00:00.000Z",
          conditions: [
            {
              category: "Litter",
              severity: 3,
              user_friendly_label: "Trash",
              description: "trash",
              sourceArtifactIds: ["art-1"],
            },
          ],
        },
      }),
    );
    expect(res.statusCode).toBe(201);
    expect(enqueueTranslateArtifact).not.toHaveBeenCalled();
  });

  it("drops malformed and empty translations instead of rejecting", async () => {
    mockTaskShortIdAllocation();
    send.mockResolvedValueOnce({});

    const res = await invoke(
      evaluateAssessment,
      event({
        body: {
          assessmentId: "asm-1",
          reportedAt: "2026-08-18T12:00:00.000Z",
          conditions: [
            {
              category: "Litter",
              severity: 3,
              translations: "es",
            },
            {
              category: "Litter",
              severity: 3,
              translations: { user_friendly_label: "no language" },
            },
            {
              category: "Litter",
              severity: 3,
              translations: { language: 7 },
            },
            {
              category: "Litter",
              severity: 3,
              translations: { language: "es", user_friendly_label: 42 },
            },
            {
              category: "Litter",
              severity: 3,
              translations: { language: "es" },
            },
            { category: "Litter", severity: 3, translations: null },
          ],
        },
      }),
    );

    expect(res.statusCode).toBe(201);
    const writes = /** @type {any[]} */ (
      send.mock.calls[2][0].input.TransactItems
    );
    const conditionItems = writes
      .map((write) => write.Put.Item)
      .filter((item) => item.sk.includes("#COND#"));
    expect(conditionItems).toHaveLength(6);
    for (const item of conditionItems) {
      expect(item).not.toHaveProperty("translations");
    }
  });

  it("preserves top-level grade from explicit check-completion assessments", async () => {
    mockTaskShortIdAllocation({
      providerShortCode: "GUB",
      siteShortCode: "STJ",
    });
    send.mockResolvedValueOnce({});

    const res = await invoke(
      evaluateAssessment,
      event({
        body: {
          assessmentId: "chk-1",
          checkId: "chk-1",
          reportedAt: "2026-08-18T12:00:00.000Z",
          grade: "Poor",
          conditions: [{ category: "Litter", severity: 3 }],
        },
      }),
    );

    expect(res.statusCode).toBe(201);
    const writes = /** @type {any[]} */ (
      send.mock.calls[2][0].input.TransactItems
    );
    expect(writes[0].Put.Item).toMatchObject({
      assessmentId: "chk-1",
      checkId: "chk-1",
      grade: "Poor",
    });
  });

  it("returns existing guidance on idempotent evaluate replay", async () => {
    mockTaskShortIdAllocation();
    send.mockRejectedValueOnce(
      Object.assign(new Error("cancelled"), {
        name: "TransactionCanceledException",
      }),
    );
    send.mockResolvedValueOnce({ Item: { assessmentId: "asm-1" } });
    send.mockResolvedValueOnce({ Items: [{ conditionId: "c1", taskIds: [] }] });

    const res = await invoke(
      evaluateAssessment,
      event({
        body: {
          assessmentId: "asm-1",
          reportedAt: "2026-08-18T12:00:00.000Z",
          conditions: [{ category: "Litter", severity: 3 }],
        },
      }),
    );

    expect(res.statusCode).toBe(200);
    expect(send.mock.calls[3][0]).toBeInstanceOf(GetCommand);
    expect(send.mock.calls[4][0]).toBeInstanceOf(QueryCommand);
    expect(parse(res)).toMatchObject({
      assessment: { assessmentId: "asm-1" },
      conditions: [{ conditionId: "c1" }],
      tasks: [],
    });
  });

  it("does not treat a canceled evaluation as idempotent without stored guidance", async () => {
    mockTaskShortIdAllocation();
    send.mockRejectedValueOnce(
      Object.assign(new Error("cancelled"), {
        name: "TransactionCanceledException",
      }),
    );
    send.mockResolvedValueOnce({});
    send.mockResolvedValueOnce({ Items: [] });

    const res = await invoke(
      evaluateAssessment,
      event({
        body: {
          assessmentId: "asm-1",
          reportedAt: "2026-08-18T12:00:00.000Z",
          conditions: [{ category: "Litter", severity: 3 }],
        },
      }),
    );

    expect(res.statusCode).toBe(409);
    expect(parse(res)).toEqual({
      error: "Assessment evaluation was not stored",
    });
  });

  it.each([
    [40, 1, 83],
    [48, 2, 100],
  ])(
    "accepts %i tasks with %i evidence guards using %i operations",
    async (count, evidenceCount, operations) => {
      const evidence = Array.from(
        { length: evidenceCount },
        (_, i) => `photo-${i}`,
      );
      send.mockResolvedValue({});
      mockTaskShortIdAllocation();
      const res = await invoke(
        evaluateAssessment,
        event({
          body: {
            assessmentId: "forty",
            checkId: "check",
            rawAssessment: { artifactId: evidence[0] },
            reportedAt: "2026-10-30T12:00:00Z",
            conditions: Array.from({ length: count }, () => ({
              category: "Litter",
              severity: 3,
              sourceArtifactIds: evidence,
            })),
          },
        }),
      );
      expect(res.statusCode).toBe(201);
      expect(parse(res).tasks).toHaveLength(count);
      const tx = send.mock.calls.find(
        ([command]) => command instanceof TransactWriteCommand,
      )?.[0];
      expect(tx?.input.TransactItems).toHaveLength(operations);
    },
  );

  it.each([
    [false, false],
    [true, false],
    [true, true],
  ])(
    "checks published guidance when a replay exceeds the current budget (exists: %s, deleted evidence: %s)",
    async (exists, deleted) => {
      process.env.GNP_311_SUBMISSION_ENABLED = "true";
      const saved = {
        assessmentId: "saved",
        checkId: "check",
        summary: { totalConditions: 40 },
      };
      const conditions = Array.from({ length: 40 }, (_, i) => ({
        conditionId: `stored-${i}`,
        taskIds: [],
        ...(deleted ? { source: { artifactIds: ["photo"] } } : {}),
      }));
      send.mockImplementation(async (command) => {
        if (command instanceof GetCommand) return exists ? { Item: saved } : {};
        if (command instanceof QueryCommand)
          return { Items: exists ? conditions : [] };
        if (command instanceof BatchGetCommand)
          return {
            Responses: {
              table: [
                {
                  pk: "SITE#site-1",
                  sk: 'EVIDENCE_DELETION#["check","photo"]',
                  deletedAt: "2026-10-31T12:00:00Z",
                },
              ],
            },
          };
        throw new Error("Replay must not write or allocate IDs");
      });
      const res = await invoke(
        evaluateAssessment,
        event({
          body: {
            assessmentId: "saved",
            checkId: "check",
            rawAssessment: { artifactId: "photo" },
            reportedAt: "2026-10-30T12:00:00Z",
            conditions: Array.from({ length: 40 }, () => ({
              category: "Litter",
              severity: 1,
              sourceArtifactIds: ["photo"],
            })),
          },
        }),
      );
      expect(res.statusCode).toBe(exists ? 200 : 400);
      if (exists)
        expect(parse(res)).toEqual({
          assessment: saved,
          conditions: deleted
            ? conditions.map((condition) => ({
                ...condition,
                status: "rejected",
                needsAnswer: null,
              }))
            : conditions,
          tasks: [],
        });
      else expect(parse(res).error).toContain("123 DynamoDB transaction items");
      expect(
        send.mock.calls.map(([command]) => command.constructor.name),
      ).toEqual([
        "GetCommand",
        "QueryCommand",
        ...(deleted ? ["BatchGetCommand"] : []),
      ]);
      expect(enqueueTranslateArtifact).not.toHaveBeenCalled();
    },
  );

  it("rejects assessments that exceed the actual transaction budget without writing", async () => {
    send.mockResolvedValue({});
    const res = await invoke(
      evaluateAssessment,
      event({
        body: {
          assessmentId: "oversized",
          reportedAt: "2026-10-30T12:00:00Z",
          conditions: Array.from({ length: 100 }, () => ({
            category: "Litter",
            severity: 3,
          })),
        },
      }),
    );
    expect(res.statusCode).toBe(400);
    expect(parse(res).error).toContain("maximum is 100");
    expect(
      send.mock.calls.every(
        ([command]) =>
          command instanceof GetCommand || command instanceof QueryCommand,
      ),
    ).toBe(true);
  });

  it("gets assessment guidance with condition tasks", async () => {
    send.mockResolvedValueOnce({ Item: { assessmentId: "asm-1" } });
    send.mockResolvedValueOnce({
      Items: [{ conditionId: "c1", taskIds: ["task-1"] }],
    });
    send.mockResolvedValueOnce({
      Responses: { table: [{ taskId: "task-1" }] },
    });

    const res = await invoke(
      getGuidance,
      event({ pathParameters: { assessmentId: "asm-1" } }),
    );

    expect(res.statusCode).toBe(200);
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetCommand);
    expect(send.mock.calls[1][0]).toBeInstanceOf(QueryCommand);
    expect(send.mock.calls[0][0].input.ConsistentRead).toBe(true);
    expect(send.mock.calls[1][0].input.ConsistentRead).toBe(true);
    expect(send.mock.calls[2][0]).toBeInstanceOf(BatchGetCommand);
    expect(parse(res)).toMatchObject({
      assessment: { assessmentId: "asm-1" },
      tasks: [{ taskId: "task-1" }],
    });
  });

  it("submits condition answers and creates the resolved task", async () => {
    send.mockResolvedValueOnce({
      Item: {
        pk: "SITE#site-1",
        sk: "ASSESSMENT#asm-1",
        assessmentId: "asm-1",
        status: "needs_answers",
        policyVersion: "actions-escalations-v2",
        summary: {
          totalConditions: 1,
          conditionsNeedAnswer: 1,
          conditionsResolvedToTasks: 0,
          openTaskCount: 0,
          actionCount: 0,
          escalationCount: 0,
          emergencyCount: 0,
          manualReviewCount: 0,
        },
      },
    });
    send.mockResolvedValueOnce({
      Item: {
        pk: "SITE#site-1",
        sk: "ASSESSMENT#asm-1#COND#cond-1",
        conditionId: "cond-1",
        assessmentId: "asm-1",
        checkId: "chk-1",
        policyVersion: "actions-escalations-v2",
        status: "needs_answer",
        analyzerCategory: "Graffiti",
        canonicalCategory: "Graffiti",
        severity: 2,
        answers: {},
        taskIds: [],
        source: { artifactIds: ["art-1"] },
      },
    });
    send.mockResolvedValueOnce({}); // evidence is still present
    mockTaskShortIdAllocation({
      providerShortCode: "CHC",
      siteShortCode: "730",
      nextTaskDisplayNumber: 7,
    });
    send.mockResolvedValueOnce({});

    const res = await invoke(
      submitConditionAnswers,
      event({
        pathParameters: { assessmentId: "asm-1", conditionId: "cond-1" },
        body: { answers: { onsite: false } },
      }),
    );

    expect(res.statusCode).toBe(200);
    const tx = send.mock.calls[5][0];
    expect(tx).toBeInstanceOf(TransactWriteCommand);
    const assessment = tx.input.TransactItems[0].Put.Item;
    expect(assessment).toMatchObject({
      status: "tasks_created",
      summary: {
        conditionsNeedAnswer: 0,
        conditionsResolvedToTasks: 1,
        openTaskCount: 1,
        escalationCount: 1,
      },
    });
    const condition = tx.input.TransactItems[1].Put.Item;
    expect(condition).toMatchObject({
      status: "tasks_created",
      selectedRuleId: "GRAFFITI-2",
      answers: { onsite: false },
      resolvedToTasks: true,
    });
    expect(tx.input.TransactItems[2].Put.Item).toMatchObject({
      ruleId: "GRAFFITI-2",
      conditionId: "cond-1",
      kind: "escalation",
      shortId: "CHC-730-007",
    });
  });

  it("recovers a completed condition answer retry when answers match", async () => {
    send.mockResolvedValueOnce({
      Item: {
        pk: "SITE#site-1",
        sk: "ASSESSMENT#asm-1",
        assessmentId: "asm-1",
        status: "tasks_created",
        policyVersion: "actions-escalations-v2",
        summary: {
          totalConditions: 1,
          conditionsNeedAnswer: 0,
          conditionsResolvedToTasks: 1,
          openTaskCount: 1,
          actionCount: 0,
          escalationCount: 1,
          emergencyCount: 0,
          manualReviewCount: 0,
        },
      },
    });
    send.mockResolvedValueOnce({
      Item: {
        pk: "SITE#site-1",
        sk: "ASSESSMENT#asm-1#COND#cond-1",
        conditionId: "cond-1",
        assessmentId: "asm-1",
        policyVersion: "actions-escalations-v2",
        status: "tasks_created",
        analyzerCategory: "Graffiti",
        canonicalCategory: "Graffiti",
        severity: 2,
        answers: { onsite: false },
        taskIds: ["task-1"],
      },
    });
    send.mockResolvedValueOnce({
      Item: {
        assessmentId: "asm-1",
        status: "tasks_created",
      },
    });
    send.mockResolvedValueOnce({
      Items: [
        {
          conditionId: "cond-1",
          status: "tasks_created",
          answers: { onsite: false },
          taskIds: ["task-1"],
        },
      ],
    });
    send.mockResolvedValueOnce({
      Responses: { table: [{ taskId: "task-1", conditionId: "cond-1" }] },
    });

    const res = await invoke(
      submitConditionAnswers,
      event({
        pathParameters: { assessmentId: "asm-1", conditionId: "cond-1" },
        body: { answers: { onsite: false } },
      }),
    );

    expect(res.statusCode).toBe(200);
    expect(send.mock.calls[2][0]).toBeInstanceOf(GetCommand);
    expect(send.mock.calls[3][0]).toBeInstanceOf(QueryCommand);
    expect(send.mock.calls[4][0]).toBeInstanceOf(BatchGetCommand);
    expect(parse(res)).toMatchObject({
      assessmentItem: { assessmentId: "asm-1" },
      conditionItem: {
        conditionId: "cond-1",
        status: "tasks_created",
        answers: { onsite: false },
      },
      taskItem: { taskId: "task-1", conditionId: "cond-1" },
      evaluation: null,
    });
  });

  it("completes a task and records app action results", async () => {
    process.env.GNP_311_SUBMISSION_ENABLED = "false";
    send.mockResolvedValueOnce({
      Item: {
        pk: "SITE#site-1",
        sk: "TASK#task-1",
        taskId: "task-1",
        status: "open",
        kind: "escalation",
        severity: 3,
        appActions: [
          {
            code: "create_311_ticket",
            payload: { serviceCodeOrAction: "1.1.4.7.20.0" },
          },
        ],
      },
    });
    send.mockResolvedValueOnce({});
    send.mockResolvedValueOnce({});

    const res = await invoke(
      completeTask,
      event({
        pathParameters: { taskId: "task-1" },
        body: { completionMethod: "button" },
      }),
    );

    expect(res.statusCode).toBe(200);
    const tx = send.mock.calls[2][0];
    expect(tx.input.TransactItems[0].Put.Item).toMatchObject({
      status: "completed",
      completionMethod: "button",
      appActionStatus: "skipped",
      gsi2pk: "SITE#site-1#TASK#completed",
      appActionResults: [
        {
          code: "create_311_ticket",
          status: "skipped",
          reason: "feature_disabled",
        },
      ],
    });
  });

  it.each([
    ["open_for_documentation", "site-team", "completed", true, true],
    ["closed", "site-team", "completed", false, true],
    ["open_for_documentation", "another-device", "completed", false, true],
    ["open_for_documentation", "site-team", "missing", true, false],
    ["open_for_documentation", "site-team", "no-id", true, false],
  ])(
    "returns current result capabilities: %s / %s / %s",
    async (documentationState, actorId, checkStatus, pending, photos) => {
      const task = {
        taskId: "task-1",
        status: "completed",
        canBeInProgress: false,
        completionMethod: "manual",
        latestUpdateId: "update-1",
        ...(checkStatus === "no-id" ? {} : { checkId: "check-1" }),
      };
      send.mockResolvedValueOnce({ Item: task });
      send.mockImplementation(async (command) => {
        const key = command.input.Key;
        if (key.sk === "event-1")
          return { Item: { documentationState, actorId } };
        if (key.sk.startsWith("CHECK#"))
          return {
            Item:
              checkStatus === "missing" ? undefined : { status: checkStatus },
          };
        return { Item: { updateSk: "event-1" } };
      });
      const response = await invoke(
        completeTask,
        event({
          pathParameters: { taskId: "task-1" },
          body: { completionMethod: "manual" },
        }),
      );
      expect(parse(response)).toMatchObject({
        resultsPending: pending,
        task: { canUploadPhotos: photos },
      });
    },
  );

  it("reports an active task completion lease as in progress", async () => {
    send.mockResolvedValueOnce({
      Item: {
        pk: "SITE#site-1",
        sk: "TASK#task-1",
        taskId: "task-1",
        status: "completing",
        completionLeaseExpiresAt: "2999-08-18T12:03:00.000Z",
      },
    });

    const res = await invoke(
      completeTask,
      event({
        pathParameters: { taskId: "task-1" },
        body: { completionMethod: "button" },
      }),
    );

    expect(res.statusCode).toBe(409);
    expect(parse(res)).toEqual({
      error: "Task completion already in progress",
    });
  });
});

it("resolves a replaced assessment through the current pointer", async () => {
  send.mockImplementation(async (command) => {
    if (command instanceof QueryCommand) return { Items: [] };
    if (command instanceof GetCommand) {
      const sk = command.input.Key?.sk;
      if (sk === "ASSESSMENT#old")
        return {
          Item: {
            assessmentId: "old",
            checkId: "check",
            lineageId: "artifact",
            supersededByAssessmentId: "middle",
          },
        };
      if (String(sk).startsWith("GUIDANCE_CURRENT#"))
        return { Item: { assessmentId: "latest" } };
      if (sk === "ASSESSMENT#latest")
        return { Item: { assessmentId: "latest" } };
    }
    throw new Error("Unexpected database access");
  });
  const response = await invoke(
    getGuidance,
    event({ pathParameters: { assessmentId: "old" } }),
  );
  expect(response.statusCode).toBe(200);
  expect(parse(response).assessment.assessmentId).toBe("latest");
});

it.each(["deletedAt", "dismissedAt"])(
  "projects %s receipts onto guidance returned to retained local cards",
  async (field) => {
    send.mockReset();
    process.env.DYNAMO_TABLE = "table";
    send.mockResolvedValueOnce({
      Item: { assessmentId: "a", checkId: "check" },
    });
    send.mockResolvedValueOnce({
      Items: [
        {
          conditionId: "c",
          status: "needs_answer",
          needsAnswer: { key: "question" },
          source: { artifactIds: ["artifact"] },
        },
      ],
    });
    send.mockResolvedValueOnce({
      Responses: {
        table: [
          {
            pk: "SITE#site-1",
            sk: "ISSUE_DELETION#check:artifact:c",
            [field]: "2026-10-29T12:00:00Z",
          },
        ],
      },
    });
    const result = await invoke(
      getGuidance,
      event({ pathParameters: { assessmentId: "a" } }),
    );
    expect(parse(result).conditions[0]).toMatchObject({
      status: "rejected",
      needsAnswer: null,
    });
    expect(send.mock.calls[2][0].input.RequestItems.table.ConsistentRead).toBe(
      true,
    );
  },
);

it("does not recover a previously answered condition as success after dismissal", async () => {
  send.mockReset();
  process.env.DYNAMO_TABLE = "table";
  const assessment = { assessmentId: "a", checkId: "check" };
  const condition = {
    conditionId: "c",
    status: "completed",
    answers: { onsite: false },
    source: { artifactIds: ["artifact"] },
  };
  send.mockResolvedValueOnce({ Item: assessment });
  send.mockResolvedValueOnce({ Item: condition });
  send.mockResolvedValueOnce({ Item: assessment });
  send.mockResolvedValueOnce({ Items: [condition] });
  send.mockResolvedValueOnce({
    Responses: {
      table: [
        {
          sk: "ISSUE_DELETION#check:artifact:c",
          dismissedAt: "2026-10-29T12:00:00Z",
        },
      ],
    },
  });
  const result = await invoke(
    submitConditionAnswers,
    event({
      pathParameters: { assessmentId: "a", conditionId: "c" },
      body: { answers: { onsite: false } },
    }),
  );
  expect(result.statusCode).toBe(409);
});
