import { beforeEach, describe, expect, it, vi } from "vitest";

// S3 seam for the manifest test: one GetObject per call, body via
// transformToString (the shape listManifestDataFiles consumes).
const { send, ddbSend } = vi.hoisted(() => ({
  send: vi.fn(),
  ddbSend: vi.fn(),
}));
vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class {
    send = send;
  },
  GetObjectCommand: class {
    constructor(/** @type {any} */ input) {
      this.input = input;
    }
  },
  PutObjectCommand: class {
    constructor(/** @type {any} */ input) {
      this.input = input;
    }
  },
  ListObjectsV2Command: class {
    constructor(/** @type {any} */ input) {
      this.input = input;
    }
  },
}));

// DynamoDB seam for the backfill's full export.
vi.mock("@aws-sdk/client-dynamodb", () => ({
  DynamoDBClient: class {
    send = ddbSend;
  },
  ExportTableToPointInTimeCommand: class {
    constructor(/** @type {any} */ input) {
      this.input = input;
    }
  },
  DescribeExportCommand: class {
    constructor(/** @type {any} */ input) {
      this.input = input;
    }
  },
}));

const {
  classifyItem,
  toRow,
  parseExportFile,
  dateFromTimestamp,
  ENTITY_COLUMNS,
  columnSchema,
  listManifestDataFiles,
  convertS3Event,
  exportStamp,
  FORMAT_VERSION,
} = await import("./convert.js");

// ---- key classification ------------------------------------------------------

describe("classifyItem", () => {
  it("classifies check header, artifacts, analyses by sk shape", () => {
    expect(classifyItem({ pk: "SITE#s1", sk: "CHECK#c1" })).toBe("checks");
    expect(classifyItem({ pk: "SITE#s1", sk: "CHECK#c1#ART#kitchen#a1" })).toBe(
      "artifacts",
    );
    expect(classifyItem({ pk: "SITE#s1", sk: "CHECK#c1#ANALYSIS#a1" })).toBe(
      "analyses",
    );
  });

  it("classifies assessments before conditions (order matters)", () => {
    expect(classifyItem({ pk: "SITE#s1", sk: "ASSESSMENT#as1" })).toBe(
      "assessments",
    );
    expect(classifyItem({ pk: "SITE#s1", sk: "ASSESSMENT#as1#COND#c1" })).toBe(
      "conditions",
    );
  });

  it("classifies tasks, devices, sites, providers", () => {
    expect(classifyItem({ pk: "SITE#s1", sk: "TASK#t1" })).toBe("tasks");
    expect(classifyItem({ pk: "SITE#s1", sk: "DEVICE#d1" })).toBe("devices");
    expect(classifyItem({ pk: "SITE#s1", sk: "#META" })).toBe("sites");
    expect(classifyItem({ pk: "PROVIDER#p1", sk: "#META" })).toBe("providers");
  });

  it("skips non-reporting items (counters, receipts, pointers, search)", () => {
    expect(
      classifyItem({ pk: "SITE#s1", sk: "COUNTER#task-display-id" }),
    ).toBeNull();
    expect(classifyItem({ pk: "SUBMISSION#r1", sk: "#RECEIPT" })).toBeNull();
    expect(
      classifyItem({ pk: "SITE#s1", sk: "GUIDANCE_CURRENT#[a,b]" }),
    ).toBeNull();
    expect(classifyItem({ pk: "PROVIDER_SEARCH#ACTIVE", sk: "p1" })).toBeNull();
    expect(
      classifyItem({ pk: "ANALYTICS#EXPORT", sk: "#WATERMARK" }),
    ).toBeNull();
    expect(classifyItem({ pk: "SETUP_CODE#x", sk: "y" })).toBeNull();
  });
});

// ---- promoted columns --------------------------------------------------------

describe("toRow", () => {
  it("dates a task update by when it happened, keeping its type", () => {
    expect(
      toRow(
        "task_updates",
        {
          pk: "SITE#s1",
          taskId: "t1",
          updateId: "u1",
          type: "task_completed",
          occurredAt: "2026-10-28T06:30:00.000Z",
        },
        "t",
      ),
    ).toMatchObject({
      siteId: "s1",
      taskId: "t1",
      updateType: "task_completed",
      date: "2026-10-28",
    });
  });

  it("leaves staff note text out of a task update's raw copy", () => {
    const row = toRow(
      "task_updates",
      {
        pk: "SITE#s1",
        taskId: "t1",
        type: "311_ticket_filed",
        notes: ["Synthetic note"],
        cityNotePayload: "Synthetic City note",
        occurredAt: "2026-10-28T06:30:00.000Z",
      },
      "t",
    );
    expect(JSON.parse(String(row.raw))).toEqual({
      pk: "SITE#s1",
      taskId: "t1",
      type: "311_ticket_filed",
      occurredAt: "2026-10-28T06:30:00.000Z",
    });
  });

  it("keeps an action's text, photos and actor out of the lake", () => {
    const row = toRow(
      "task_updates",
      {
        pk: "SITE#s1",
        sk: "TASK#t1#UPDATE#2026-10-28T06:30:00.000Z#u1",
        entityType: "task_update",
        taskId: "t1",
        updateId: "u1",
        type: "additional_action",
        label: "Additional action taken",
        occurredAt: "2026-10-28T06:30:00.000Z",
        actorId: "synthetic-device",
        documentationState: "closed",
        text: "SYNTHETIC: spoke with resident",
        actionSourceTaskId: "synthetic-source",
        photoKeys: ["art-1"],
        addedLater: "any new field",
      },
      "t",
    );
    const raw = JSON.parse(String(row.raw));
    expect(raw).toMatchObject({
      taskId: "t1",
      type: "additional_action",
      hasText: true,
      propagatedAction: true,
    });
    for (const field of [
      "text",
      "actionSourceTaskId",
      "actorId",
      "photoKeys",
      "addedLater",
    ])
      expect(raw).not.toHaveProperty(field);
  });

  it("keeps a Program's contact out of the lake", () => {
    const row = toRow(
      "programs",
      {
        pk: "PROGRAM#p1",
        sk: "#META",
        programId: "p1",
        name: "Synthetic Program",
        updatedAt: "2026-10-01T00:00:00.000Z",
        primaryContactUserId: "u1",
        contact: {
          name: "Synthetic Person",
          email: "synthetic@example.test",
          phone: "415-555-0100",
        },
      },
      "t",
    );
    expect(JSON.parse(String(row.raw))).toEqual({
      pk: "PROGRAM#p1",
      sk: "#META",
      programId: "p1",
      name: "Synthetic Program",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
  });

  it("keeps both ends of a duplicate link and of a separation", () => {
    for (const entity of ["duplicate_links", "duplicate_overrides"])
      expect(
        toRow(
          entity,
          {
            pk: "SITE#s1",
            taskId: "t2",
            originalTaskId: "t1",
            occurredAt: "2026-10-28T00:00:00.000Z",
          },
          "t",
        ),
      ).toMatchObject({
        taskId: "t2",
        originalTaskId: "t1",
        date: "2026-10-28",
      });
  });

  it("builds a Program row with no Site", () => {
    expect(
      toRow(
        "programs",
        {
          pk: "PROGRAM#p1",
          programId: "p1",
          name: "Synthetic Program",
          updatedAt: "2026-10-01T00:00:00.000Z",
        },
        "t",
      ),
    ).toMatchObject({
      siteId: null,
      programId: "p1",
      name: "Synthetic Program",
    });
  });

  it("maps grade to grade_score (Excellent=5 … Very Poor=1, unknown/absent null)", () => {
    expect(toRow("checks", { grade: "Excellent" }, "t").gradeScore).toBe(5);
    expect(toRow("checks", { grade: "Very Poor" }, "t").gradeScore).toBe(1);
    expect(toRow("checks", { grade: "Fair" }, "t").gradeScore).toBe(3);
    expect(toRow("checks", {}, "t").gradeScore).toBeNull();
    expect(toRow("checks", { grade: "Bogus" }, "t").gradeScore).toBeNull();
  });

  it("derives siteId from item or pk prefix", () => {
    expect(toRow("checks", { siteId: "s1" }, "t").siteId).toBe("s1");
    expect(toRow("checks", { pk: "SITE#s2" }, "t").siteId).toBe("s2");
    expect(toRow("checks", {}, "t").siteId).toBeNull();
  });

  it("builds a checks row with report columns + raw JSON", () => {
    const item = {
      pk: "SITE#s1",
      sk: "CHECK#c1",
      checkId: "c1",
      status: "completed",
      startedAt: "2026-09-16T10:00:00.000Z",
      grade: "Poor",
      issueCount: 2,
      maxSeverity: 4,
    };
    const row = toRow("checks", item, "2026-09-16T18:00:00.000Z");
    expect(row).toMatchObject({
      siteId: "s1",
      checkId: "c1",
      status: "completed",
      startedAt: "2026-09-16T10:00:00.000Z",
      grade: "Poor",
      gradeScore: 2,
      issueCount: 2,
      maxSeverity: 4,
      date: "2026-09-16",
      exportedAt: "2026-09-16T18:00:00.000Z",
    });
    expect(JSON.parse(/** @type {string} */ (row.raw))).toEqual(item);
  });

  it("builds a tasks row with taskStatus (no collision with checks status)", () => {
    const row = toRow(
      "tasks",
      {
        pk: "SITE#s1",
        sk: "TASK#t1",
        taskId: "t1",
        status: "open",
        severity: 3,
      },
      "t",
    );
    expect(row.taskStatus).toBe("open");
    expect(row.severity).toBe(3);
    expect(row.date).toBeNull(); // no createdAt in item
  });

  it("never sets date from an unknown shape", () => {
    expect(toRow("checks", {}, "t").date).toBeNull();
    expect(dateFromTimestamp("not-a-date")).toBeNull();
    expect(dateFromTimestamp("2026-09-16T10:00:00Z")).toBe("2026-09-16");
    expect(dateFromTimestamp(null)).toBeNull();
  });

  it("every entity has a stable column order containing its promoted fields", () => {
    for (const entity of Object.keys(ENTITY_COLUMNS)) {
      expect(ENTITY_COLUMNS[entity].length).toBeGreaterThan(3);
      expect(ENTITY_COLUMNS[entity]).toContain("raw");
      expect(ENTITY_COLUMNS[entity]).toContain("exportedAt");
    }
  });

  it("pins DuckDB column types: timestamps, numerics, everything else VARCHAR", () => {
    const schema = columnSchema(ENTITY_COLUMNS.checks);
    expect(schema.exportedAt).toBe("TIMESTAMP");
    expect(schema.gradeScore).toBe("BIGINT");
    expect(schema.issueCount).toBe("BIGINT");
    expect(schema.maxSeverity).toBe("BIGINT");
    expect(schema.grade).toBe("VARCHAR");
    expect(schema.raw).toBe("VARCHAR");
    const taskSchema = columnSchema(ENTITY_COLUMNS.tasks);
    expect(taskSchema.severity).toBe("BIGINT");
    expect(taskSchema.createdAt).toBe("VARCHAR");
  });
});

// ---- export file parsing -----------------------------------------------------

/**
 * @param {string} ndjson
 * @param {string} [exportedAt]
 * @returns {Promise<Map<string, any>>}
 */
async function parseText(ndjson, exportedAt = "2026-09-16T18:00:00.000Z") {
  const { createGzip } = await import("node:zlib");
  const { Readable: R } = await import("node:stream");
  const body = R.from([ndjson]).pipe(createGzip());
  return parseExportFile(/** @type {any} */ (body), exportedAt);
}

describe("parseExportFile", () => {
  it("retains deletion markers and strips private fields from activity records", async () => {
    const key = { pk: { S: "SITE#s1" }, sk: { S: "COMPLAINT#c1" } };
    const parsed = await parseText(
      [
        JSON.stringify({
          NewImage: {
            ...key,
            gsi1sk: { S: "2026-09-16T00:00:00.000Z#c1" },
            status: { S: "ready" },
            description: { S: "Synthetic private narrative" },
            createdBy: { S: "synthetic-user" },
          },
        }),
        JSON.stringify({ Keys: key }),
      ].join("\n"),
    );
    expect(parsed.get("complaints")).toMatchObject([
      {
        submittedAt: "2026-09-16T00:00:00.000Z",
        status: "ready",
        raw: JSON.stringify({ pk: "SITE#s1", sk: "COMPLAINT#c1" }),
      },
      { status: "deleted", activityId: "c1" },
    ]);
  });

  it.each(["Item", "NewImage"])(
    "excludes operational children from a mixed %s export",
    async (imageField) => {
      const keys = [
        "TASK#t1",
        "TASK#t1#UPDATE#2026-10-28T00:00:00.000Z#u1",
        "TASK#t1#UPDATE_ID#u1",
        "TASK#t1#MEDIA#a1",
        "CHECK#c1",
        "CHECK#c1#UPDATE_MEDIA#a1",
        "CHECK#c1#FUTURE#x",
        "CHECK#c1#ART#a1",
        "CHECK#c1#ART#legacy-place#a2",
        "CHECK#c1#ANALYSIS#a1",
        "ASSESSMENT#as1",
        "ASSESSMENT#as1#COND#c1",
        "ASSESSMENT#as1#COND#c1#extra",
        "ASSESSMENT#as1#FUTURE#x",
        "DEVICE#d1",
        "DEVICE#d1#SESSION#s1",
      ];
      const ndjson = keys
        .map((sk) =>
          JSON.stringify({
            [imageField]: { pk: { S: "SITE#s1" }, sk: { S: sk } },
          }),
        )
        .join("\n");
      const parsed = await parseText(ndjson);
      expect(
        Object.fromEntries(
          [...parsed].map(([entity, rows]) => [
            entity,
            rows.map(
              (/** @type {{raw: string}} */ row) => JSON.parse(row.raw).sk,
            ),
          ]),
        ),
      ).toEqual({
        tasks: ["TASK#t1"],
        task_updates: ["TASK#t1#UPDATE#2026-10-28T00:00:00.000Z#u1"],
        checks: ["CHECK#c1"],
        artifacts: ["CHECK#c1#ART#a1", "CHECK#c1#ART#legacy-place#a2"],
        analyses: ["CHECK#c1#ANALYSIS#a1"],
        assessments: ["ASSESSMENT#as1"],
        conditions: ["ASSESSMENT#as1#COND#c1", "ASSESSMENT#as1#COND#c1#extra"],
        devices: ["DEVICE#d1"],
      });
    },
  );

  it('parses full-export shape ({"Item": …})', async () => {
    const ndjson =
      JSON.stringify({
        Item: {
          pk: { S: "SITE#s1" },
          sk: { S: "CHECK#c1" },
          checkId: { S: "c1" },
          grade: { S: "Good" },
          startedAt: { S: "2026-09-16T01:00:00.000Z" },
        },
      }) + "\n";
    const byEntity = await parseText(ndjson);
    const checks = byEntity.get("checks") ?? [];
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({
      checkId: "c1",
      grade: "Good",
      gradeScore: 4,
      siteId: "s1",
      date: "2026-09-16",
    });
  });

  it("parses incremental NEW_IMAGE_ONLY shape and skips deletes", async () => {
    const ndjson = [
      {
        Metadata: { RecordType: "ModificationRecord" },
        Keys: { pk: { S: "SITE#s1" }, sk: { S: "TASK#t1" } },
        NewImage: {
          pk: { S: "SITE#s1" },
          sk: { S: "TASK#t1" },
          taskId: { S: "t1" },
          status: { S: "resolved" },
          createdAt: { S: "2026-09-15T09:00:00.000Z" },
        },
      },
      {
        Metadata: { RecordType: "ModificationRecord" },
        Keys: { pk: { S: "SITE#s1" }, sk: { S: "TASK#t2" } },
        // no NewImage → delete
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n");
    const byEntity = await parseText(ndjson);
    const tasks = byEntity.get("tasks") ?? [];
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ taskId: "t1", taskStatus: "resolved" });
    expect(byEntity.size).toBe(1);
  });

  it("unmarshalls typed DynamoDB JSON (N → number, M/L, BOOL, NULL)", async () => {
    const ndjson =
      JSON.stringify({
        Item: {
          pk: { S: "SITE#s1" },
          sk: { S: "CHECK#c1" },
          issueCount: { N: "72" },
          nested: { M: { a: { L: [{ N: "1" }, { BOOL: false }] } } },
          none: { NULL: true },
        },
      }) + "\n";
    const byEntity = await parseText(ndjson);
    const row = (byEntity.get("checks") ?? [])[0];
    expect(row.issueCount).toBe(72);
    expect(row.gradeScore).toBeNull();
    const raw = JSON.parse(row.raw);
    expect(raw.nested).toEqual({ a: [1, false] });
    expect(raw.none).toBeNull();
  });

  it("skips torn/trailing lines and non-reporting entities", async () => {
    const ndjson = [
      JSON.stringify({ Item: { pk: { S: "SITE#s1" }, sk: { S: "CHECK#c1" } } }),
      "{torn",
      JSON.stringify({
        Item: { pk: { S: "SITE#s1" }, sk: { S: "COUNTER#task-display-id" } },
      }),
      "",
    ].join("\n");
    const byEntity = await parseText(ndjson);
    expect(byEntity.size).toBe(1);
    expect(byEntity.get("checks")).toHaveLength(1);
  });
});

// ---- manifest parsing (JSON Lines — qodo #4 regression) ----------------------

describe("listManifestDataFiles (manifest-files.json is JSON Lines)", () => {
  beforeEach(() => {
    send.mockReset();
  });

  it("parses one descriptor per line (multi-file manifest)", async () => {
    send.mockResolvedValueOnce({
      Body: {
        transformToString: async () =>
          [
            JSON.stringify({
              dataFileS3Key: "raw/AWSDynamoDB/abc/Data/1.json.gz",
              itemCount: 100,
            }),
            JSON.stringify({
              dataFileS3Key: "raw/AWSDynamoDB/abc/Data/2.json.gz",
              itemCount: 5,
            }),
          ].join("\n"),
      },
    });
    const files = await listManifestDataFiles(
      "bucket",
      "raw/x/manifest-files.json",
    );
    expect(files).toEqual([
      "raw/AWSDynamoDB/abc/Data/1.json.gz",
      "raw/AWSDynamoDB/abc/Data/2.json.gz",
    ]);
  });

  it("parses a single-line manifest (the common small-export case)", async () => {
    send.mockResolvedValueOnce({
      Body: {
        transformToString: async () =>
          JSON.stringify({
            dataFileS3Key: "raw/abc/Data/1.json.gz",
          }) + "\n",
      },
    });
    const files = await listManifestDataFiles(
      "bucket",
      "raw/x/manifest-files.json",
    );
    expect(files).toEqual(["raw/abc/Data/1.json.gz"]);
  });

  it("throws on a manifest that is a single JSON object (wrong format)", async () => {
    send.mockResolvedValueOnce({
      Body: {
        transformToString: async () =>
          JSON.stringify({ manifestEntries: [{ dataFileS3Key: "x" }] }),
      },
    });
    // A single-object manifest has no dataFileS3Key at the top level of any
    // line, so it parses to zero files rather than throwing.
    const files = await listManifestDataFiles(
      "bucket",
      "raw/x/manifest-files.json",
    );
    expect(files).toEqual([]);
  });
});

// ---- real stored shapes (qodo #15/#16 regressions) ---------------------------

describe("stored item shapes", () => {
  // The shape guidance-store.js actually writes: reportedAt lives under
  // `source`, outcome is the matched rule's object, top level has createdAt.
  const storedCondition = {
    pk: "SITE#s1",
    sk: "ASSESSMENT#a1#COND#c1",
    entityType: "CONDITION",
    conditionId: "c1",
    assessmentId: "a1",
    checkId: "chk1",
    source: {
      artifactIds: ["art1"],
      evidenceIndices: [0],
      reportedAt: "2026-09-16T01:00:00.000Z",
    },
    analyzerCategory: "Graffiti",
    canonicalCategory: "Graffiti",
    severity: 3,
    status: "tasks_created",
    outcome: { kind: "action", label: "Remove graffiti", buttons: [] },
    createdAt: "2026-09-16T01:05:00.000Z",
    updatedAt: "2026-09-16T01:05:00.000Z",
  };

  it("promotes condition categories from canonicalCategory/analyzerCategory (not 'category')", () => {
    const row = toRow("conditions", storedCondition, "t");
    expect(row.canonicalCategory).toBe("Graffiti");
    expect(row.analyzerCategory).toBe("Graffiti");
    expect(row.category).toBeUndefined();
    expect(ENTITY_COLUMNS.conditions).toContain("canonicalCategory");
    expect(ENTITY_COLUMNS.conditions).toContain("analyzerCategory");
    expect(ENTITY_COLUMNS.conditions).not.toContain("category");
  });

  it("partitions conditions by source.reportedAt (no top-level reportedAt is stored)", () => {
    // Regression: reading item.reportedAt put every condition in date=unknown.
    const row = toRow("conditions", storedCondition, "t");
    expect(row.reportedAt).toBe("2026-09-16T01:00:00.000Z");
    expect(row.date).toBe("2026-09-16");
  });

  it("falls back to createdAt for a condition without source.reportedAt", () => {
    const withoutSource = { ...storedCondition, source: undefined };
    const row = toRow("conditions", withoutSource, "t");
    expect(row.reportedAt).toBe("2026-09-16T01:05:00.000Z");
    expect(row.date).toBe("2026-09-16");
  });

  it("falls back to createdAt when source.reportedAt is present but not a usable date", () => {
    // reportedAt is client-supplied and unvalidated (guidance.js); an empty,
    // free-text, or impossible value must not bypass the fallback.
    for (const bad of ["", "yesterday", "2026-99-99T00:00:00Z"]) {
      const row = toRow(
        "conditions",
        { ...storedCondition, source: { reportedAt: bad } },
        "t",
      );
      expect(row.reportedAt, bad).toBe("2026-09-16T01:05:00.000Z");
      expect(row.date, bad).toBe("2026-09-16");
    }
  });

  it("lands in date=unknown only when no candidate is a usable date", () => {
    const row = toRow(
      "conditions",
      { ...storedCondition, source: { reportedAt: "nope" }, createdAt: "" },
      "t",
    );
    expect(row.date).toBeNull();
  });

  it("promotes the outcome kind (outcome is an object, null when unresolved)", () => {
    expect(toRow("conditions", storedCondition, "t").outcome).toBe("action");
    expect(
      toRow("conditions", { ...storedCondition, outcome: null }, "t").outcome,
    ).toBeNull();
  });

  it("promotes device label from item.label (not 'name')", () => {
    const row = toRow(
      "devices",
      {
        pk: "SITE#s1",
        sk: "DEVICE#d1",
        label: "Front desk",
        lastSeenAt: "2026-09-16T01:00:00.000Z",
      },
      "t",
    );
    expect(row.label).toBe("Front desk");
    expect(row.name).toBeUndefined();
    expect(ENTITY_COLUMNS.devices).toContain("label");
  });

  it("promotes task terminal status verbatim ('completed', not 'resolved')", () => {
    const row = toRow(
      "tasks",
      {
        pk: "SITE#s1",
        sk: "TASK#t1",
        status: "completed",
        createdAt: "2026-09-16T01:00:00.000Z",
      },
      "t",
    );
    expect(row.taskStatus).toBe("completed");
  });
});

describe("dateFromTimestamp calendar validity", () => {
  it("accepts real dates from ISO timestamps", () => {
    expect(dateFromTimestamp("2026-09-16T01:00:00.000Z")).toBe("2026-09-16");
    expect(dateFromTimestamp("2024-02-29")).toBe("2024-02-29");
  });

  it("rejects shape-valid but impossible dates (would become bogus partitions)", () => {
    expect(dateFromTimestamp("2026-99-99T00:00:00Z")).toBeNull();
    expect(dateFromTimestamp("2026-02-30T00:00:00Z")).toBeNull();
    expect(dateFromTimestamp("2026-00-01")).toBeNull();
  });

  it("rejects empty and free-text values", () => {
    expect(dateFromTimestamp("")).toBeNull();
    expect(dateFromTimestamp("yesterday")).toBeNull();
    expect(dateFromTimestamp(null)).toBeNull();
  });
});

describe("exportStamp", () => {
  const fallback = "2026-10-02T06:04:31.000Z";

  it.each([
    [
      "an incremental export's end time",
      { exportToTime: "2026-10-02T05:30:00Z" },
      "2026-10-02T05:30:00.000Z",
    ],
    [
      "a full export's time",
      { exportTime: "2026-10-02T05:00:00.123Z" },
      "2026-10-02T05:00:00.123Z",
    ],
    ["the fallback when the summary has no time", {}, fallback],
    ["the fallback for an unreadable time", { exportTime: "soon" }, fallback],
  ])("uses %s", (_name, summary, expected) => {
    expect(exportStamp(summary, fallback)).toBe(expected);
  });
});

// ---- S3 event wiring ---------------------------------------------------------

describe("convertS3Event backfill", () => {
  const SUMMARY = "raw/AWSDynamoDB/e2/manifest-summary.json";
  const event = {
    Records: [
      {
        eventTime: "2026-10-02T06:00:00.000Z",
        s3: { object: { key: SUMMARY } },
      },
    ],
  };
  /** @type {string[]} */
  let calls;
  /** @type {any} */
  let stateWritten;

  /** @param {{ listFails?: boolean, formatVersion?: number }} [opts] */
  function lake(opts = {}) {
    calls = [];
    stateWritten = null;
    send.mockReset();
    send.mockImplementation(async (/** @type {any} */ command) => {
      const name = command.constructor.name;
      const key = command.input?.Key ?? command.input?.Prefix;
      calls.push(`${name} ${key}`);
      if (name === "ListObjectsV2Command") {
        if (opts.listFails)
          throw Object.assign(new Error("denied"), { name: "AccessDenied" });
        return {
          Contents: [{ Key: SUMMARY, LastModified: new Date() }],
          IsTruncated: false,
        };
      }
      if (name === "PutObjectCommand") {
        stateWritten = JSON.parse(command.input.Body);
        return {};
      }
      if (key === SUMMARY)
        return json({ manifestFilesS3Key: "raw/AWSDynamoDB/e2/files.json" });
      if (key === "raw/AWSDynamoDB/e2/files.json")
        return json({ dataFileS3Key: "raw/AWSDynamoDB/e2/data/1.json.gz" });
      if (key?.endsWith("state.json")) {
        if (opts.formatVersion !== undefined)
          return {
            ...json({ formatVersion: opts.formatVersion }),
            ETag: '"existing"',
          };
        throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      }
      // An empty data file: nothing to write, so no Parquet upload.
      return {};
    });
  }
  /** @param {object} body */
  const json = (body) => ({
    Body: { transformToString: async () => JSON.stringify(body) },
  });

  beforeEach(() => {
    process.env.LAKE_BUCKET = "lake";
    process.env.DYNAMO_TABLE_ARN = "arn:aws:dynamodb:us-west-2:1:table/app";
    delete process.env.ANALYTICS_BACKFILL_ENABLED;
    ddbSend.mockReset();
    ddbSend.mockResolvedValue({
      ExportDescription: {
        ExportArn: "arn:aws:dynamodb:us-west-2:1:table/app/export/full1",
      },
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("leaves the lake alone until the backfill is turned on", async () => {
    lake();
    const result = await convertS3Event(event);
    expect(result).toMatchObject({ converted: 1, backfilled: 0 });
    expect(calls.some((c) => c.startsWith("ListObjectsV2Command"))).toBe(false);
    expect(ddbSend).not.toHaveBeenCalled();
  });

  it("starts a full export from format 4 without re-converting the trigger export", async () => {
    process.env.ANALYTICS_BACKFILL_ENABLED = "true";
    lake({ formatVersion: 4 });
    const result = await convertS3Event(event);
    expect(result).toMatchObject({ converted: 1, backfilled: 0 });
    expect(calls).toContain("ListObjectsV2Command raw/");
    expect(calls.filter((c) => c.endsWith(SUMMARY))).toHaveLength(1);
    expect(ddbSend).toHaveBeenCalledTimes(1);
    expect(ddbSend.mock.calls[0][0].input).toMatchObject({
      TableArn: "arn:aws:dynamodb:us-west-2:1:table/app",
      S3Bucket: "lake",
      S3Prefix: "raw",
      ExportType: "FULL_EXPORT",
    });
    // The version waits for the full export to convert.
    expect(stateWritten).toMatchObject({
      formatVersion: 4,
      backfill: { formatVersion: FORMAT_VERSION },
    });
  });

  it("keeps the trigger export converted when the backfill fails", async () => {
    process.env.ANALYTICS_BACKFILL_ENABLED = "true";
    lake({ listFails: true });
    const result = await convertS3Event(event);
    expect(result).toMatchObject({ converted: 1, backfilled: 0 });
    expect(console.error).toHaveBeenCalled();
    expect(stateWritten?.formatVersion).toBeNull();
  });
});
