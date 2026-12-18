import { readPublishedPolicyRelease } from "../analysis/guidance/policy-releases.js";
import { resolveCategory } from "../analysis/guidance/category-resolver.js";

// Keep the analytics snapshot free of narrative text. The authorized evidence
// read can explain a rating without exposing raw assessments or editor IDs.
const CITY_AGENCIES = new Set([
  "Department of Public Works (DPW)",
  "SF Police Department (SFPD)",
  "DPH Street Team",
  "SF Fire Department (SFFD)",
  "SF Animal Care & Control (SFACC)",
  "SF Municipal Transportation Agency (SFMTA)",
]);

/**
 * @param {Record<string, any>} task
 * @param {Record<string, any> | undefined} assessment
 * @param {string} tableName
 */
export async function issueContext(task, assessment, tableName) {
  const raw = assessment?.rawAssessment;
  const matches =
    task.checkId &&
    task.conditionId &&
    Number.isInteger(task.severity) &&
    task.severity >= 1 &&
    task.severity <= 5 &&
    assessment?.checkId === task.checkId &&
    raw?.checkId === task.checkId &&
    Number.isFinite(Date.parse(raw?.analyzedAt)) &&
    raw.artifactId &&
    Array.isArray(task.sourceArtifactIds) &&
    task.sourceArtifactIds.includes(raw.artifactId) &&
    Array.isArray(raw.concerns)
      ? raw.concerns.filter(
          (/** @type {any} */ c) =>
            c?.category &&
            c.category === task.analyzerCategory &&
            c.rating === task.severity &&
            (!(c.conditionId || c.condition_id) ||
              (c.conditionId || c.condition_id) === task.conditionId),
        )
      : [];
  const finding = matches.length === 1 ? matches[0] : null;
  // Published criteria are versioned. Never apply today’s rubric retroactively.
  let guidance = "";
  if (
    finding &&
    typeof assessment?.policyVersion === "string" &&
    assessment.policyVersion.startsWith("policy-") &&
    typeof task.analyzerCategory === "string"
  ) {
    const published = await readPublishedPolicyRelease(
      tableName,
      assessment.policyVersion,
    ).catch(() => undefined);
    if (
      published &&
      published.publication.rubric.version === assessment.rubricVersion
    ) {
      const { catalog, document } = published.release;
      const matched = resolveCategory(task.analyzerCategory, catalog);
      if (matched.kind === "resolved") {
        guidance =
          document.categories.find(
            (c) => c.name.trim() === matched.category.trim(),
          )?.severityGuidance[task.severity] ?? "";
      }
    }
  }
  const custom = Boolean(
    task.customAction || task.actionOverride?.type === "custom",
  );
  const agency =
    custom || typeof task.primaryInProgressAgency !== "string"
      ? ""
      : task.primaryInProgressAgency.trim();
  // A 311 filing is a referral, not evidence that a City crew responded.
  const owner =
    agency === "Site-owned issue"
      ? "provider"
      : CITY_AGENCIES.has(agency)
        ? "city"
        : null;
  return {
    checkId: task.checkId ?? null,
    severity: task.severity ?? null,
    category: task.category ?? null,
    originalCategory: finding ? task.analyzerCategory : null,
    updatedAt: task.updatedAt ?? null,
    aiIdentified: Boolean(finding),
    ratingLabel:
      guidance ||
      (typeof finding?.ratingLabel === "string"
        ? finding.ratingLabel.trim()
        : ""),
    edited: task.descriptionEdited === true || task.titleEdited === true,
    actionChanged: Boolean(task.actionOverride || custom),
    custom,
    ruleAction:
      !custom && task.ruleId && typeof task.label === "string"
        ? task.label
        : "",
    owner,
  };
}
