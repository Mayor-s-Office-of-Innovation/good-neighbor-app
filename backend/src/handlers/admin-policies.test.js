import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GetCommand,
  PutCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { initialPolicyDocument } from "../analysis/guidance/policy-import.js";
import { policyTexts } from "../analysis/guidance/policy-document.js";

const { send, translate } = vi.hoisted(() => ({
  send: vi.fn(),
  translate: vi.fn(),
}));
vi.mock("../db.js", () => ({ ddb: { send } }));
vi.mock("../analysis/api-key.js", () => ({ getAnalyzerApiKey: vi.fn() }));
vi.mock("../analysis/analyzer-client.js", () => ({
  createAnalyzerClient: () => ({ translate }),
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
  it("returns a read-only initial draft without writing or switching the active catalog", async () => {
    send.mockResolvedValue({});
    const result = await call(handlers.getPolicyDraft, event({}));
    expect(result.status).toBe(200);
    expect(result.body.activationAvailable).toBe(false);
    expect(result.body.draft.revision).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetCommand);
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
    const document = initialPolicyDocument();
    const category = document.categories[0];
    const original = category.name;
    category.name = "Synthetic first rename";
    send.mockResolvedValueOnce({}).mockResolvedValueOnce({});

    const result = await call(
      handlers.savePolicyDraft,
      event({ revision: 0, document }),
    );
    expect(result.status).toBe(200);
    expect(result.body.draft.document.categories[0].aliases).toContain(
      original,
    );
    expect(send.mock.calls[1][0]).toBeInstanceOf(PutCommand);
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
    send.mockResolvedValueOnce({}).mockRejectedValueOnce(
      Object.assign(new Error("race"), {
        name: "ConditionalCheckFailedException",
      }),
    );
    expect(
      (await call(handlers.savePolicyDraft, event({ revision: 0, document })))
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
  it("atomically freezes a validated release while leaving runtime activation unavailable", async () => {
    const document = initialPolicyDocument();
    // Synthetic release fixture only: isolate one complete category instead of changing policy source.
    document.categories = document.categories.filter(
      (c) => c.name === "Litter",
    );
    document.rules = document.rules.filter(
      (r) => r.categoryId === document.categories[0].id,
    );
    document.questions = [];
    document.translations = Object.fromEntries(
      ["es", "fil", "vi", "zh-Hant"].map((locale) => [
        locale,
        policyTexts(document),
      ]),
    );
    send
      .mockResolvedValueOnce({ Item: { revision: 2, document } })
      .mockResolvedValueOnce({});
    const result = await call(
      handlers.createPolicyRelease,
      event({ revision: 2, reason: "Synthetic review" }),
    );
    expect(result.status).toBe(201);
    expect(result.body.release).toMatchObject({
      status: "prepared",
      activationAvailable: false,
      createdBy: "synthetic-supervisor",
    });
    const transaction = send.mock.calls[1][0];
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems).toHaveLength(2);
    expect(transaction.input.TransactItems[1].Update.ConditionExpression).toBe(
      "revision = :revision",
    );
    expect(JSON.stringify(transaction.input)).not.toContain('"sk":"ACTIVE"');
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
    expect(send).toHaveBeenCalledTimes(1);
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
