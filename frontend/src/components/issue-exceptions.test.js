// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import {
  analysisCards,
  analysisDialogs,
} from "./analysis-results.templates.js";
import { problemFromCard } from "./analysis-problem-actions.js";
import {
  openCardDeletion,
  prepareCardDeletion,
} from "./analysis-card-deletion.js";
import { setDuplicateUiSite } from "../services/feature-flags.js";
import * as exceptions from "./issue-exceptions.js";
import { bindException } from "./issue-exceptions.js";
import { t } from "../i18n/i18n.js";

vi.mock("../dialog-history.js", () => ({
  openOverlayDialog: (/** @type {HTMLDialogElement} */ dialog) =>
    dialog.showModal(),
}));

vi.mock(
  "@awesome.me/webawesome/dist/components/textarea/textarea.js",
  () => ({}),
);

it("shows Cancel only on the first deletion screen and restores it on close", () => {
  const host = document.createElement("div");
  host.innerHTML = analysisDialogs();
  const dialog = host.querySelector("#analysis-delete-dialog");
  /** @param {string} selector */
  const button = (selector) =>
    /** @type {HTMLButtonElement} */ (dialog.querySelector(selector));
  const cancel = button('button[type="submit"]');
  bindException(dialog, {}, { eligible: true, image: "about:blank" });
  const flag = button("[data-flag]");
  expect(cancel.hidden).toBe(false);
  flag.click();
  expect(cancel.hidden).toBe(true);
  expect(dialog.querySelector("h2").textContent).toBe(t("exceptions.flag"));
  expect(dialog.querySelector("[data-draw] p").textContent).toBe(
    t("exceptions.definition"),
  );
  const confirm = button("#analysis-delete-confirm");
  expect(confirm.disabled).toBe(true);
  expect(confirm.textContent).toBe(t("exceptions.save"));
  expect(confirm.classList.contains("analysis-dialog__button--ink")).toBe(true);
  expect(confirm.classList.contains("analysis-dialog__button--danger")).toBe(
    false,
  );
  const back = button("[data-exception-back]");
  expect(back.getAttribute("aria-label")).toBe(t("common.back"));
  expect(dialog.querySelector(".area-editor p").textContent).toBe(
    t("exceptions.draw"),
  );
  expect(dialog.querySelector(".exception-review-notice").textContent).toBe(
    t("exceptions.removeInfo"),
  );
  back.click();
  expect(dialog.querySelector(".exception-review-header")).toBeNull();
  expect(dialog.querySelector(".exception-review-notice")).toBeNull();
  expect(confirm.disabled).toBe(false);
  expect(confirm.textContent.trim()).toBe(t("common.delete"));
  expect(confirm.classList.contains("analysis-dialog__button--danger")).toBe(
    true,
  );
  expect(cancel.hidden).toBe(false);
  flag.click();
  dialog.dispatchEvent(new Event("close"));
  expect(confirm.classList.contains("analysis-dialog__button--danger")).toBe(
    true,
  );
  expect(cancel.hidden).toBe(false);
});

it("keeps one group action and restores its count after Back", () => {
  const host = document.createElement("div");
  host.innerHTML = analysisDialogs();
  const dialog = host.querySelector("#analysis-delete-dialog");
  const confirm = /** @type {HTMLButtonElement} */ (
    dialog.querySelector("#analysis-delete-confirm")
  );
  const targets = [
    { taskId: "root", status: "open" },
    { taskId: "other", status: "completed" },
  ];
  const problem = {
    scopeKind: "group",
    deletionTargets: targets,
    deletionMode: "",
  };
  confirm.textContent = t("analysis.deleteDialog.deleteAll", { count: 2 });
  bindException(dialog, problem, { eligible: true, image: "about:blank" });
  const flags = /** @type {NodeListOf<HTMLButtonElement>} */ (
    dialog.querySelectorAll("[data-flag]")
  );
  expect(flags).toHaveLength(1);
  flags[0].click();
  expect(dialog.querySelector("[data-summary]").textContent).toBe(
    t("exceptions.count", { count: 2, progress: 0, history: 1 }),
  );
  const back = /** @type {HTMLButtonElement} */ (
    dialog.querySelector("[data-exception-back]")
  );
  back.click();
  expect(confirm.textContent).toBe(
    t("analysis.deleteDialog.deleteAll", { count: 2 }),
  );
  expect(problem.deletionTargets).toHaveLength(2);
});

it("counts linked cards in the same tabs as Home", () => {
  const host = document.createElement("div");
  host.innerHTML = analysisDialogs();
  const dialog = host.querySelector("#analysis-delete-dialog");
  const filed = { status: "completed", completionMethod: "311_filed" };
  const deletionTargets = [
    { taskId: "expired", status: "open", createdAt: "2000-01-01T00:00:00Z" },
    {
      taskId: "pending",
      ...filed,
      appActionResults: [{ code: "create_311_ticket", status: "submitted" }],
    },
    {
      taskId: "done",
      ...filed,
      appActionResults: [{ code: "create_311_ticket", status: "Closed" }],
    },
    { taskId: "resolving", status: "resolving" },
    { taskId: "todo", status: "open" },
  ];
  bindException(
    dialog,
    { scopeKind: "group", deletionTargets },
    { eligible: true, image: "about:blank" },
  );
  const flags = /** @type {NodeListOf<HTMLButtonElement>} */ (
    dialog.querySelectorAll("[data-flag]")
  );
  expect(flags).toHaveLength(1);
  flags[0].click();
  expect(dialog.querySelector("[data-summary]").textContent).toBe(
    t("exceptions.count", { count: 5, progress: 2, history: 2 }),
  );
});

it("requires an explicit photo selection and allows switching between box and whole photo", () => {
  const host = document.createElement("div");
  host.innerHTML = analysisDialogs();
  const dialog = host.querySelector("#analysis-delete-dialog");
  const button = (/** @type {string} */ selector) =>
    /** @type {HTMLButtonElement} */ (dialog.querySelector(selector));
  bindException(dialog, {}, { eligible: true, image: "about:blank" });
  const confirm = button("#analysis-delete-confirm");
  const whole = button("[data-reset]");
  button("[data-flag]").click();
  expect(confirm.disabled).toBe(true);
  whole.click();
  expect(whole.getAttribute("aria-pressed")).toBe("true");
  expect(confirm.disabled).toBe(false);
  whole.click();
  expect(whole.getAttribute("aria-pressed")).toBe("false");
  expect(confirm.disabled).toBe(true);
  whole.click();
  expect(confirm.disabled).toBe(false);
  button("[data-select-area]").click();
  dialog
    .querySelector(".area-editor .exception-frame")
    .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
  expect(whole.getAttribute("aria-pressed")).toBe("true");
  button("[data-area-done]").click();
  expect(whole.getAttribute("aria-pressed")).toBe("false");
  expect(confirm.disabled).toBe(false);
  button("[data-exception-back]").click();
  button("[data-flag]").click();
  expect(confirm.disabled).toBe(false);
});

vi.mock("../services/api.js", () => ({ saveSiteException: vi.fn() }));

it("does not confirm or enable a reused dialog when an old save completes", async () => {
  const { saveSiteException } = await import("../services/api.js");
  let finish = () => {};
  vi.mocked(saveSiteException).mockImplementationOnce(
    (payload) =>
      new Promise((resolve) => {
        finish = () =>
          resolve({ exceptionId: payload.operationId, status: "active" });
      }),
  );
  const host = document.createElement("div");
  host.innerHTML = analysisDialogs();
  const dialog = /** @type {HTMLDialogElement} */ (
    host.querySelector("#analysis-delete-dialog")
  );
  dialog.open = true;
  bindException(dialog, {}, { eligible: true, image: "about:blank" });
  /** @param {string} selector */
  const button = (selector) =>
    /** @type {HTMLButtonElement} */ (dialog.querySelector(selector));
  button("[data-flag]").click();
  button("[data-reset]").click();
  const confirm = button("#analysis-delete-confirm");
  confirm.click();
  expect(saveSiteException).toHaveBeenCalledOnce();
  expect(dialog.dispatchEvent(new Event("cancel", { cancelable: true }))).toBe(
    false,
  );
  dialog.open = false;
  dialog.dispatchEvent(new Event("close"));
  dialog.open = true;
  confirm.disabled = true;
  const clicked = vi.fn();
  confirm.addEventListener("click", clicked);
  finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(clicked).not.toHaveBeenCalled();
  expect(confirm.disabled).toBe(true);
});

it("keeps individual marking and ordinary deletion when a combined group save is too large", () => {
  const host = document.createElement("div");
  host.innerHTML = analysisDialogs();
  const dialog = host.querySelector("#analysis-delete-dialog");
  bindException(
    dialog,
    { scopeKind: "group", canMarkGroup: false },
    { eligible: true, image: "about:blank" },
  );
  expect(dialog.querySelectorAll("[data-flag]")).toHaveLength(1);
  expect(dialog.querySelector("[data-flag]").textContent).toBe(
    t("exceptions.flag"),
  );
  expect(
    dialog
      .querySelector("#analysis-delete-confirm:not([hidden])")
      ?.textContent.trim(),
  ).toBe(t("common.delete"));
  /** @type {HTMLButtonElement} */ (
    dialog.querySelector("[data-flag]")
  ).click();
  expect(dialog.querySelector("[data-summary]").textContent).toBe(
    t("analysis.deleteDialog.selectedText"),
  );
});

function touchEditor() {
  const host = document.createElement("div");
  host.innerHTML = analysisDialogs();
  const dialog = host.querySelector("#analysis-delete-dialog");
  bindException(dialog, {}, { eligible: true, image: "about:blank" });
  /** @param {string} selector */
  const button = (selector) =>
    /** @type {HTMLButtonElement} */ (dialog.querySelector(selector));
  button("[data-flag]").click();
  button("[data-select-area]").click();
  const photo = /** @type {HTMLElement} */ (
    dialog.querySelector(".area-editor .exception-frame")
  );
  photo.getBoundingClientRect = () => new DOMRect(0, 0, 300, 300);
  photo.setPointerCapture = vi.fn();
  const marker = photo.querySelector("span");
  function touch(type = "pointerdown", x = 150, y = 150, target = photo) {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        isPrimary: true,
        pointerId: 1,
        pointerType: "touch",
        button: 0,
        clientX: x,
        clientY: y,
      }),
    );
  }
  const bounds = () =>
    [
      marker.style.left,
      marker.style.top,
      marker.style.width,
      marker.style.height,
    ].map((v) => Math.round(parseFloat(v)));
  return { photo, marker, touch, bounds, button, dialog };
}

it("places and moves a box immediately and restores the last selection on interruption", () => {
  const { touch, bounds } = touchEditor();
  expect(bounds()).toEqual([30, 30, 40, 40]);
  touch("pointerdown", 105, 110);
  touch("pointerup", 135, 80);
  expect(bounds()).toEqual([40, 20, 40, 40]);
  for (const event of ["pointercancel", "lostpointercapture"]) {
    touch("pointerdown", 10, 290);
    expect(bounds()).toEqual([0, 60, 40, 40]);
    touch(event);
    expect(bounds()).toEqual([40, 20, 40, 40]);
  }
});

it("draws in reverse and resizes from all four enlarged corner targets without jumping", () => {
  const { touch, bounds, button } = touchEditor();
  touch("pointerdown", 270, 270);
  touch("pointerup", 60, 60);
  expect(bounds()).toEqual([20, 20, 70, 70]);
  button("[data-area-clear]").click();
  expect(bounds()).toEqual([30, 30, 40, 40]);
  for (const x of [75, 225])
    for (const y of [75, 225]) {
      touch("pointerdown", x, y);
      touch("pointerup", x + 15, y + 15);
      expect(bounds()).toEqual([
        x === 75 ? 35 : 30,
        y === 75 ? 35 : 30,
        x === 75 ? 35 : 45,
        y === 75 ? 35 : 45,
      ]);
      touch("pointerdown", x + 15, y + 15);
      touch("pointerup", x, y);
      expect(bounds()).toEqual([30, 30, 40, 40]);
    }
});

it("opens with a default rectangle and confirms only unsaved changes on Back", () => {
  const { touch, button, dialog, bounds } = touchEditor();
  const save = button("#analysis-delete-confirm");
  const done = button("[data-area-done]");
  const back = button("[data-area-back]");
  const prompt = dialog.querySelector("[data-area-discard-dialog]");
  expect(done.disabled).toBe(false);
  expect(save.disabled).toBe(true);
  expect(bounds()).toEqual([30, 30, 40, 40]);
  back.click();
  expect(prompt.hasAttribute("open")).toBe(false);
  expect(save.disabled).toBe(true);
  button("[data-select-area]").click();
  touch("pointerdown", 110, 145);
  touch("pointerup", 140, 145);
  back.click();
  expect(prompt.hasAttribute("open")).toBe(true);
  button("[data-area-keep]").click();
  expect(bounds()).toEqual([40, 30, 40, 40]);
  done.click();
  expect(save.disabled).toBe(false);
  button("[data-select-area]").click();
  button("[data-area-clear]").click();
  expect(bounds()).toEqual([30, 30, 40, 40]);
  dialog
    .querySelector(".area-editor")
    .dispatchEvent(new Event("cancel", { cancelable: true }));
  expect(prompt.hasAttribute("open")).toBe(true);
  button("[data-area-discard]").click();
  button("[data-select-area]").click();
  expect(bounds()).toEqual([40, 30, 40, 40]);
});

it("clears either selection from the form without losing the note", () => {
  const { button, dialog } = touchEditor();
  const clear = button("[data-clear-region]"),
    whole = button("[data-reset]"),
    save = button("#analysis-delete-confirm");
  const note = dialog.querySelector("wa-textarea");
  note.value = "Mural";
  expect(clear.disabled).toBe(true);
  button("[data-area-done]").click();
  expect(save.disabled).toBe(false);
  clear.click();
  expect(save.disabled).toBe(true);
  whole.click();
  expect(save.disabled).toBe(false);
  clear.click();
  expect(whole.getAttribute("aria-pressed")).toBe("false");
  expect(save.disabled).toBe(true);
  expect(note.value).toBe("Mural");
});

it.each([
  ["photo", "Litter", 0],
  ["text", "Graffiti", 0],
  ["photo", "Graffiti", 1],
])(
  "checks eligibility for %s evidence with %s only when applicable",
  async (kind, category, calls) => {
    const preview = vi
      .spyOn(exceptions, "previewException")
      .mockResolvedValue(null);
    setDuplicateUiSite({ featureFlags: { issueExceptions: true } });
    try {
      const host = document.createElement("div");
      const cards = analysisCards(
        {
          kind,
          analysis: {
            status: "analyzed",
            conditions: [
              { category, conditionId: "c", needsAnswer: { options: [] } },
            ],
            tasks: [],
          },
        },
        "check",
      );
      host.innerHTML = cards.join("") + analysisDialogs();
      const problem = problemFromCard(host.querySelector(".analysis-card"));
      Object.assign(host, { _activeProblem: problem });
      await prepareCardDeletion(host, problem);
      expect(preview).toHaveBeenCalledTimes(calls);
      expect(host.querySelector("#analysis-delete-copy").textContent).toBe("");
    } finally {
      preview.mockRestore();
      setDuplicateUiSite(null);
    }
  },
);

it.each([true, false])(
  "waits for the graffiti preview before revealing actions (eligible %s)",
  async (eligible) => {
    const preview = vi
      .spyOn(exceptions, "previewException")
      .mockImplementation(async () => {
        expect(dialog.getAttribute("aria-busy")).toBe("true");
        return { eligible, image: "about:blank", site: "fixture" };
      });
    const host = document.createElement("div");
    host.innerHTML = analysisDialogs();
    const dialog = host.querySelector("dialog");
    const problem = { graffitiPhoto: true };
    Object.assign(host, { _activeProblem: problem });
    setDuplicateUiSite({ featureFlags: { issueExceptions: true } });
    try {
      openCardDeletion(host, problem, dialog);
      expect(dialog.open).toBe(true);
      expect(dialog.getAttribute("aria-busy")).toBe("true");
      await vi.waitFor(() =>
        expect(dialog.hasAttribute("aria-busy")).toBe(false),
      );
      expect(preview).toHaveBeenCalledOnce();
      expect(Boolean(dialog.querySelector("[data-flag]"))).toBe(eligible);
    } finally {
      dialog.close();
      preview.mockRestore();
      setDuplicateUiSite(null);
    }
  },
);
