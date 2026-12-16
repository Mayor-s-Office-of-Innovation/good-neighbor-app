import { expect, test, vi } from "vitest";
import "./policy-editor.js";

test.each([
  ["phone", "555-0100", "", "555-0100"],
  ["phone", "555-0100", "555-0101", "555-0101"],
  ["site", "", "555-0101", ""],
  ["ticket", "", "555-0101", ""],
])(
  "%s rule with phone '%s' applies preset phone '%s' correctly",
  (actionType, phone, presetPhone, expected) => {
    const editor = document.createElement("policy-editor");
    const rule = { id: "example", actionType, agency: "Original", phone };
    editor.mode = "draft";
    editor.ruleId = rule.id;
    editor.document = { rules: [rule] };
    editor.referenceRules = [{ agency: "DPW", phone: presetPhone }];
    editor.refreshFieldTranslations = vi.fn();
    editor.scheduleAutosave = vi.fn();
    editor.innerHTML = '<input data-path="rules/0/agency">';
    const phoneInput = document.createElement("input");
    if (actionType === "phone") {
      phoneInput.dataset.path = "rules/0/phone";
      phoneInput.value = phone;
      editor.append(phoneInput);
    }

    editor.change({
      target: { id: "policy-agency-preset", value: "0", dataset: {} },
    });

    expect(editor.scheduleAutosave).toHaveBeenCalledOnce();
    expect(rule).toMatchObject({ agency: "DPW", phone: expected });
    if (actionType === "phone") expect(phoneInput.value).toBe(expected);
  },
);
