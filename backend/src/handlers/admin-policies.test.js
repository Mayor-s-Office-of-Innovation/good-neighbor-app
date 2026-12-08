import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { initialPolicyDocument } from "../analysis/guidance/policy-import.js";
import {
  compilePolicy,
  policyTexts,
} from "../analysis/guidance/policy-document.js";

const { send, translate, publish, client } = vi.hoisted(() => ({
  send: vi.fn(),
  translate: vi.fn(),
  publish: vi.fn(),
  client: vi.fn(() => ({ translate })),
}));
vi.mock("../db.js", () => ({ ddb: { send } }));
vi.mock("../analysis/api-key.js", () => ({
  getAnalyzerApiKey: vi.fn(async () => "synthetic-analysis-key"),
  getAnalyzerPublisherApiKey: vi.fn(async () => "synthetic-publisher-key"),
}));
vi.mock("../analysis/guidance/policy-releases.js", async (importOriginal) => ({
  .../** @type {typeof import("../analysis/guidance/policy-releases.js")} */ (
    await importOriginal()
  ),
  publishPreparedPolicyRelease: publish,
}));
vi.mock("../analysis/analyzer-client.js", () => ({
  createAnalyzerClient: client,
}));
const handlers = await import("./admin-policies.js");

/** @param {unknown} body @param {string} [role] @param {Record<string,string>} [pathParameters] */
function event(body, role = "compliance-supervisor", pathParameters = {}) {
  return {
    body: JSON.stringify(body),
    pathParameters,
    requestContext: {
      authorizer: {
        jwt: {
          claims: { "cognito:groups": role, sub: "synthetic-supervisor" },
        },
      },
    },
  };
}
/** @param {Function} handler @param {any} request */
async function call(handler, request) {
  const response = await handler(request);
  return { status: response.statusCode, body: JSON.parse(response.body) };
}
beforeEach(() => {
  send.mockReset();
  publish.mockReset();
  client.mockClear();
  vi.stubEnv("DYNAMO_TABLE", "synthetic-policy-table");
  vi.stubEnv("POLICY_EDITOR_ENABLED", "true");
});
afterEach(() => vi.unstubAllEnvs());

describe("supervisor policy authoring", () => {
  it.each([undefined, "false", "1"])(
    "returns not found for every policy endpoint while the flag is %s",
    async (flag) => {
      vi.stubEnv("POLICY_EDITOR_ENABLED", flag);
      for (const handler of Object.values(handlers)) {
        const result = await call(handler, { ...event({}), body: "{bad JSON" });
        expect(result).toEqual({ status: 404, body: { error: "not_found" } });
      }
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("returns suggestions in request order without saving or substituting truncated text", async () => {
    vi.stubEnv("ANALYZER_BASE_URL", "http://localhost");
    vi.stubEnv("S3_UPLOAD_BUCKET", "synthetic-upload-bucket");
    vi.stubEnv("SQS_QUEUE_URL", "http://localhost/synthetic-queue");
    const long = "Sample instructions. ".repeat(12);
    translate.mockResolvedValue({
      items: [
        {
          id: "1",
          translations: { es: { description: "Instrucciones de ejemplo." } },
        },
        { id: "0", translations: { es: { user_friendly_label: "Ejemplo" } } },
      ],
    });
    try {
      const response = await call(
        handlers.suggestPolicyTranslations,
        event({
          locale: "es",
          texts: ["Sample", long, "Missing"],
        }),
      );
      expect(response).toEqual({
        status: 200,
        body: { suggestions: ["Ejemplo", "Instrucciones de ejemplo.", null] },
      });
      expect(translate).toHaveBeenCalledWith(
        expect.objectContaining({
          languages: ["es"],
          items: expect.arrayContaining([
            { id: "0", user_friendly_label: "Sample", description: "Sample" },
            expect.objectContaining({ id: "1", description: long }),
          ]),
        }),
      );
      expect(
        (
          await call(
            handlers.suggestPolicyTranslations,
            event({
              locale: "en",
              texts: ["Sample"],
            }),
          )
        ).status,
      ).toBe(400);
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("denies managers on every read and mutation before database access", async () => {
    for (const handler of Object.values(handlers))
      expect(
        (await call(handler, event({}, "compliance-manager"))).status,
      ).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });
  it("starts one shared draft and returns the winner on concurrent creation", async () => {
    const first = { revision: 1, document: initialPolicyDocument() };
    send
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(
        Object.assign(new Error("conflict"), {
          name: "TransactionCanceledException",
        }),
      )
      .mockResolvedValueOnce({ Item: first });
    expect(await call(handlers.startPolicyDraft, event({}))).toEqual({
      status: 200,
      body: { draft: first },
    });
    expect(send.mock.calls[2][0].input.TransactItems).toMatchObject([
      {
        ConditionCheck: {
          Key: { sk: "ACTIVE" },
          ConditionExpression: "attribute_not_exists(sk)",
        },
      },
      {
        Put: {
          Item: { sk: "DRAFT", revision: 1 },
          ConditionExpression: "attribute_not_exists(sk)",
        },
      },
    ]);
  });

  it("keeps the live display version separate from draft autosave revisions", async () => {
    const releaseId = "79371747-e11c-4a16-8add-c4208cb62c49";
    const policyVersion = `policy-${releaseId}`;
    const document = initialPolicyDocument();
    const draft = {
      revision: 87,
      document: { ...document, baseVersion: policyVersion },
    };
    const digest = "a".repeat(64);
    const analyzerBase = { id: "good-neighbor-app", version: "3.0.0" };
    send
      .mockResolvedValueOnce({ Item: draft })
      .mockResolvedValueOnce({ Item: { revision: 2, releaseId } })
      .mockResolvedValueOnce({
        Item: {
          releaseId,
          policyVersion,
          sourceDigest: digest,
          artifactDigest: digest,
          analyzerBase,
          rubric: { id: analyzerBase.id, version: `release-${releaseId}` },
        },
      })
      .mockResolvedValueOnce({
        Item: {
          releaseId,
          versionNumber: 12,
          document,
          analyzerBase,
          digest,
          catalog: { policyVersion },
        },
      });
    expect(await call(handlers.getPolicyDraft, event({}))).toMatchObject({
      status: 200,
      body: { live: { versionNumber: 12 }, draftVersionNumber: 13 },
    });
  });

  it("deletes only the requested revision and starts its successor with a new revision", async () => {
    const document = initialPolicyDocument();
    send.mockResolvedValueOnce({ Item: { revision: 5, document } });
    expect(
      (await call(handlers.deletePolicyDraft, event({ revision: 4 }))).status,
    ).toBe(409);
    send
      .mockResolvedValueOnce({ Item: { revision: 5, document } })
      .mockResolvedValueOnce({});
    expect(
      (await call(handlers.deletePolicyDraft, event({ revision: 5 }))).body
        .deleted,
    ).toBe(true);
    const tombstone = send.mock.lastCall?.[0].input.Item;
    expect(tombstone).toMatchObject({
      sk: "DRAFT",
      type: "deletedPolicyDraft",
      revision: 6,
    });
    expect(tombstone.document).toBeUndefined();
    send
      .mockResolvedValueOnce({ Item: tombstone })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    expect(await call(handlers.startPolicyDraft, event({}))).toMatchObject({
      status: 201,
      body: { draft: { revision: 7, document } },
    });
    expect(send.mock.lastCall?.[0].input.TransactItems[1].Put).toMatchObject({
      ConditionExpression: "revision = :revision",
      ExpressionAttributeValues: { ":revision": 6 },
    });
  });

  it("requires completed translation review before stamping a saved revision as validated", async () => {
    const document = initialPolicyDocument();
    document.categories = document.categories.filter(
      (c) => c.name === "Litter",
    );
    document.rules = document.rules.filter(
      (r) => r.categoryId === document.categories[0].id,
    );
    document.questions = [];
    document.categories[0].definition = "Synthetic corrected definition";
    const draft = { revision: 3, document };
    send.mockResolvedValueOnce({ Item: draft }).mockResolvedValueOnce({});
    expect(
      (await call(handlers.reviewPolicyTranslations, event({ revision: 3 })))
        .status,
    ).toBe(422);
    send.mockResolvedValueOnce({ Item: draft }).mockResolvedValueOnce({});
    expect(
      (await call(handlers.validatePolicyDraft, event({ revision: 3 }))).status,
    ).toBe(409);
    document.translations = Object.fromEntries(
      ["es", "fil", "vi", "zh-Hant"].map((locale) => [
        locale,
        policyTexts(document),
      ]),
    );
    send
      .mockResolvedValueOnce({ Item: draft })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    expect(
      await call(handlers.reviewPolicyTranslations, event({ revision: 3 })),
    ).toEqual({ status: 200, body: { reviewedRevision: 3 } });
    send
      .mockResolvedValueOnce({ Item: { ...draft, reviewedRevision: 3 } })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    expect(
      await call(handlers.validatePolicyDraft, event({ revision: 3 })),
    ).toMatchObject({
      status: 200,
      body: { valid: true, validatedRevision: 3 },
    });
    expect(send.mock.lastCall?.[0].input.TransactItems[1].Update).toMatchObject(
      {
        ConditionExpression:
          "revision = :revision AND reviewedRevision = :revision",
        ExpressionAttributeNames: { "#field": "validatedRevision" },
      },
    );
  });

  it("returns a read-only initial draft without writing or switching the active catalog", async () => {
    send.mockResolvedValue({});
    const result = await call(handlers.getPolicyDraft, event({}));
    expect(result.status).toBe(200);
    expect(result.body.activationAvailable).toBe(true);
    expect(result.body.draft.revision).toBe(0);
    expect(result.body.live.versionNumber).toBe(11);
    expect(result.body.draftVersionNumber).toBe(12);
    expect(send.mock.calls.map(([command]) => command.constructor)).toEqual([
      GetCommand,
      GetCommand,
      GetCommand,
      QueryCommand,
    ]);
  });
  it("saves incomplete drafts with optimistic concurrency and normalizes category rename aliases", async () => {
    const before = initialPolicyDocument(),
      next = structuredClone(before);
    next.categories[0].name = "New example name";
    next.categories[0].definition = "";
    send
      .mockResolvedValueOnce({ Item: { revision: 3, document: before } })
      .mockResolvedValueOnce({});
    const result = await call(
      handlers.savePolicyDraft,
      event({ revision: 3, document: next }),
    );
    expect(result.status).toBe(200);
    expect(result.body.draft.document.categories[0].aliases).toContain(
      before.categories[0].name,
    );
    expect(result.body.draft.revision).toBe(4);
    expect(send.mock.calls[1][0]).toBeInstanceOf(PutCommand);
    expect(send.mock.calls[1][0].input.ConditionExpression).toBe(
      "revision = :revision",
    );
  });
  it("retains the starter category name when the first save renames it", async () => {
    const before = initialPolicyDocument();
    const document = structuredClone(before);
    const category = document.categories[0];
    const original = category.name;
    category.name = "Synthetic first rename";
    send
      .mockResolvedValueOnce({ Item: { revision: 1, document: before } })
      .mockResolvedValueOnce({});

    const result = await call(
      handlers.savePolicyDraft,
      event({ revision: 1, document }),
    );
    expect(result.status).toBe(200);
    expect(result.body.draft.document.categories[0].aliases).toContain(
      original,
    );
    expect(send.mock.calls[1][0]).toBeInstanceOf(PutCommand);
  });

  it("keeps only the base alias across intermediate autosaves and restores published translations on undo", async () => {
    const base = initialPolicyDocument();
    const releaseId = "7ccfe611-f196-4dfc-83ff-33c462306b68";
    const version = "policy-" + releaseId;
    const category = base.categories[0];
    const alias = category.name;
    const originalAliases = [...category.aliases];
    const field = "category." + category.id + ".name";
    const translation = "Synthetic reviewed translation";
    base.translations = { es: { [field]: translation } };
    const digest = "a".repeat(64);
    const analyzerBase = { id: "good-neighbor-app", version: "3.0.0" };
    const rows = new Map([
      ["DRAFT", { document: { ...base, baseVersion: version }, revision: 1 }],
      [
        "RELEASE#" + releaseId,
        {
          releaseId,
          digest,
          analyzerBase,
          document: base,
          catalog: { policyVersion: version },
        },
      ],
      [
        "PUBLICATION#" + releaseId,
        {
          releaseId,
          policyVersion: version,
          sourceDigest: digest,
          analyzerBase,
          artifactDigest: digest,
          rubric: { id: analyzerBase.id, version: "release-" + releaseId },
        },
      ],
    ]);
    send.mockImplementation(async (command) => {
      if (command instanceof GetCommand)
        return { Item: rows.get(command.input.Key?.sk) };
      expect(command).toBeInstanceOf(PutCommand);
      rows.set(command.input.Item.sk, command.input.Item);
      return {};
    });

    /** @type {[string, string[], string | undefined][]} */
    const edits = [
      ["Half typed", [...originalAliases, alias], undefined],
      ["Completed name", [...originalAliases, alias], undefined],
      [alias, originalAliases, translation],
    ];
    for (const [name, aliases, expectedTranslation] of edits) {
      const draft = rows.get("DRAFT");
      if (!draft?.document || draft.revision === undefined)
        throw new Error("Expected a saved draft");
      const document = structuredClone(draft.document);
      document.categories[0].name = name;
      const result = await call(
        handlers.savePolicyDraft,
        event({ document, revision: draft.revision }),
      );
      expect(result.status).toBe(200);
      expect(result.body.draft.document.categories[0].aliases).toEqual(aliases);
      expect(result.body.draft.document.translations.es[field]).toBe(
        expectedTranslation,
      );
    }
  });

  it("rejects saving before the shared draft starts and rejects baseline replacement", async () => {
    const document = initialPolicyDocument();
    send.mockResolvedValueOnce({});
    expect(
      (await call(handlers.savePolicyDraft, event({ revision: 0, document })))
        .status,
    ).toBe(409);
    send.mockResolvedValueOnce({ Item: { revision: 1, document } });
    expect(
      (
        await call(
          handlers.savePolicyDraft,
          event({
            revision: 1,
            document: { ...document, baseVersion: "other-policy" },
          }),
        )
      ).body.error,
    ).toBe("policy_base_changed");
    expect(
      send.mock.calls.every(([command]) => command instanceof GetCommand),
    ).toBe(true);
  });

  it("rejects a rename that would persist more than 30 aliases", async () => {
    const before = initialPolicyDocument();
    const document = structuredClone(before);
    document.categories[0].name = "Synthetic rename";
    document.categories[0].aliases = Array.from(
      { length: 30 },
      (_, i) => `Synthetic historical name ${i}`,
    );
    send.mockResolvedValueOnce({ Item: { revision: 1, document: before } });

    const result = await call(
      handlers.savePolicyDraft,
      event({ revision: 1, document }),
    );
    expect(result.status).toBe(400);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("rejects stale writes and database races without retrying over another editor", async () => {
    const document = initialPolicyDocument();
    send.mockResolvedValueOnce({ Item: { revision: 4, document } });
    expect(
      (await call(handlers.savePolicyDraft, event({ revision: 3, document })))
        .status,
    ).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
    send.mockReset();
    send
      .mockResolvedValueOnce({ Item: { revision: 1, document } })
      .mockRejectedValueOnce(
        Object.assign(new Error("race"), {
          name: "ConditionalCheckFailedException",
        }),
      );
    expect(
      (await call(handlers.savePolicyDraft, event({ revision: 1, document })))
        .status,
    ).toBe(409);
  });
  it("rejects invalid and oversized documents before persistence", async () => {
    expect(
      (
        await call(
          handlers.savePolicyDraft,
          event({ revision: 0, document: {} }),
        )
      ).status,
    ).toBe(400);
    const document = initialPolicyDocument();
    document.categories[0].definition = "x".repeat(9000);
    expect(
      (await call(handlers.savePolicyDraft, event({ revision: 0, document })))
        .status,
    ).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });
  it("clears unchanged stale translations when their source changes", async () => {
    const before = initialPolicyDocument(),
      key = `category.${before.categories[0].id}.name`;
    before.translations = { es: { [key]: "Synthetic translation" } };
    const next = structuredClone(before);
    next.categories[0].name = "New example";
    send
      .mockResolvedValueOnce({ Item: { revision: 1, document: before } })
      .mockResolvedValueOnce({});
    const result = await call(
      handlers.savePolicyDraft,
      event({ revision: 1, document: next }),
    );
    expect(result.body.draft.document.translations.es[key]).toBeUndefined();
  });
  it("blocks release preparation for overlapping source rules", async () => {
    send.mockResolvedValueOnce({
      Item: { revision: 2, document: initialPolicyDocument() },
    });
    const result = await call(
      handlers.createPolicyRelease,
      event({ revision: 2, reason: "Synthetic review" }),
    );
    expect(result.status).toBe(422);
    expect(result.body.report.valid).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("atomically freezes a validated release without activating it", async () => {
    const document = initialPolicyDocument();
    // Synthetic release fixture only: isolate one complete category instead of changing policy source.
    document.categories = document.categories.filter(
      (c) => c.name === "Litter",
    );
    document.rules = document.rules.filter(
      (r) => r.categoryId === document.categories[0].id,
    );
    document.questions = [];
    document.categories[0].name = " Litter ";
    document.translations = Object.fromEntries(
      ["es", "fil", "vi", "zh-Hant"].map((locale) => [
        locale,
        policyTexts(document),
      ]),
    );
    send
      .mockResolvedValueOnce({
        Item: {
          revision: 2,
          reviewedRevision: 2,
          validatedRevision: 2,
          document,
        },
      })
      .mockResolvedValueOnce({});
    const result = await call(
      handlers.createPolicyRelease,
      event({ revision: 2, reason: "Synthetic review" }),
    );
    expect(result.status).toBe(201);
    expect(result.body.release).toMatchObject({
      status: "prepared",
      activationAvailable: true,
      createdBy: "synthetic-supervisor",
    });
    const transaction = send.mock.lastCall?.[0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems).toHaveLength(3);
    expect(transaction.input.TransactItems[0].Put.Item).not.toHaveProperty(
      "categoriesCsv",
    );
    expect(transaction.input.TransactItems[0].Put.Item).not.toHaveProperty(
      "rulesCsv",
    );
    expect(transaction.input.TransactItems[2].Put).toMatchObject({
      Item: { sk: "RELEASE_SEQUENCE", versionNumber: 12 },
      ConditionExpression: "attribute_not_exists(sk)",
    });
    expect(transaction.input.TransactItems[0].Put.Item.versionNumber).toBe(12);
    expect(
      transaction.input.TransactItems[0].Put.Item.catalog.rules[0].category,
    ).toBe("Litter");
    expect(transaction.input.TransactItems[1].Update.ConditionExpression).toBe(
      "revision = :revision AND validatedRevision = :revision AND attribute_not_exists(lastReleaseId)",
    );
    expect(JSON.stringify(transaction.input)).not.toContain('"sk":"ACTIVE"');

    const release = transaction.input.TransactItems[0].Put.Item;
    send.mockResolvedValueOnce({ Item: release });
    const downloaded = await call(
      handlers.getPolicyRelease,
      event({}, "compliance-supervisor", { releaseId: release.releaseId }),
    );
    expect(downloaded.body.package.categoriesCsv).toContain("Litter");
    expect(downloaded.body.package.rulesCsv).toContain("LITTER-1");
  });
  it("allocates the next release number after rollback and seeds it from existing releases", async () => {
    const document = initialPolicyDocument();
    document.categories[0].definition += " Synthetic edit.";
    document.translations = Object.fromEntries(
      ["es", "fil", "vi", "zh-Hant"].map((locale) => [
        locale,
        policyTexts(document),
      ]),
    );
    const draft = {
      revision: 2,
      reviewedRevision: 2,
      validatedRevision: 2,
      document,
    };
    send.mockImplementation(async (command) => {
      if (command instanceof QueryCommand)
        return {
          Items: [{ versionNumber: 12, baseVersion: document.baseVersion }],
        };
      if (command.input.Key?.sk === "DRAFT") return { Item: draft };
      if (command.input.Key?.sk === "ACTIVE")
        return { Item: { revision: 3, releaseId: null } };
      return {};
    });
    expect(await call(handlers.getPolicyDraft, event({}))).toMatchObject({
      body: { live: { versionNumber: 11 }, draftVersionNumber: 13 },
    });
    expect(
      await call(
        handlers.createPolicyRelease,
        event({ revision: 2, reason: "Synthetic release" }),
      ),
    ).toMatchObject({
      status: 201,
      body: { release: { versionNumber: 13 } },
    });
    expect(
      send.mock.lastCall?.[0].input.TransactItems[2].Put.Item,
    ).toMatchObject({
      sk: "RELEASE_SEQUENCE",
      versionNumber: 13,
    });
  });

  it("reports an oversized release before marking the saved draft validated", async () => {
    const document = initialPolicyDocument();
    for (const rule of document.rules)
      rule.guidance = "Synthetic release guidance. ".repeat(35);
    document.translations = Object.fromEntries(
      ["es", "fil", "vi", "zh-Hant"].map((locale) => [
        locale,
        policyTexts(document),
      ]),
    );
    expect(Buffer.byteLength(JSON.stringify(document))).toBeLessThan(280000);
    send
      .mockResolvedValueOnce({
        Item: { document, revision: 3, reviewedRevision: 3 },
      })
      .mockResolvedValueOnce({});
    expect(
      await call(handlers.validatePolicyDraft, event({ revision: 3 })),
    ).toMatchObject({
      status: 200,
      body: {
        valid: false,
        issues: [{ code: "releaseTooLarge", path: "release" }],
      },
    });
    expect(
      send.mock.calls.every(([command]) => command instanceof GetCommand),
    ).toBe(true);
  });

  it("prevents releases based on an older running policy", async () => {
    const document = initialPolicyDocument();
    document.categories = document.categories.filter(
      (c) => c.name === "Litter",
    );
    document.rules = document.rules.filter(
      (r) => r.categoryId === document.categories[0].id,
    );
    document.questions = [];
    document.baseVersion = "old-policy";
    document.translations = Object.fromEntries(
      ["es", "fil", "vi", "zh-Hant"].map((locale) => [
        locale,
        policyTexts(document),
      ]),
    );
    send.mockResolvedValueOnce({ Item: { revision: 2, document } });
    expect(
      (
        await call(
          handlers.createPolicyRelease,
          event({ revision: 2, reason: "Synthetic review" }),
        )
      ).status,
    ).toBe(409);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("publishes, switches new checks to the verified release, and rolls back using the pointer revision", async () => {
    vi.stubEnv("ANALYZER_BASE_URL", "https://analyzer.example");
    vi.stubEnv("S3_UPLOAD_BUCKET", "synthetic-bucket");
    vi.stubEnv("SQS_QUEUE_URL", "http://localhost/synthetic-queue");
    const releaseId = "bf37625e-a5e0-45f3-a342-0bedc321f86a";
    const policyVersion = `policy-${releaseId}`;
    const analyzerBase = { id: "good-neighbor-app", version: "3.0.0" };
    const digest = "a".repeat(64);
    const document = initialPolicyDocument();
    document.categories = document.categories.filter(
      (category) => category.name === "Litter",
    );
    document.rules = document.rules.filter(
      (rule) => rule.categoryId === document.categories[0].id,
    );
    document.questions = [];
    document.translations = Object.fromEntries(
      ["es", "fil", "vi", "zh-Hant"].map((locale) => [
        locale,
        policyTexts(document),
      ]),
    );
    const prepared = {
      releaseId,
      digest,
      analyzerBase,
      document,
      catalog: compilePolicy(document, policyVersion),
    };
    const publication = {
      releaseId,
      policyVersion,
      sourceDigest: digest,
      artifactDigest: digest,
      analyzerBase,
      rubric: { id: analyzerBase.id, version: `release-${releaseId}` },
    };
    /** @type {Map<string, any>} */
    const state = new Map();
    state.set(`RELEASE#${releaseId}`, prepared);
    state.set("DRAFT", { revision: 3, document });
    publish.mockImplementation(async () => {
      state.set(`PUBLICATION#${releaseId}`, publication);
      return publication;
    });
    send.mockImplementation(async (command) => {
      if (command instanceof GetCommand)
        return { Item: state.get(command.input.Key?.sk) };
      expect(command).toBeInstanceOf(TransactWriteCommand);
      for (const write of command.input.TransactItems) {
        if (write.Put) state.set(write.Put.Item.sk, write.Put.Item);
        if (write.Update) {
          const values = write.Update.ExpressionAttributeValues;
          state.set("DRAFT", {
            revision: values[":next"],
            document: values[":document"],
          });
        }
      }
      return {};
    });

    expect(
      (
        await call(
          handlers.rollbackPolicyRelease,
          event({ releaseId, revision: 0 }),
        )
      ).status,
    ).toBe(409);
    publish.mockRejectedValueOnce(new Error("service unavailable"));
    expect(
      (
        await call(
          handlers.publishPolicyRelease,
          event({ releaseId, revision: 0 }),
        )
      ).status,
    ).toBe(502);
    expect(state.has("ACTIVE")).toBe(false);

    const result = await call(
      handlers.publishPolicyRelease,
      event({ releaseId, revision: 0 }),
    );
    expect(result).toMatchObject({
      status: 200,
      body: {
        active: { revision: 1, releaseId },
        activeVersion: policyVersion,
      },
    });
    expect(client).toHaveBeenLastCalledWith(
      expect.objectContaining({
        publisherApiKey: "synthetic-publisher-key",
        apiKey: "synthetic-analysis-key",
      }),
    );
    expect(state.get("DRAFT").document.baseVersion).toBe(policyVersion);
    expect(state.get("ACTIVATION#1")).toMatchObject({
      action: "publish",
      previousReleaseId: null,
    });

    expect(
      (
        await call(
          handlers.rollbackPolicyRelease,
          event({ releaseId: null, revision: 0 }),
        )
      ).status,
    ).toBe(409);
    state.set("DRAFT", {
      revision: 5,
      document: {
        ...state.get("DRAFT").document,
        questions: [{ id: "draft-only", prompt: "Synthetic edit" }],
      },
    });
    const rollback = await call(
      handlers.rollbackPolicyRelease,
      event({ releaseId: null, revision: 1 }),
    );
    expect(rollback).toMatchObject({
      status: 200,
      body: {
        active: { revision: 2, releaseId: null },
        activeVersion: document.baseVersion,
      },
    });
    expect(state.get("ACTIVATION#2")).toMatchObject({
      action: "rollback",
      previousReleaseId: releaseId,
    });
    expect(state.get(`PUBLICATION#${releaseId}`)).toEqual(publication);
    expect(state.get("DRAFT").document.baseVersion).toBe(policyVersion);

    const staleReset = await call(
      handlers.resetPolicyDraft,
      event({ revision: 5, activeRevision: 1 }),
    );
    expect(staleReset.status).toBe(409);
    const reset = await call(
      handlers.resetPolicyDraft,
      event({ revision: 5, activeRevision: 2 }),
    );
    expect(reset.status).toBe(200);
    expect(reset.body.draft).toMatchObject({
      revision: 6,
      document: { baseVersion: document.baseVersion },
    });
    expect(send.mock.lastCall?.[0].input.TransactItems).toMatchObject([
      {
        ConditionCheck: {
          Key: { sk: "ACTIVE" },
          ExpressionAttributeValues: { ":revision": 2 },
        },
      },
      {
        Put: {
          Item: { sk: "DRAFT" },
          ExpressionAttributeValues: { ":revision": 5 },
        },
      },
    ]);
  });
  it("lists newest releases across database pages and continues after the cursor", async () => {
    const releases = Array.from({ length: 101 }, (_, i) => ({
      releaseId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    }));
    const databaseCursor = { pk: "POLICY_EDITOR", sk: "RELEASE#page" };
    const databasePages = () =>
      send
        .mockResolvedValueOnce({
          Items: releases.slice(0, 100),
          LastEvaluatedKey: databaseCursor,
        })
        .mockResolvedValueOnce({ Items: releases.slice(100) });
    databasePages();

    const first = await call(handlers.listPolicyReleases, event({}));
    expect(first.status).toBe(200);
    expect(first.body.releases).toEqual(releases.slice(1).reverse());
    expect(first.body.nextCursor).toBe(releases[1].releaseId);
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual(
      databaseCursor,
    );

    databasePages();
    const second = await call(handlers.listPolicyReleases, {
      ...event({}),
      queryStringParameters: { cursor: first.body.nextCursor },
    });
    expect(second.body.releases).toEqual([releases[0]]);
    expect(second.body.nextCursor).toBeNull();
  });

  it("returns the bundled rubric as a versioned release preview", async () => {
    const result = await call(
      handlers.getPolicyRelease,
      event({}, "compliance-supervisor", { releaseId: "bundled" }),
    );
    expect(result.status).toBe(200);
    expect(result.body.package).toEqual({
      versionNumber: 11,
      document: initialPolicyDocument(),
    });
  });

  it("downloads the frozen compiled artifacts instead of rebuilding them with newer code", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    const frozen = {
      releaseId: id,
      document: { schemaVersion: 1 },
      catalog: { policyVersion: "frozen-example" },
      categoriesCsv: "frozen categories",
      rulesCsv: "frozen rules",
      analyzerBase: { id: "example", version: "1.0.0" },
      activationPrerequisites: ["example_gate"],
      digest: "example-digest",
    };
    send.mockResolvedValueOnce({ Item: frozen });
    const result = await call(
      handlers.getPolicyRelease,
      event({}, "compliance-supervisor", { releaseId: id }),
    );
    expect(result.status).toBe(200);
    expect(result.body.package).toMatchObject({
      catalog: frozen.catalog,
      categoriesCsv: frozen.categoriesCsv,
      rulesCsv: frozen.rulesCsv,
      analyzerBase: frozen.analyzerBase,
    });
  });
});
