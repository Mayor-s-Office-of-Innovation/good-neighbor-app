import { loadPolicyCatalog } from "./catalog-registry.js";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  publishPreparedPolicyRelease,
  readPublishedPolicyRelease,
} from "./policy-releases.js";

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../../db.js", () => ({ ddb: { send } }));

const releaseId = "bf37625e-a5e0-45f3-a342-0bedc321f86a";
const policyVersion = `policy-${releaseId}`;
const rubric = { id: "good-neighbor-app", version: `release-${releaseId}` };
const base = {
  id: rubric.id,
  version: "3.0.0",
  categories: [],
  instructions: ["example"],
};
const artifact = {
  ...base,
  version: rubric.version,
  categories: [
    {
      id: "bulky_items",
      label: "Oversized discarded items",
      aliases: ["Bulky items"],
      weighting: "Low",
      definition: "Large discarded objects",
      includes: ["Chair, sofa", "Mattress"],
      excludes: ["Small items"],
      visualCues: ["Furniture"],
      descriptionGuidance: "Describe the object.",
      severityScale: {
        0: "None",
        1: "One",
        2: "Two",
        3: "Three",
        4: "Four",
        5: "Five",
      },
    },
  ],
};

// These digests use the analyzer's reference canonical serializer.
const baseDigest =
  "3d3d583f8b6767a0990609b1ea43adbca8449d2d923c54164152ed31c5ad543f";
const publishedDigest =
  "f407accd0bb365a658d18a654a87effa1531cb6d3cdb108a9f7446ee87d0ee89";
const prepared = {
  releaseId,
  digest: "a".repeat(64),
  analyzerBase: { id: base.id, version: base.version },
  catalog: {
    policyVersion,
    rules: [
      {
        ruleId: "example-rule",
        category: "Oversized discarded items",
        requiredQuestions: [
          { key: "example-question", prompt: "Is it bulky?" },
        ],
      },
    ],
    aliases: [
      {
        analyzerCategory: "Bulky items",
        canonicalCategory: "Oversized discarded items",
      },
    ],
  },
  document: {
    categories: [
      {
        id: "Bulky-Items",
        name: " Oversized discarded items ",
        aliases: [" Bulky items "],
        weighting: "Low",
        definition: "Large discarded objects ",
        includes: "Chair, sofa\r\n\r\n Mattress ",
        excludes: "Small items",
        visualCues: "Furniture",
        descriptionGuidance: " Describe the object. ",
        severityGuidance: ["None", "One", "Two", "Three", "Four", "Five"],
      },
    ],
    translations: {
      es: {
        "category.Bulky-Items.name": "Objetos grandes",
        "rule.example-rule.button": "Solicitar recolección",
        "question.example-question.prompt": "¿Es voluminoso?",
      },
    },
  },
};

const expectedRequest = {
  artifact,
  base_rubric: prepared.analyzerBase,
  source_release: { id: releaseId, sha256: prepared.digest },
};
const verified = {
  ...expectedRequest,
  rubric,
  artifact_sha256: publishedDigest,
};

function setup() {
  const items = new Map([
    [`RELEASE#${releaseId}`, /** @type {unknown} */ (prepared)],
  ]);
  send.mockImplementation(async (command) => {
    if (command instanceof GetCommand) {
      expect(command.input.ConsistentRead).toBe(true);
      return { Item: items.get(command.input.Key?.sk) };
    }
    expect(command).toBeInstanceOf(PutCommand);
    expect(command.input.ConditionExpression).toBe("attribute_not_exists(sk)");
    items.set(command.input.Item.sk, command.input.Item);
    return {};
  });
  const analyzer = {
    verifyRubricPublication: vi
      .fn()
      .mockResolvedValueOnce({
        artifact: base,
        artifact_sha256: baseDigest,
        rubric: prepared.analyzerBase,
      })
      .mockResolvedValue(verified),
    publishRubricVersion: vi.fn().mockResolvedValue(verified),
  };
  return { items, analyzer, input: { tableName: "test", releaseId, analyzer } };
}

describe("verified policy releases", () => {
  beforeEach(() => {
    send.mockReset();
  });

  it("maps a rename, verifies the analyzer readback, and resolves the frozen catalog and translations", async () => {
    const { analyzer, input } = setup();
    expect(
      await readPublishedPolicyRelease("test", policyVersion),
    ).toBeUndefined();
    const publication = await publishPreparedPolicyRelease(input);
    expect(analyzer.publishRubricVersion).toHaveBeenCalledExactlyOnceWith(
      expectedRequest,
    );
    expect(analyzer.verifyRubricPublication.mock.calls).toEqual([
      [prepared.analyzerBase],
      [rubric],
    ]);
    expect(publication).toMatchObject({
      policyVersion,
      rubric,
      artifactDigest: publishedDigest,
    });
    expect(await readPublishedPolicyRelease("test", policyVersion)).toEqual({
      release: prepared,
      publication,
    });
    expect(await publishPreparedPolicyRelease(input)).toEqual(publication);
    expect(analyzer.publishRubricVersion).toHaveBeenCalledTimes(1);
  });

  it("loads historical guidance and localized policy fields by pinned version", async () => {
    const { input } = setup();
    await publishPreparedPolicyRelease(input);
    const catalog = await loadPolicyCatalog("test", policyVersion);
    expect(catalog.rules[0]).toMatchObject({
      policyTranslations: {
        es: { category: "Objetos grandes", button: "Solicitar recolección" },
      },
      requiredQuestions: [
        { policyTranslations: { es: { prompt: "¿Es voluminoso?" } } },
      ],
    });
  });

  it("leaves the prepared release unpublished when readback provenance differs", async () => {
    const { input, analyzer } = setup();
    analyzer.verifyRubricPublication.mockResolvedValue({
      ...verified,
      source_release: { ...verified.source_release, sha256: "b".repeat(64) },
    });
    await expect(publishPreparedPolicyRelease(input)).rejects.toThrow(
      "does not match",
    );
    expect(
      await readPublishedPolicyRelease("test", policyVersion),
    ).toBeUndefined();
    expect(
      send.mock.calls.some(([command]) => command instanceof PutCommand),
    ).toBe(false);
  });

  it("rejects a readback with changed recognition content even if the digest field is unchanged", async () => {
    const { input, analyzer } = setup();
    analyzer.verifyRubricPublication.mockResolvedValue({
      ...verified,
      artifact: { ...artifact, instructions: ["different"] },
    });
    await expect(publishPreparedPolicyRelease(input)).rejects.toThrow(
      "invalid rubric artifact",
    );
    expect(
      await readPublishedPolicyRelease("test", policyVersion),
    ).toBeUndefined();
  });

  it("returns the verified binding if another caller won the conditional write", async () => {
    const { input } = setup();
    const original = send.getMockImplementation();
    send.mockImplementation(async (command) => {
      const result = await original?.(command);
      if (command instanceof PutCommand) {
        throw Object.assign(new Error("already written"), {
          name: "ConditionalCheckFailedException",
        });
      }
      return result;
    });
    await expect(publishPreparedPolicyRelease(input)).resolves.toMatchObject({
      rubric,
    });
    expect(
      await readPublishedPolicyRelease("test", policyVersion),
    ).toMatchObject({
      publication: { artifactDigest: publishedDigest },
    });
  });

  it("can resume after the analyzer accepted the publication but the local write failed", async () => {
    const { input, analyzer } = setup();
    const original = send.getMockImplementation();
    send.mockImplementation(async (command) => {
      if (command instanceof PutCommand) throw new Error("write unavailable");
      return original?.(command);
    });
    await expect(publishPreparedPolicyRelease(input)).rejects.toThrow(
      "write unavailable",
    );
    send.mockImplementation(
      /** @type {NonNullable<typeof original>} */ (original),
    );
    analyzer.verifyRubricPublication.mockResolvedValueOnce({
      artifact: base,
      artifact_sha256: baseDigest,
      rubric: prepared.analyzerBase,
    });
    await expect(publishPreparedPolicyRelease(input)).resolves.toMatchObject({
      rubric,
    });
    expect(analyzer.publishRubricVersion.mock.calls).toEqual([
      [expectedRequest],
      [expectedRequest],
    ]);
  });
});
