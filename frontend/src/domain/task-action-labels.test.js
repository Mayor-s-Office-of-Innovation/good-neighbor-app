import { expect, it } from "vitest";
import { setLocale } from "../i18n/i18n.js";
import { taskActionLabel } from "./task-action-labels.js";
import { ACTIONS_ESCALATIONS_V5_ROWS } from "../../../backend/src/analysis/guidance/actions-escalations-v5.rows.js";
import { ACTIONS_ESCALATIONS_V6_ROWS } from "../../../backend/src/analysis/guidance/actions-escalations-v6.rows.js";
it("uses the v6 snapshot for every new rule, including reused fire IDs", () => {
  for (const row of ACTIONS_ESCALATIONS_V6_ROWS) {
    expect(
      taskActionLabel({
        policyVersion: "actions-escalations-v6",
        ruleId: row[2],
        buttons: [row[12]],
      }),
    ).toBe(row[12]);
  }
  expect(
    taskActionLabel({
      policyVersion: "actions-escalations-v5",
      ruleId: "FIRE-2",
      buttons: ["Call 911"],
    }),
  ).toBe("Call 911");
  expect(
    taskActionLabel({
      policyVersion: "actions-escalations-v6",
      ruleId: "FIRE-2",
      buttons: ["File 311 ticket"],
    }),
  ).toBe("File 311 ticket");
});
it("keeps existing-task display labels aligned with the legacy rubric", () => {
  for (const row of ACTIONS_ESCALATIONS_V5_ROWS) {
    expect(taskActionLabel({ ruleId: row[2], buttons: ["old label"] })).toBe(
      row[12],
    );
  }
});
it("preserves labels for unknown historical rules", () => {
  expect(
    taskActionLabel({ ruleId: "older-rule", buttons: ["Historical action"] }),
  ).toBe("Historical action");
});

it.each([
  "actions-escalations-v8",
  "actions-escalations-v9",
  "actions-escalations-v10",
  "actions-escalations-v11",
])("uses %s labels without the legacy phone-number suffix", (policyVersion) => {
  expect(
    taskActionLabel({
      policyVersion,
      ruleId: "THREAT-1",
      buttons: ["Call SFPD"],
    }),
  ).toBe("Call SFPD");
});

it("uses an edited action label even on an older policy task", () => {
  expect(
    taskActionLabel({
      policyVersion: "actions-escalations-v5",
      ruleId: "LITTER-1",
      actionOverride: { ruleId: "GRAFFITI-2" },
      buttons: ["File 311 ticket"],
    }),
  ).toBe("File 311 ticket");
});

it("uses release text when a published rule reuses a legacy rule ID", async () => {
  const task = {
    policyVersion: "policy-bf37625e-a5e0-45f3-a342-0bedc321f86a",
    ruleId: "LITTER-1",
    buttons: ["Request help"],
    policyTranslations: { es: { button: "Solicitar ayuda" } },
  };
  expect(taskActionLabel(task)).toBe("Request help");
  await setLocale("es");
  try {
    expect(taskActionLabel(task)).toBe("Solicitar ayuda");
  } finally {
    await setLocale("en");
  }
});
