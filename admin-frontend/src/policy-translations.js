import { loadCatalog } from "../../frontend/src/i18n/i18n.js";
import { TRANSLATE_LIMITS } from "../../backend/src/analysis/contract.js";

export const POLICY_LOCALES = ["es", "fil", "vi", "zh-Hant"];

function translationFields(document) {
  const questionIds = new Set(document.rules.map((rule) => rule.questionId));
  return [
    ...document.categories.map(({ id, name }) => [
      `category.${id}.name`,
      name,
      "category",
    ]),
    ...document.questions
      .filter(({ id }) => questionIds.has(id))
      .map(({ id, prompt }) => [`question.${id}.prompt`, prompt, "question"]),
    ...document.rules.flatMap((rule) =>
      ["label", "button", "guidance", "agency"].map((field) => [
        `rule.${rule.id}.${field}`,
        rule[field],
        field,
      ]),
    ),
  ].filter(([, source]) => source.trim());
}

export function policyTranslationSource(document) {
  return JSON.stringify(translationFields(document));
}

export async function loadPolicyCatalogs() {
  const [english, ...translated] = await Promise.all(
    ["en", ...POLICY_LOCALES].map(loadCatalog),
  );
  return { english, translated };
}

export function prefillPolicyTranslations(document, { english, translated }) {
  const byScope = new Map();
  for (const [key, source] of Object.entries(english)) {
    const [namespace, scope] = key.split(".");
    if (namespace !== "rulebook") continue;
    const index = byScope.get(scope) ?? new Map();
    index.set(source, [...(index.get(source) ?? []), key]);
    byScope.set(scope, index);
  }
  let count = 0;
  for (const [field, source, scope] of translationFields(document)) {
    const keys = byScope.get(scope)?.get(source) ?? [];
    POLICY_LOCALES.forEach((locale, index) => {
      if (document.translations[locale]?.[field]?.trim()) return;
      const candidates = new Set(
        keys
          .map((key) => translated[index][key]?.trim())
          .filter((value) => value && value !== source),
      );
      if (candidates.size !== 1) return;
      (document.translations[locale] ??= {})[field] = [...candidates][0];
      count++;
    });
  }
  return count;
}

export async function suggestMissingTranslations(
  document,
  request,
  isCurrent,
  pending = [],
) {
  const fields = translationFields(document);
  const results = await Promise.all(
    POLICY_LOCALES.map(async (locale) => {
      const missing = new Map();
      let incomplete = false;
      for (const [field, source] of fields) {
        if (document.translations[locale]?.[field]?.trim()) continue;
        if ([...source].length > TRANSLATE_LIMITS.maxDescriptionLength) {
          incomplete = true;
          continue;
        }
        missing.set(source, [...(missing.get(source) ?? []), field]);
      }
      const suggestions = [];
      // Keep any edits to pending suggestions and skip requesting them again.
      for (const suggestion of pending) {
        const fields = missing.get(suggestion.source);
        if (suggestion.locale !== locale || !fields) continue;
        suggestions.push({ ...suggestion, fields });
        missing.delete(suggestion.source);
      }
      const sources = [...missing.keys()];
      const batchSize = 4;
      for (let i = 0; i < sources.length && isCurrent(); i += batchSize) {
        const batch = sources.slice(i, i + batchSize);
        try {
          const response = await request(locale, batch);
          for (const [index, source] of batch.entries()) {
            const value = response.suggestions?.[index];
            if (typeof value !== "string" || !value.trim()) {
              incomplete = true;
              continue;
            }
            suggestions.push({
              source,
              locale,
              value,
              fields: missing.get(source),
            });
          }
        } catch {
          incomplete = true;
          break;
        }
      }
      return { suggestions, incomplete };
    }),
  );
  return {
    suggestions: results.flatMap(({ suggestions }) => suggestions),
    incomplete: results.some(({ incomplete }) => incomplete),
  };
}

export function applyPolicySuggestions(document, suggestions) {
  const sources = new Map(
    translationFields(document).map(([field, source]) => [field, source]),
  );
  let count = 0;
  for (const { source, locale, value, fields } of suggestions) {
    if (!value.trim()) continue;
    for (const field of fields) {
      if (
        sources.get(field) !== source ||
        document.translations[locale]?.[field]?.trim()
      )
        continue;
      (document.translations[locale] ??= {})[field] = value.trim();
      count++;
    }
  }
  return count;
}
