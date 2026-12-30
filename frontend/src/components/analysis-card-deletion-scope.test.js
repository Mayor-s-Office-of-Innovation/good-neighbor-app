import { afterEach, beforeEach, expect, it, vi } from "vitest";
const api = vi.hoisted(() => ({ getTaskDeletionScope: vi.fn() }));
vi.mock("../services/api.js", () => api);
import { prepareCardDeletion } from "./analysis-card-deletion.js";
import { t } from "../i18n/i18n.js";

beforeEach(() => {
  api.getTaskDeletionScope.mockReset();
  vi.stubGlobal("document", {
    createElement: () => ({
      dataset: {},
      addEventListener(name, handler) {
        this[name] = handler;
      },
    }),
  });
});
afterEach(() => vi.unstubAllGlobals());

function fixture(problem) {
  let fallback;
  const button = {
    disabled: false,
    textContent: "",
    before: (node) => {
      fallback = node;
      node.remove = () => {
        fallback = undefined;
      };
    },
  };
  const copy = { textContent: "", setAttribute: vi.fn() };
  const host = /** @type {any} */ ({
    _activeProblem: problem,
    querySelector: (id) =>
      id === "#analysis-delete-confirm"
        ? button
        : id === "#analysis-delete-copy"
          ? copy
          : fallback,
  });
  return { host, button, copy, fallback: () => fallback };
}
it("omits body copy for ordinary question deletion", async () => {
  const problem = {};
  const { host, copy } = fixture(problem);
  await prepareCardDeletion(host, problem);
  expect(copy.textContent).toBe("");
});
it.each(["single", "duplicate", "group"])(
  "confirms the server's %s scope",
  async (kind) => {
    const problem = { taskId: "root" };
    const { host, button, copy } = fixture(problem);
    const targets = [{ taskId: "root" }];
    if (kind === "group") targets.push({ taskId: "child" });
    let finish = (result) => {
      void result;
    };
    api.getTaskDeletionScope.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const loading = prepareCardDeletion(host, problem);
    expect(button.disabled).toBe(true);
    await Promise.resolve();
    finish({ deletion: { kind, targets } });
    await loading;
    expect(button.disabled).toBe(false);
    expect(copy.textContent).toBe(
      kind === "single" ? "" : t(`analysis.deleteDialog.${kind}`, { count: 2 }),
    );
    expect(button["textContent"]).toBe(
      kind === "group"
        ? t("analysis.deleteDialog.deleteAll", { count: 2 })
        : t("common.delete"),
    );
    expect(api.getTaskDeletionScope).toHaveBeenCalledTimes(1);
    expect(problem["deletionTargets"]).toEqual(targets);
  },
);
it("keeps confirmation disabled after a scope lookup failure", async () => {
  const problem = { taskId: "root" };
  const { host, button, copy } = fixture(problem);
  api.getTaskDeletionScope.mockRejectedValueOnce(new Error("offline"));
  await prepareCardDeletion(host, problem);
  expect(button.disabled).toBe(true);
  expect(copy.textContent).toBe(t("analysis.deleteDialog.loadError"));
});
it("ignores a late result for a previously selected card", async () => {
  const problem = { taskId: "root" };
  const { host, button } = fixture(problem);
  let finish = (result) => {
    void result;
  };
  api.getTaskDeletionScope.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const loading = prepareCardDeletion(host, problem);
  host._activeProblem = { taskId: "other" };
  finish({ deletion: { kind: "single", targets: [{ taskId: "root" }] } });
  await loading;
  expect(button.disabled).toBe(true);
  expect(problem["deletionTargets"]).toBeUndefined();
});

it.each(["matching_pending", "matching_unavailable"])(
  "offers only the verified card for %s",
  async (code) => {
    const problem = { taskId: "root" };
    const { host, button, copy, fallback } = fixture(problem);
    const targets = [{ taskId: "root" }];
    api.getTaskDeletionScope
      .mockRejectedValueOnce({ body: { code } })
      .mockResolvedValueOnce({ deletion: { kind: "single", targets } });
    await prepareCardDeletion(host, problem);
    expect(api.getTaskDeletionScope).toHaveBeenLastCalledWith("root", true);
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe(t("analysis.deleteDialog.selectedDelete"));
    expect(copy.textContent).toBe(
      t("analysis.deleteDialog.matchingUnavailable"),
    );
    expect(fallback()).toBeUndefined();
    expect(problem).toMatchObject({
      deletionMode: "selected",
      deletionTargets: targets,
    });
  },
);

it.each([
  { targets: [{ taskId: "root" }, { taskId: "child" }] },
  { targets: [{ taskId: "other" }] },
])(
  "rejects a selected-card response that names a group or another card",
  async ({ targets }) => {
    const problem = { taskId: "root" };
    const { host, button, fallback } = fixture(problem);
    api.getTaskDeletionScope
      .mockRejectedValueOnce({ body: { code: "matching_pending" } })
      .mockResolvedValueOnce({
        deletion: { kind: "group", targets },
      });
    await prepareCardDeletion(host, problem);
    expect(button.disabled).toBe(true);
    expect(fallback()).toBeUndefined();
    expect(problem["deletionTargets"]).toBeUndefined();
  },
);
