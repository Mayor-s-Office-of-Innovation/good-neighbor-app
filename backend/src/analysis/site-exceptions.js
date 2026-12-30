import { exceptionMode, isGraffiti } from "./exception-rollout.js";
import { openImage } from "./exception-media.js";
import sharp from "sharp";
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { getConfig } from "../config.js";
import { getAnalyzerApiKey } from "./api-key.js";
import { configuredComparisonPacer } from "./duplicates/request-pacing.js";
import { createComparisonClient } from "./duplicates/comparison-client.js";
import { hasDistinctiveFeatures } from "./duplicates/distinctive-features.js";

export { isGraffiti };

/** @typedef {Record<string,any>} Row */
// Evaluate each mention independently. The rubric and descriptions often
// explicitly negate hate speech. A later warning must still block the card.
/** @param {unknown} value */
function hasSafetyWarning(value) {
  const text = String(value ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (
    /\b(?:spraying|in progress|actively painting|emergency|hazard|threat|weapon|911)\b/.test(
      text,
    )
  )
    return true;
  const uncertainty =
    /\b(?:uncertain|unclear|cannot|can't|could not|ruled out|possibly|possible|suspected|unsure|unconfirmed)\b/;
  for (const match of text.matchAll(/\bhate[ -]speech\b/g)) {
    const before = text.slice(0, match.index);
    if (
      !/\b(?:no|without) (?:evidence of |signs of |indication of )?$/.test(
        before,
      )
    )
      return true;
    const after = text.slice(match.index + match[0].length);
    const clauseStart = before.split(/[.,;!?]/).pop() ?? "";
    const clauseEnd = after.split(/[.,;!?]/, 1)[0];
    if (
      /^\s*\?/.test(after) ||
      uncertainty.test(clauseStart) ||
      uncertainty.test(clauseEnd)
    )
      return true;
  }
  return false;
}

/** @param {Row} c */
export function eligibleForAutomaticMatch(c) {
  return (
    typeof c.conditionId === "string" &&
    !!c.conditionId &&
    isGraffiti(c.category) &&
    [1, 2, 3].includes(c.rating) &&
    !c.emergency &&
    !c.safetyCritical &&
    !c.activeSpraying &&
    ![c.explanation, c.ratingLabel, c.userFriendlyLabel].some(hasSafetyWarning)
  );
}

/** @param {string} site @param {string} sk */
export const siteKey = (site, sk) => ({ pk: "SITE#" + site, sk });
/** @param {string} table @param {{pk:string,sk:string}} Key */
export async function readRow(table, Key) {
  return (
    await ddb.send(
      new GetCommand({ TableName: table, Key, ConsistentRead: true }),
    )
  ).Item;
}
/** @param {string} table @param {string} site @param {string} prefix @param {number} limit @param {string} [after] */
export async function page(table, site, prefix, limit, after) {
  const result = await ddb.send(
    new QueryCommand({
      TableName: table,
      ConsistentRead: true,
      KeyConditionExpression: "pk = :site AND begins_with(sk,:prefix)",
      ExpressionAttributeValues: { ":site": "SITE#" + site, ":prefix": prefix },
      ScanIndexForward: false,
      Limit: limit,
      ...(after?.startsWith(prefix)
        ? { ExclusiveStartKey: siteKey(site, after) }
        : {}),
    }),
  );
  return { items: result.Items ?? [], next: result.LastEvaluatedKey?.sk };
}
/** Bound one binary media item below the DynamoDB item limit. @param {Buffer} bytes */
export async function prepareReference(bytes) {
  const image = sharp(bytes, { limitInputPixels: 50000000 }).rotate();
  for (const size of [1280, 960, 720]) {
    const jpeg = await image
      .clone()
      .resize(size, size, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toBuffer();
    if (jpeg.length <= 320000) return jpeg;
  }
  throw new Error("Reference too large");
}

/** @param {any} r */
export function validRegion(r) {
  return (
    r == null ||
    (typeof r === "object" &&
      Object.keys(r).length === 4 &&
      [r.x, r.y, r.width, r.height].every(Number.isFinite) &&
      r.x >= 0 &&
      r.y >= 0 &&
      r.width > 0 &&
      r.height > 0 &&
      r.x + r.width <= 1 &&
      r.y + r.height <= 1)
  );
}
/** Only pixels fully inside the saved box can identify an accepted marking.
 * @param {Buffer} jpeg @param {Row} region */
export async function selectionBounds(jpeg, region) {
  if (!region || !validRegion(region))
    throw new Error("Invalid exception region");
  const { width, height } = await sharp(jpeg).metadata();
  const left = Math.ceil(region.x * width);
  const top = Math.ceil(region.y * height);
  const w = Math.floor((region.x + region.width) * width) - left;
  const h = Math.floor((region.y + region.height) * height) - top;
  return w < 1 || h < 1 ? null : { left, top, width: w, height: h };
}

/** @param {Buffer} jpeg @param {Row} region */
export async function selectionImage(jpeg, region) {
  const bounds = await selectionBounds(jpeg, region);
  if (!bounds) throw new Error("Empty exception region");
  const bytes = await sharp(jpeg)
    .extract(bounds)
    .resize(768, 768, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 88 })
    .toBuffer();
  return { content_type: "image/jpeg", base64: bytes.toString("base64") };
}

// A second description of the artwork is not independent site evidence.
/** @param {string} text */
const normalizeDetail = (text) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
/** @param {Row} evidence */
function independentDetails(evidence) {
  const artwork = normalizeDetail(evidence.artwork);
  const landmark = normalizeDetail(evidence.landmark);
  return (
    !artwork.includes(landmark) &&
    !landmark.includes(artwork) &&
    /\b(?:arch(?:way)?|entrance|door(?:way)?|window|gate|pillar|column|pipe|drain(?:pipe)?|vent|beam|awning|stair(?:s|case)?|railing|fence|wall|facade|roof(?:line)?|curb|sign(?:post)?|hydrant|pole|shutter|garage|balcony|cornice|ledge|chimney|ramp|fire escape)s?\b/.test(
      landmark,
    ) &&
    hasDistinctiveFeatures([artwork]) &&
    hasDistinctiveFeatures([landmark])
  );
}

/** @param {Row[]} concerns @param {Row[]} candidates @param {any} result */
export function verifiedMatches(concerns, candidates, result) {
  const rows = result?.decisions;
  if (
    !Array.isArray(rows) ||
    rows.length !== concerns.length ||
    !result.model?.model_id ||
    !result.comparison_version
  )
    return [];
  const ids = new Set(concerns.map((c) => c.conditionId));
  if (
    rows.some(
      (r) =>
        !r ||
        Object.keys(r).length !== 6 ||
        !ids.delete(r.conditionId) ||
        !candidates.some((c) => c.exceptionId === r.exceptionId) ||
        ![
          "same_accepted_condition",
          "different_condition",
          "material_change",
          "uncertain",
        ].includes(r.verdict) ||
        !["high", "low"].includes(r.confidence) ||
        typeof r.materialChange !== "boolean" ||
        !r.evidence ||
        typeof r.evidence !== "object" ||
        Array.isArray(r.evidence) ||
        (r.verdict === "same_accepted_condition"
          ? Object.keys(r.evidence).length !== 4 ||
            [r.evidence.artwork, r.evidence.landmark].some(
              (e) => typeof e !== "string" || !e.trim() || e.length > 300,
            )
          : Object.keys(r.evidence).length !== 0),
    )
  )
    return [];
  return rows.flatMap((/** @type {Row} */ r) => {
    const ref = candidates.find((c) => c.exceptionId === r.exceptionId);
    const concern = concerns.find((c) => c.conditionId === r.conditionId);
    if (
      !ref ||
      ref.status !== "active" ||
      !concern ||
      !eligibleForAutomaticMatch(concern) ||
      r.verdict !== "same_accepted_condition" ||
      r.confidence !== "high" ||
      r.materialChange ||
      r.evidence.scope !== (ref.region != null ? "selection" : "whole_photo") ||
      r.evidence.additionalGraffiti !== false ||
      !independentDetails(r.evidence)
    )
      return [];
    return [
      {
        exceptionId: ref.exceptionId,
        exceptionVersion: ref.version,
        conditionId: r.conditionId,
        category: "Graffiti",
        model: result.model.model_id,
        comparisonVersion: result.comparison_version,
        policyVersion: "graffiti-v2",
      },
    ];
  });
}

/** @param {string} table @param {string} site */
export function candidatesForPhoto(table, site, probe = false) {
  if (!["active", "shadow"].includes(exceptionMode(site))) return null;
  if (probe)
    return page(table, site, "EXCEPTION_ACTIVE#Graffiti#", 1)
      .then((r) => r.items)
      .catch(() => []);
  return activeGraffiti(table, site).catch(() => []);
}

/** @param {string} table @param {string} site */
async function activeGraffiti(table, site) {
  const refs = [];
  let after;
  do {
    // The site partition and category prefix also scope older rows without a category field.
    const result = await page(
      table,
      site,
      "EXCEPTION_ACTIVE#Graffiti#",
      50,
      after,
    );
    refs.push(...result.items);
    after = result.next;
  } while (after);
  return refs;
}

/** @param {Row[]} concerns */
export function reviewTargets(concerns) {
  return concerns.filter(
    (c) =>
      eligibleForAutomaticMatch(c) &&
      concerns.filter((other) => other.conditionId === c.conditionId).length ===
        1,
  );
}

const batchSize = 3;
const parallelBatches = 3;

/** @param {string} table @param {string} site @param {Buffer} bytes @param {Row[]} concerns @param {Promise<Row[]>} pending
 * @param {{deadlineMs?:number,attempts?:number}} [options] */
export async function verifyPhoto(
  table,
  site,
  bytes,
  concerns,
  pending,
  options = {},
) {
  const targets = reviewTargets(concerns);
  if (!targets.length) return [];
  const start = Date.now();
  let candidateCount = 0;
  const deadlineMs = options.deadlineMs ?? 24000;
  const signal = AbortSignal.timeout(deadlineMs);
  // Index by batch so the newest verified reference wins regardless of response order.
  /** @type {Row[][]} */
  const completed = [];
  async function run() {
    const refs = (await pending).filter(
      (ref) =>
        ref.status === "active" &&
        (ref.category === undefined || isGraffiti(ref.category)),
    );
    signal.throwIfAborted();
    candidateCount = refs.length;
    if (!refs.length) return;
    const [source, apiKey] = await Promise.all([
      prepareReference(bytes),
      getAnalyzerApiKey({
        ...getConfig(),
        analyzerApiKey: process.env.EXCEPTION_API_KEY,
        analyzerApiKeySecretArn: process.env.EXCEPTION_SECRET_ARN,
      }),
    ]);
    const baseUrl =
      process.env.EXCEPTION_BASE_URL || getConfig().analyzerBaseUrl || "";
    const compare = createComparisonClient({
      baseUrl,
      apiKey,
      pace: configuredComparisonPacer(ddb, table, baseUrl),
      // All batches, permit waits and retries share the original photo deadline.
      deadlineSignal: signal,
      attemptTimeoutMs: options.deadlineMs ? 40000 : 20000,
      maxAttempts: options.attempts ?? 1,
    });
    const sourceImage = {
      content_type: "image/jpeg",
      base64: source.toString("base64"),
    };
    // Bound concurrency across all condition chunks, not per chunk.
    const batches = Math.ceil(refs.length / batchSize);
    const jobs = batches * Math.ceil(targets.length / 6);
    let offset = 0;
    async function worker() {
      while (offset < jobs && !signal.aborted) {
        const job = offset++;
        const index = (job % batches) * batchSize;
        const first = Math.floor(job / batches) * 6;
        try {
          const matches = await compareBatch(
            refs.slice(index, index + batchSize),
            targets.slice(first, first + 6),
          );
          if (!signal.aborted) completed[job] = matches;
        } catch (error) {
          if (!signal.aborted) logFailure(error);
        }
      }
    }
    await Promise.all(
      Array.from(
        {
          length: Math.min(parallelBatches, jobs),
        },
        worker,
      ),
    );

    /** @param {Row[]} refs @param {Row[]} targets */
    async function compareBatch(refs, targets) {
      const prepared = await Promise.allSettled(
        refs.map(async (ref) => {
          const media = await readRow(
            table,
            siteKey(site, "EXCEPTION_IMAGE#" + ref.exceptionId),
          );
          if (!media?.jpeg) throw new Error("Missing reference");
          const jpeg = await openImage(
            site,
            ref.exceptionId,
            "jpeg",
            media.jpeg,
          );
          const crop =
            ref.preparedSelection && ref.region != null
              ? await readRow(
                  table,
                  siteKey(site, "EXCEPTION_CROP#" + ref.exceptionId),
                )
              : null;
          return {
            id: ref.exceptionId,
            image: {
              content_type: "image/jpeg",
              base64: jpeg.toString("base64"),
            },
            ...(ref.region != null
              ? {
                  selection: crop?.jpeg
                    ? {
                        content_type: "image/jpeg",
                        base64: (
                          await openImage(
                            site,
                            ref.exceptionId,
                            "selection",
                            crop.jpeg,
                          )
                        ).toString("base64"),
                      }
                    : await selectionImage(jpeg, ref.region),
                }
              : {}),
            context: {
              conditions: [
                {
                  id: ref.exceptionId,
                  category: "Graffiti",
                  description: ref.originalDescription,
                },
              ],
              region: ref.region,
              reason: ref.reason,
              explanation: ref.explanation,
            },
          };
        }),
      );
      signal.throwIfAborted();
      // A removed or unreadable reference cannot veto its siblings or be matched by ID.
      const candidates = [];
      const usableRefs = [];
      for (const [index, result] of prepared.entries()) {
        if (result.status !== "fulfilled") continue;
        candidates.push(result.value);
        usableRefs.push(refs[index]);
      }
      if (usableRefs.length !== refs.length)
        console.warn({
          event: "exception_references_skipped",
          skipped: refs.length - usableRefs.length,
        });
      if (!candidates.length) return [];
      // Preparation can outlive the photo. Never start a late batch.
      signal.throwIfAborted();
      const result = await compare({
        mode: "context",
        purpose: "exception_verification",
        source: {
          id: "current",
          image: sourceImage,
          context: {
            conditions: targets.map((c) => ({
              id: c.conditionId,
              category: "Graffiti",
              description: c.explanation,
            })),
          },
        },
        candidates,
      });
      return verifiedMatches(targets, usableRefs, result);
    }
  }
  try {
    await Promise.race([
      run(),
      new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve(undefined), {
          once: true,
        }),
      ),
    ]);
  } catch (error) {
    logFailure(error);
  }
  const seen = new Set();
  const matches = completed.flat().filter((match) => {
    if (seen.has(match.conditionId)) return false;
    seen.add(match.conditionId);
    return true;
  });
  console.info({
    event: "exception_verification",
    mode: exceptionMode(site),
    eligible: targets.length,
    candidates: candidateCount,
    proposed: matches.length,
    elapsedMs: Date.now() - start,
    timeout: signal.aborted,
  });
  return matches;

  /** @param {unknown} error */
  function logFailure(error) {
    const status =
      error instanceof Error
        ? /^Comparison HTTP (\d{3})$/.exec(error.message)
        : null;
    console.warn({
      event: "exception_verification_failed",
      elapsedMs: Date.now() - start,
      candidates: candidateCount,
      httpStatus: status ? Number(status[1]) : undefined,
      timeout: signal.aborted || status?.[1] === "504",
    });
  }
}

/** @param {string} table @param {string} site @param {Row} item @param {Row[]} matches */
export function applicationWrites(table, site, item, matches) {
  const shadow = exceptionMode(site) !== "active";
  /** @type {any[]} */
  const writes = [];
  for (const m of matches) {
    const key = [item.checkId, item.artifactId, m.conditionId]
      .map(encodeURIComponent)
      .join("#");
    writes.push({
      Put: {
        TableName: table,
        ConditionExpression: "attribute_not_exists(sk)",
        Item: {
          ...siteKey(
            site,
            (shadow ? "EXCEPTION_SHADOW#" : "EXCEPTION_MATCH#") +
              m.exceptionId +
              "#" +
              item.analyzedAt +
              "#" +
              key,
          ),
          ...m,
          checkId: item.checkId,
          artifactId: item.artifactId,
          matchedAt: item.analyzedAt,
          decision: shadow ? "proposed" : "suppressed",
          confidence: "high",
          materialChange: false,
        },
      },
    });
  }
  for (const id of new Set(matches.map((m) => m.exceptionId))) {
    const group = matches.filter((m) => m.exceptionId === id);
    const guard = {
      TableName: table,
      Key: siteKey(site, "EXCEPTION#" + id),
      ConditionExpression: "#status = :active AND #version = :v",
      ExpressionAttributeNames: { "#status": "status", "#version": "version" },
      ExpressionAttributeValues: {
        ":active": "active",
        ":v": group[0].exceptionVersion,
      },
    };
    writes.push(
      shadow
        ? { ConditionCheck: guard }
        : {
            Update: {
              ...guard,
              UpdateExpression:
                "SET lastMatchedAt = :time ADD matchCount :count",
              ExpressionAttributeValues: {
                ...guard.ExpressionAttributeValues,
                ":time": item.analyzedAt,
                ":count": group.length,
              },
            },
          },
    );
  }
  return writes;
}
