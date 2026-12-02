import { test } from "vitest";
import assert from "node:assert/strict";
import {
  PolicyEditStack,
  newCategory,
  newRule,
  setPolicyField,
  policyTranslationFields,
  invalidatePolicyTranslations,
  removePolicyCategory,
  removePolicyRules,
} from "./policy-editor-model.js";

test("stack cancellation restores shared data and the previous draft state", () => {
  const d = {
    categories: [newCategory()],
    rules: [],
    questions: [{ id: "q", prompt: "Original" }],
    translations: { es: { key: "Original translation" } },
  };
  const stack = new PolicyEditStack();
  stack.push({ kind: "rules", categoryId: d.categories[0].id, ruleId: "" });
  stack.begin(d, true, {
    kind: "rule",
    categoryId: d.categories[0].id,
    ruleId: "example",
  });
  d.questions[0].prompt = "Changed";
  d.translations.es = {};
  assert.equal(stack.changed(d), true);
  const result = stack.cancel();
  assert.equal(result.document.questions[0].prompt, "Original");
  assert.equal(result.document.translations.es.key, "Original translation");
  assert.equal(result.dirty, true);
  assert.equal(stack.current.kind, "rules");
});
test("successful save pops only the editor and clears its cancellation snapshot", () => {
  const stack = new PolicyEditStack();
  stack.begin({ categories: [] }, false, {
    kind: "category",
    categoryId: "new",
    ruleId: "",
  });
  stack.saved();
  assert.equal(stack.editing, false);
  assert.equal(stack.current.kind, "categories");
});

test("editor references survive renaming and are generated independently", () => {
  const c = newCategory(),
    r = newRule(c.id);
  const d = { categories: [c], rules: [r] };
  setPolicyField(d, "categories/0/name", "New synthetic name");
  assert.equal(r.categoryId, c.id);
  assert.equal(c.name, "New synthetic name");
  assert.notEqual(c.id, newCategory().id);
});
test("editor paths cannot mutate object prototypes", () => {
  const d = { categories: [] };
  setPolicyField(d, "__proto__/policyInjected", true);
  assert.equal({}.policyInjected, undefined);
});
test("translation fields use stable IDs and clear changed source text in every language", () => {
  const c = newCategory(),
    r = newRule(c.id),
    d = {
      categories: [c],
      rules: [r],
      questions: [],
      translations: { es: { [`rule.${r.id}.label`]: "Synthetic translation" } },
    };
  assert.equal(policyTranslationFields(d, c.id, r.id).length, 5);
  invalidatePolicyTranslations(d, `rule.${r.id}.label`);
  assert.deepEqual(d.translations.es, {});
});

test("deleting a rule removes its overrides and translations without affecting other rules", () => {
  const deleted = { ...newRule("category-a"), id: "rule" };
  const survivor = {
    ...newRule("category-a"),
    id: "rule-two",
    overrides: [deleted.id, "other-rule"],
  };
  const other = { ...newRule("category-a"), id: "other-rule" };
  const document = {
    rules: [deleted, survivor, other],
    translations: {
      es: {
        "rule.rule.label": "Deleted label",
        "rule.rule-two.label": "Retained label",
      },
      fil: { "rule.rule.guidance": "Deleted guidance" },
    },
  };

  removePolicyRules(document, [deleted.id]);

  assert.deepEqual(
    document.rules.map(({ id }) => id),
    [survivor.id, other.id],
  );
  assert.deepEqual(survivor.overrides, [other.id]);
  assert.deepEqual(document.translations, {
    es: { "rule.rule-two.label": "Retained label" },
    fil: {},
  });
});

test("deleting a category prunes all of its rules through the same cleanup", () => {
  const deleted = { ...newCategory(), id: "category-a" };
  const retained = { ...newCategory(), id: "category-b" };
  const first = { ...newRule(deleted.id), id: "first" };
  const second = { ...newRule(deleted.id), id: "second" };
  const survivor = {
    ...newRule(retained.id),
    id: "survivor",
    overrides: [first.id, second.id],
  };
  const document = {
    categories: [deleted, retained],
    rules: [first, second, survivor],
    translations: {
      es: {
        "category.category-a.name": "Deleted category",
        "rule.first.button": "Deleted button",
        "rule.second.agency": "Deleted agency",
        "category.category-b.name": "Retained category",
      },
    },
  };

  removePolicyCategory(document, deleted.id);

  assert.deepEqual(document.categories, [retained]);
  assert.deepEqual(document.rules, [survivor]);
  assert.deepEqual(survivor.overrides, []);
  assert.deepEqual(document.translations.es, {
    "category.category-b.name": "Retained category",
  });
});
