// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { analysisDialogs } from "./analysis-results.templates.js";
import { bindException } from "./issue-exceptions.js";
import { t } from "../i18n/i18n.js";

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
  expect(dialog.querySelectorAll("[data-draw] p")).toHaveLength(2);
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

it("keeps group review separate from selected-only deletion after Back", () => {
  const host = document.createElement("div");
  host.innerHTML = analysisDialogs();
  const dialog = host.querySelector("#analysis-delete-dialog");
  const confirm = /** @type {HTMLButtonElement} */ (
    dialog.querySelector("#analysis-delete-confirm")
  );
  const selected = document.createElement("button");
  selected.dataset.deleteSelected = "";
  confirm.before(selected);
  const targets = [
    { taskId: "root", status: "open" },
    { taskId: "other", status: "completed" },
  ];
  const problem = {
    scopeKind: "group",
    deletionTargets: targets,
    deletionMode: "",
  };
  bindException(dialog, problem, { eligible: true, image: "about:blank" });
  problem.deletionTargets = targets.slice(0, 1);
  problem.deletionMode = "selected";
  selected.remove();
  confirm.textContent = t("analysis.deleteDialog.selectedDelete");
  const flags = /** @type {NodeListOf<HTMLButtonElement>} */ (
    dialog.querySelectorAll("[data-flag]")
  );
  flags[1].click();
  expect(dialog.querySelector("[data-summary]").textContent).toBe(
    t("exceptions.count", { count: 2, progress: 0, history: 1 }),
  );
  const back = /** @type {HTMLButtonElement} */ (
    dialog.querySelector("[data-exception-back]")
  );
  back.click();
  expect(confirm.textContent).toBe(t("analysis.deleteDialog.selectedDelete"));
  expect(problem.deletionTargets).toHaveLength(1);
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
  flags[1].click();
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
  dialog
    .querySelector(".exception-frame")
    .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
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
    dialog.querySelector("#analysis-delete-confirm:not([hidden])")?.textContent,
  ).toBe(t("exceptions.group"));
});
