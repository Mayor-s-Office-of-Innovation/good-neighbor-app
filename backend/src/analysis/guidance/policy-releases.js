import { createHash } from "node:crypto";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../../db.js";
import { RUBRIC_ID } from "../contract.js";
import { analyzerCategoryId, resolveCategory } from "./category-resolver.js";

/** @typedef {import("../contract.js").RubricRef} RubricRef */
/** @typedef {import("../contract.js").RubricPublication} RubricPublication */
/** @typedef {import("../contract.js").RubricPublicationRequest} RubricPublicationRequest */
/** @typedef {import("./policy-document.js").PolicyDocument} PolicyDocument */
/** @typedef {import("./rule-catalog.js").GuidanceCatalog} GuidanceCatalog */
/** @typedef {Pick<import("../analyzer-client.js").AnalyzerClient, "verifyRubricPublication" | "publishRubricVersion">} Publisher */
/** @typedef {{releaseId: string, digest: string, analyzerBase: RubricRef, sourceDraftRevision?: number, versionNumber?: number, reason?: string, document: PolicyDocument, catalog: GuidanceCatalog}} PreparedRelease */
/** @typedef {{releaseId: string, policyVersion: string, sourceDigest: string, analyzerBase: RubricRef, rubric: RubricRef, artifactDigest: string}} VerifiedPublication */

export const POLICY_PARTITION = "POLICY_EDITOR";
const releaseIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;

/** @param {string} sk */
export const policyKey = (sk) => ({ pk: POLICY_PARTITION, sk });

/** @param {string} tableName @param {string} sk */
export async function readPolicyItem(tableName, sk) {
  const result = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: policyKey(sk),
      ConsistentRead: true,
    }),
  );
  return result?.Item;
}

/** Compact JSON with recursively sorted keys, matching the analyzer registry.
 * @param {unknown} value @returns {string}
 */
function canonicalJson(value) {
  if (Array.isArray(value))
    return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const entries = /** @type {Record<string, unknown>} */ (value);
    return (
      "{" +
      Object.keys(entries)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + canonicalJson(entries[key]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

/** @param {unknown} artifact */
function artifactDigest(artifact) {
  return createHash("sha256").update(canonicalJson(artifact)).digest("hex");
}

/** @param {RubricRef | undefined} actual @param {RubricRef} expected */
function sameRubric(actual, expected) {
  return actual?.id === expected.id && actual?.version === expected.version;
}

/** @param {RubricPublication} result @param {RubricRef} expected */
function verifyArtifact(result, expected) {
  if (
    !sameRubric(result?.rubric, expected) ||
    !sameRubric(result.artifact, expected) ||
    !Array.isArray(result.artifact.categories) ||
    artifactDigest(result.artifact) !== result.artifact_sha256
  ) {
    throw new Error("Analyzer returned an invalid rubric artifact");
  }
}

/** @param {string} text */
const splitLines = (text) =>
  text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter(Boolean);

/** @param {PreparedRelease} release @param {RubricPublication["artifact"]} base
 * @returns {RubricPublicationRequest}
 */
function publicationRequest(release, base) {
  const categories = release.document.categories.map((category) => ({
    id: analyzerCategoryId(category.id),
    label: category.name.trim(),
    aliases: category.aliases.map((alias) => alias.trim()),
    weighting: category.weighting,
    definition: category.definition.trim(),
    includes: splitLines(category.includes),
    excludes: splitLines(category.excludes),
    visualCues: splitLines(category.visualCues),
    descriptionGuidance: category.descriptionGuidance.trim(),
    severityScale: Object.fromEntries(
      category.severityGuidance.map((guidance, score) => [
        score,
        guidance.trim(),
      ]),
    ),
  }));
  if (new Set(categories.map(({ id }) => id)).size !== categories.length) {
    throw new Error("Prepared release has colliding analyzer category IDs");
  }
  for (const { label, aliases } of categories) {
    for (const emittedLabel of [label, ...aliases]) {
      const resolved = resolveCategory(emittedLabel, release.catalog);
      if (resolved.kind !== "resolved" || resolved.category.trim() !== label) {
        throw new Error(
          "Prepared release category contract does not match its guidance catalog",
        );
      }
    }
  }
  return {
    base_rubric: release.analyzerBase,
    source_release: { id: release.releaseId, sha256: release.digest },
    artifact: { ...base, version: `release-${release.releaseId}`, categories },
  };
}

/** @param {string} tableName @param {string} releaseId */
export async function readPreparedRelease(tableName, releaseId) {
  if (!releaseIdPattern.test(releaseId)) return undefined;
  const item = await readPolicyItem(tableName, `RELEASE#${releaseId}`);
  if (!item) return undefined;
  if (
    item.releaseId !== releaseId ||
    item.catalog?.policyVersion !== `policy-${releaseId}` ||
    !sha256Pattern.test(item.digest) ||
    item.analyzerBase?.id !== RUBRIC_ID
  ) {
    throw new Error("Invalid prepared policy release");
  }
  return /** @type {PreparedRelease} */ (item);
}

/**
 * Resolve a published policy version to its immutable prepared contents and
 * verified analyzer reference. Bundled versions are resolved by catalog-registry.
 * @param {string} tableName @param {string} policyVersion
 */
export async function readPublishedPolicyRelease(tableName, policyVersion) {
  if (!policyVersion.startsWith("policy-")) return undefined;
  const releaseId = policyVersion.slice("policy-".length);
  if (!releaseIdPattern.test(releaseId)) return undefined;
  const item = /** @type {VerifiedPublication | undefined} */ (
    await readPolicyItem(tableName, `PUBLICATION#${releaseId}`)
  );
  if (!item) return undefined;
  const publication = {
    releaseId: item.releaseId,
    policyVersion: item.policyVersion,
    sourceDigest: item.sourceDigest,
    analyzerBase: item.analyzerBase,
    rubric: item.rubric,
    artifactDigest: item.artifactDigest,
  };
  const release = await readPreparedRelease(tableName, releaseId);
  if (
    !release ||
    publication.releaseId !== releaseId ||
    publication.policyVersion !== policyVersion ||
    publication.sourceDigest !== release.digest ||
    !sameRubric(publication.analyzerBase, release.analyzerBase) ||
    !sameRubric(publication.rubric, {
      id: RUBRIC_ID,
      version: `release-${releaseId}`,
    }) ||
    !sha256Pattern.test(publication.artifactDigest)
  ) {
    throw new Error("Invalid verified policy publication");
  }
  return { release, publication };
}

/**
 * Publish a prepared release, read it back from the analyzer, and persist its
 * verified binding. The caller supplies a client with publisher credentials.
 * @param {{tableName: string, releaseId: string, analyzer: Publisher}} input
 */
export async function publishPreparedPolicyRelease({
  tableName,
  releaseId,
  analyzer,
}) {
  const existing = await readPublishedPolicyRelease(
    tableName,
    `policy-${releaseId}`,
  );
  if (existing) return existing.publication;
  const release = await readPreparedRelease(tableName, releaseId);
  if (!release) throw new Error("Prepared policy release not found");

  const base = await analyzer.verifyRubricPublication(release.analyzerBase);
  verifyArtifact(base, release.analyzerBase);
  const request = publicationRequest(release, base.artifact);
  const rubric = { id: request.artifact.id, version: request.artifact.version };
  const digest = artifactDigest(request.artifact);

  await analyzer.publishRubricVersion(request);
  const verified = await analyzer.verifyRubricPublication(rubric);
  verifyArtifact(verified, rubric);
  if (
    verified.artifact_sha256 !== digest ||
    !sameRubric(verified.base_rubric, release.analyzerBase) ||
    verified.source_release?.id !== releaseId ||
    verified.source_release.sha256 !== release.digest
  ) {
    throw new Error("Analyzer publication does not match the prepared release");
  }

  const publication = {
    releaseId,
    policyVersion: release.catalog.policyVersion,
    sourceDigest: release.digest,
    analyzerBase: release.analyzerBase,
    rubric,
    artifactDigest: digest,
  };
  try {
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: { ...policyKey(`PUBLICATION#${releaseId}`), ...publication },
        ConditionExpression: "attribute_not_exists(sk)",
      }),
    );
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.name !== "ConditionalCheckFailedException"
    )
      throw error;
    const winner = await readPublishedPolicyRelease(
      tableName,
      publication.policyVersion,
    );
    if (winner?.publication.artifactDigest !== digest) throw error;
  }
  return publication;
}

/** @typedef {{revision: number, releaseId: string | null, activatedAt?: string}} ActivePolicy */
/** @param {string} tableName @returns {Promise<ActivePolicy>} */
export async function readActivePolicy(tableName) {
  const item = await readPolicyItem(tableName, "ACTIVE");
  if (!item) return { revision: 0, releaseId: null };
  if (
    !Number.isSafeInteger(item.revision) ||
    item.revision < 1 ||
    !(item.releaseId === null || releaseIdPattern.test(item.releaseId))
  ) {
    throw new Error("Invalid active policy pointer");
  }
  return {
    revision: item.revision,
    releaseId: item.releaseId,
    ...(item.activatedAt ? { activatedAt: item.activatedAt } : {}),
  };
}

/** @param {string} tableName @param {string} releaseId */
export function readPublishedPolicyById(tableName, releaseId) {
  return readPublishedPolicyRelease(tableName, `policy-${releaseId}`);
}

/** @param {string} tableName @param {string} releaseId */
export async function requirePublishedPolicy(tableName, releaseId) {
  const published = await readPublishedPolicyById(tableName, releaseId);
  if (!published) throw new Error("Active policy publication is unavailable");
  return published;
}
