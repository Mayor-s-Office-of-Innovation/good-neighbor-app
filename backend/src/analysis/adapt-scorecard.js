// Caller-side adapter: analysis-service `assessment` -> our per-artifact
// projection (the shape persisted on an ANALYSIS# item). A thin projection —
// the service totally owns the rubric, the grade, and the concerns; we only
// reshape to our naming, drop fields we don't persist (confidence/definition),
// and precompute two rollups. Keeping it thin decouples our stored item shape
// from the wire shape, so a contract tweak doesn't ripple into DynamoDB items.
//
// We adopt the service `grade` (`general_conditions.label`) directly and do NOT
// compute a total_score: the grade is already computed server-side from every
// category's severity × weighting, so no rubric data needs to live here. (Task
// routing is the GNP-owned guidance rulebase, keyed off category + severity in
// analysis/guidance/, sourcing any rubric weightings from the service rather than
// a vendored copy.)

import { normalizeTranslations } from "./translations.js";

/** @typedef {import("./contract.js").AnalysisResponse} AnalysisResponse */

/**
 * @typedef {object} AdaptedConcern
 * @property {string} [conditionId]
 * @property {boolean} [safetyCritical]
 * @property {string} category
 * @property {number} rating
 * @property {string} [ratingLabel]
 * @property {string} [userFriendlyLabel]
 * @property {string} explanation
 * @property {number[]} evidenceIndices
 * @property {import("./translations.js").TranslationsMap} [translations]
 *   per-locale copies of userFriendlyLabel/explanation. At analyze time it
 *   holds at most the requesting device's locale; the background translate
 *   worker fills the rest (see analysis/translations.js).
 */

/**
 * @typedef {object} AdaptedAssessment
 * @property {string} analysisId
 * @property {string} rubricVersion
 * @property {import("./contract.js").ModelRef} model
 * @property {import("./contract.js").GeneralConditionsLabel} grade
 * @property {string} gradeDescription
 * @property {AdaptedConcern[]} concerns
 * @property {number} issueCount
 * @property {number} maxSeverity
 * @property {"wide" | "detail"} [shotType]
 */

/**
 * @param {AnalysisResponse} response
 * @returns {AdaptedAssessment}
 */
export function adaptAssessment(response) {
  const { assessment } = response;

  const concerns = assessment.identified_conditions_of_concern.map((c) => {
    /** @type {AdaptedConcern} */
    const concern = {
      category: c.category,
      rating: c.severity,
      explanation: c.description,
      evidenceIndices: c.evidence_indices ?? [],
    };
    const flags = /** @type {Record<string,unknown>} */ (c);
    if (
      flags.safety_critical ||
      flags.safetyCritical ||
      flags.emergency ||
      flags.active_spraying ||
      flags.activeSpraying
    )
      concern.safetyCritical = true;
    if (c.condition_id !== undefined) concern.conditionId = c.condition_id;
    if (c.severity_label !== undefined) concern.ratingLabel = c.severity_label;
    if (c.user_friendly_label !== undefined) {
      concern.userFriendlyLabel = c.user_friendly_label;
    }
    // Single wire block → per-locale map (malformed blocks are dropped).
    const translations = normalizeTranslations(c.translations);
    if (translations) concern.translations = translations;
    return concern;
  });

  const maxSeverity = concerns.reduce((max, c) => Math.max(max, c.rating), 0);

  // Each artifact is analyzed with one media item at manifest index zero.
  const framing = response.media_manifest?.find(
    (item) => item.index === 0 && item.type === "image",
  )?.shot_type;
  return {
    ...(framing === "wide" || framing === "detail"
      ? { shotType: framing }
      : {}),
    analysisId: response.analysis_id,
    rubricVersion: response.rubric.version,
    model: response.model,
    grade: assessment.general_conditions.label,
    gradeDescription: assessment.general_conditions.description,
    concerns,
    issueCount: concerns.filter((c) => c.rating > 0).length,
    maxSeverity,
  };
}
