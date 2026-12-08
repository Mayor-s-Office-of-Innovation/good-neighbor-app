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
  if (!version?.startsWith("policy-")) return catalogForPolicyVersion(version);
  const key = JSON.stringify([tableName, version]);
  const cached = publishedCatalogs.get(key);
  if (cached) return (await cached) ?? catalogForPolicyVersion(version);
  if (publishedCatalogs.size >= 16) {
    const oldest = publishedCatalogs.keys().next().value;
    if (oldest !== undefined) publishedCatalogs.delete(oldest);
  }
  const pending = compilePublishedCatalog(tableName, version);
  publishedCatalogs.set(key, pending);
  try {
    const catalog = await pending;
    if (!catalog && publishedCatalogs.get(key) === pending)
      publishedCatalogs.delete(key);
    return catalog ?? catalogForPolicyVersion(version);
  } catch (error) {
    if (publishedCatalogs.get(key) === pending) publishedCatalogs.delete(key);
    throw error;
  }
}

/** @type {Map<string, ReturnType<typeof compilePublishedCatalog>>} */
const publishedCatalogs = new Map();

/** @param {string} tableName @param {string} version */
async function compilePublishedCatalog(tableName, version) {
  const published = await readPublishedPolicyRelease(tableName, version);
  if (published) {
    const { catalog, document } = published.release;
    const categories = new Map(
      document.categories.map((category) => [
        category.name.trim(),
        category.id,
      ]),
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
          category: `category.${categories.get(rule.category.trim())}.name`,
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

/**
 * Remove presentation text before writing a task or condition. Persist the
 * policy and rule/question identifiers so read responses can resolve it.
 * @param {Record<string, any>} row
 */
export function withoutPolicyText(row) {
  const item = { ...row };
  delete item.policyTranslations;
  if (item.needsAnswer?.policyTranslations) {
    item.needsAnswer = { ...item.needsAnswer };
    delete item.needsAnswer.policyTranslations;
  }
  return item;
}

/**
 * @template {Record<string, any>} T
 * @param {T} original
 * @param {import("./rule-catalog.js").GuidanceCatalog} catalog
 * @returns {T}
 */
export function policyTextForRecord(original, catalog) {
  const category = original.canonicalCategory ?? original.category;
  const ruleId = original.actionOverride?.ruleId ?? original.ruleId;
  const rule = catalog.rules.find(
    (candidate) =>
      candidate.ruleId === ruleId && candidate.category === category,
  );
  const categoryOnly =
    original.actionOverride?.type === "custom" || original.customAction;
  const row = withoutPolicyText(original);
  const question =
    row.needsAnswer &&
    catalog.rules
      .filter((candidate) => candidate.category === category)
      .flatMap((candidate) => candidate.requiredQuestions)
      .find((candidate) => candidate.key === row.needsAnswer.key);
  return /** @type {T} */ ({
    ...row,
    ...(!categoryOnly && rule?.policyTranslations
      ? { policyTranslations: rule.policyTranslations }
      : categoryPolicyTranslations(catalog, category)),
    ...(question?.policyTranslations
      ? {
          needsAnswer: {
            ...row.needsAnswer,
            policyTranslations: question.policyTranslations,
          },
        }
      : {}),
  });
}

/**
 * Load each release at most once per response. Bundled and legacy rows have
 * their own display catalogs and require no additional reads.
 * @template {Record<string, any>} T
 * @param {string} tableName
 * @param {T[]} rows
 * @param {Map<string, ReturnType<typeof loadPolicyCatalog>>} [versions]
 * @returns {Promise<T[]>}
 */
export async function withPolicyText(tableName, rows, versions = new Map()) {
  return Promise.all(
    rows.map(async (row) => {
      const version = row.policyVersion;
      if (typeof version !== "string" || !version.startsWith("policy-"))
        return row;
      let pending = versions.get(version);
      if (!pending) {
        pending = loadPolicyCatalog(tableName, version);
        versions.set(version, pending);
      }
      return policyTextForRecord(row, await pending);
    }),
  );
}
