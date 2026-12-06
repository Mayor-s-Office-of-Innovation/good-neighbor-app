import { readPublishedPolicyRelease } from "./policy-releases.js";
import { actionsEscalationsV11Catalog } from "./actions-escalations-v11.js";
import { actionsEscalationsV10Catalog } from "./actions-escalations-v10.js";
import { actionsEscalationsV9Catalog } from "./actions-escalations-v9.js";
import { actionsEscalationsV8Catalog } from "./actions-escalations-v8.js";
import { actionsEscalationsV7Catalog } from "./actions-escalations-v7.js";
import { actionsEscalationsV2Catalog } from "./actions-escalations-v2.js";
import { actionsEscalationsV3Catalog } from "./actions-escalations-v3.js";
import { actionsEscalationsV4Catalog } from "./actions-escalations-v4.js";

import { actionsEscalationsV5Catalog } from "./actions-escalations-v5.js";

import { actionsEscalationsV6Catalog } from "./actions-escalations-v6.js";

const CATALOGS = new Map([
  [actionsEscalationsV11Catalog.policyVersion, actionsEscalationsV11Catalog],
  [actionsEscalationsV10Catalog.policyVersion, actionsEscalationsV10Catalog],
  [actionsEscalationsV9Catalog.policyVersion, actionsEscalationsV9Catalog],
  [actionsEscalationsV8Catalog.policyVersion, actionsEscalationsV8Catalog],
  [actionsEscalationsV7Catalog.policyVersion, actionsEscalationsV7Catalog],
  [actionsEscalationsV6Catalog.policyVersion, actionsEscalationsV6Catalog],
  [actionsEscalationsV5Catalog.policyVersion, actionsEscalationsV5Catalog],
  [actionsEscalationsV2Catalog.policyVersion, actionsEscalationsV2Catalog],
  [actionsEscalationsV3Catalog.policyVersion, actionsEscalationsV3Catalog],
  [actionsEscalationsV4Catalog.policyVersion, actionsEscalationsV4Catalog],
]);

/**
 * @param {string | undefined | null} policyVersion
 * @returns {import("./rule-catalog.js").GuidanceCatalog}
 */
export function catalogForPolicyVersion(policyVersion) {
  const catalog = policyVersion ? CATALOGS.get(policyVersion) : null;
  if (!catalog) {
    const err = new Error(`Guidance catalog unavailable: ${policyVersion}`);
    err.name = "CatalogUnavailable";
    throw err;
  }
  return catalog;
}

/**
 * @returns {import("./rule-catalog.js").GuidanceCatalog}
 */
export function activeCatalog() {
  return actionsEscalationsV11Catalog;
}

/** Resolve historical catalogs by their stored version, independent of the active pointer.
 * @param {string} tableName
 * @param {string | null | undefined} version
 */
export async function loadPolicyCatalog(tableName, version) {
  if (version?.startsWith("policy-")) {
    const published = await readPublishedPolicyRelease(tableName, version);
    if (published) {
      const { catalog, document } = published.release;
      const categories = new Map(
        document.categories.map((category) => [category.name, category.id]),
      );
      /** @param {Record<string, string>} fields */
      const localize = (fields) =>
        Object.fromEntries(
          Object.entries(document.translations).map(([locale, entries]) => [
            locale,
            Object.fromEntries(
              Object.entries(fields)
                .filter(([, key]) => entries[key])
                .map(([field, key]) => [field, entries[key]]),
            ),
          ]),
        );
      return {
        ...catalog,
        rules: catalog.rules.map((rule) => ({
          ...rule,
          policyTranslations: localize({
            category: `category.${categories.get(rule.category)}.name`,
            label: `rule.${rule.ruleId}.label`,
            button: `rule.${rule.ruleId}.button`,
            guidance: `rule.${rule.ruleId}.guidance`,
            agency: `rule.${rule.ruleId}.agency`,
          }),
          requiredQuestions: rule.requiredQuestions.map((question) => ({
            ...question,
            policyTranslations: localize({
              prompt: `question.${question.key}.prompt`,
            }),
          })),
        })),
      };
    }
  }
  return catalogForPolicyVersion(version);
}

/**
 * @param {import("./rule-catalog.js").GuidanceCatalog} catalog
 * @param {string | null | undefined} category
 */
export function categoryPolicyTranslations(catalog, category) {
  const translations = catalog.rules.find(
    (rule) => rule.category === category,
  )?.policyTranslations;
  if (!translations) return {};
  return {
    policyTranslations: Object.fromEntries(
      Object.entries(translations)
        .filter(([, fields]) => fields.category)
        .map(([locale, { category }]) => [locale, { category }]),
    ),
  };
}
