/**
 * @typedef {import("./rule-catalog.js").GuidanceCatalog} GuidanceCatalog
 */

/**
 * @param {string} value
 * @returns {string}
 */
const normalize = (value) => value.trim().toLowerCase().replace(/\s+/g, " ");

/** @param {string} id */
export const analyzerCategoryId = (id) => id.toLowerCase().replaceAll("-", "_");

/**
 * @param {string} analyzerCategory
 * @param {GuidanceCatalog} catalog
 * @returns {{ kind: "resolved", category: string, resolution: "exact" | "alias" } | { kind: "unresolved", analyzerCategory: string }}
 */
export function resolveCategory(analyzerCategory, catalog) {
  // The analyzer's output is not ours to trust: a missing or mistyped
  // category goes to manual review like any other name we do not know.
  if (typeof analyzerCategory !== "string")
    return { kind: "unresolved", analyzerCategory };
  const normalized = normalize(analyzerCategory);

  for (const rule of catalog.rules) {
    if (normalize(rule.category) === normalized) {
      return { kind: "resolved", category: rule.category, resolution: "exact" };
    }
  }

  for (const alias of catalog.aliases) {
    if (normalize(alias.analyzerCategory) === normalized) {
      return {
        kind: "resolved",
        category: alias.canonicalCategory,
        resolution: "alias",
      };
    }
  }

  return { kind: "unresolved", analyzerCategory };
}
