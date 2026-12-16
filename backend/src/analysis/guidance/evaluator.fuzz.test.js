import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { many, one, whole } from "../../test-support/fuzz.js";
import { actionsEscalationsV4Catalog } from "./actions-escalations-v4.js";
import { activeCatalog } from "./catalog-registry.js";
import { evaluateCondition } from "./evaluator.js";
import { timeRangeContains } from "./rule-catalog.js";

/** @typedef {import("../../test-support/fuzz.js").Random} Random */

// Both are Sunday at Pacific midnight. Use weeks with a constant offset so
// the expected weekday and minute are independent of the evaluator's clock.
const weeks = [Date.UTC(2026, 0, 4, 8), Date.UTC(2026, 6, 5, 7)];

// The historical fixture has different categories, aliases and question keys.
for (const catalog of [activeCatalog(), actionsEscalationsV4Catalog]) {
  describe(catalog.policyVersion, () => {
    const { aliases, policyVersion } = catalog;
    const rules = catalog.rules.filter((rule) => rule.severity.max > 0);
    const keys = [
      ...new Set(
        rules.flatMap((rule) => rule.requiredQuestions.map((q) => q.key)),
      ),
    ];

    const scenario = (
      /** @type {Random} */ random,
      rule = one(random, rules),
    ) => {
      const { category, severity, validTimeRange } = rule;
      const min = Math.max(1, severity.min);
      const { max } = severity;
      const minutes = [1439, 0, 1, whole(random, 1440)];
      if (validTimeRange.kind === "daily") {
        const { startMinute, endMinute } = validTimeRange;
        for (const edge of [startMinute, endMinute]) {
          minutes.push((edge + 1439) % 1440, edge, (edge + 1) % 1440);
        }
      }
      const weekday = whole(random, 7);
      const minute = one(random, minutes);
      const instant = one(random, weeks) + (weekday * 1440 + minute) * 60_000;
      return {
        policyVersion,
        condition: {
          category,
          severity: one(random, [min, max, min + whole(random, max - min + 1)]),
        },
        weekday,
        minute,
        reportedAt: new Date(instant).toISOString(),
        answers: Object.fromEntries(keys.map((key) => [key, random() < 0.5])),
      };
    };

    it("reaches the same outcome with answers upfront or one question at a time", () => {
      many(scenario, ({ condition, answers, reportedAt, weekday, minute }) => {
        const input = { catalog, condition, reportedAt };
        const upfront = evaluateCondition({ ...input, answers });
        assert.equal(upfront.kind, "outcome");
        assert.equal(upfront.rule.policyVersion, policyVersion);
        assert.equal(upfront.rule.category, condition.category);
        const { min, max } = upfront.rule.severity;
        assert(condition.severity >= min && condition.severity <= max);
        assert(timeRangeContains(upfront.rule.validTimeRange, minute, weekday));

        /** @type {Record<string, boolean>} */
        const partial = {};
        let result = evaluateCondition(input);
        for (let step = 0; result.kind === "needs_answer"; step++) {
          const { key } = result.question;
          assert(Object.hasOwn(answers, key), `Unknown question: ${key}`);
          assert(!Object.hasOwn(partial, key), `Repeated question: ${key}`);
          assert(step < keys.length, "Exceeded the catalog's question count");
          partial[key] = answers[key];
          result = evaluateCondition({ ...input, answers: partial });
        }
        assert.deepEqual(result, upfront);
      });
    });

    it.skipIf(!aliases.length)(
      "gives aliases the same initial response and final decision as the canonical category",
      () => {
        many(
          (random) => {
            const { analyzerCategory, canonicalCategory } = one(
              random,
              aliases,
            );
            const candidates = rules.filter(
              (rule) => rule.category === canonicalCategory,
            );
            assert(candidates.length, `Missing category: ${canonicalCategory}`);
            return {
              ...scenario(random, one(random, candidates)),
              analyzerCategory,
            };
          },
          ({ condition, analyzerCategory, answers, reportedAt }) => {
            const alias = { ...condition, category: analyzerCategory };
            for (const supplied of [{}, answers]) {
              const input = { catalog, reportedAt, answers: supplied };
              assert.deepEqual(
                evaluateCondition({ ...input, condition: alias }),
                evaluateCondition({ ...input, condition }),
              );
            }
          },
        );
      },
    );

    it("returns no guidance at zero severity before resolving the category", () => {
      const labels = [
        ...rules.map((rule) => rule.category),
        ...aliases.map((alias) => alias.analyzerCategory),
      ];
      many(
        (random) => ({ policyVersion, category: one(random, labels) }),
        ({ category }) => {
          const condition = { category, severity: 0 };
          assert.deepEqual(evaluateCondition({ catalog, condition }), {
            kind: "no_guidance",
            reason: "severity_zero",
            category,
          });
        },
      );
    });

    it("sends unknown positive-severity categories to manual review", () => {
      many(
        (random) => ({
          policyVersion,
          category: `unlisted-${whole(random, 1_000_000)}`,
          severity: 1 + whole(random, 5),
        }),
        ({ category, severity }) => {
          const condition = { category, severity };
          assert.deepEqual(evaluateCondition({ catalog, condition }), {
            kind: "manual_review",
            reason: "unresolved_category",
            category,
          });
        },
      );
    });
  });
}
