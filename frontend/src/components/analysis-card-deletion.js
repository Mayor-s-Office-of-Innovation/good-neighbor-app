import { openOverlayDialog } from "../dialog-history.js";
import { exceptionsEnabled } from "../services/feature-flags.js";
import { getTaskDeletionScope } from "../services/api.js";
import { stageDeletion } from "../state/pending-deletions.js";
import { showToast } from "../state/toasts.js";
import { t } from "../i18n/i18n.js";

/** Hosts whose card DOM must survive session notifications during deletion. */
const deletingHosts = new Set();

/** @param {HTMLElement} host */
export function isDeletingAnalysisCard(host) {
  // A parent render also destroys cards owned by an embedded capture view.
  return [...deletingHosts].some(
    (owner) => owner === host || host.contains(owner),
  );
}

/**
 * Hide the card while an app-lifetime toast offers a cancellable deletion.
 * @param {HTMLElement} host
 * @param {import("../state/pending-deletions.js").DeletedProblem} problem
 * @param {() => Promise<unknown> | void} commit
 * @param {() => Promise<unknown> | void} render
 * @param {{focusUndo?: boolean, address?: string}} [options]
 */
export async function deleteAnalysisCard(
  host,
  problem,
  commit,
  render,
  { focusUndo = false, address = "" } = {},
) {
  const cards = [...host.querySelectorAll(".analysis-card")];
  const index = cards.findIndex(
    (card) =>
      card.getAttribute("data-condition-id") === problem.conditionId &&
      card.getAttribute("data-artifact-id") === problem.artifactId,
  );
  const card = /** @type {HTMLElement | undefined} */ (cards[index]);
  deletingHosts.add(host);
  let pending;
  let reference = problem.reference;
  try {
    reference =
      problem.reference ||
      card
        ?.querySelector(".analysis-card__meta")
        ?.textContent?.trim()
        .replace(metaLabelPrefix(), "");
    pending = stageDeletion({ ...problem, reference }, commit);
    if (!pending) return;
    const dialog = /** @type {HTMLDialogElement | null} */ (
      host.querySelector("#analysis-delete-dialog")
    );
    dialog?.close();
    if (card?.isConnected) await collapseCard(card);
  } finally {
    deletingHosts.delete(host);
    if (host.isConnected && pending) {
      try {
        await render();
      } catch (error) {
        console.error("refresh after analysis deletion failed", error);
      }
      if (host.isConnected) {
        host.dispatchEvent(
          new CustomEvent("analysiscarddeleted", { bubbles: true }),
        );
        const remaining = host.querySelectorAll(".analysis-card");
        const next =
          remaining[Math.min(Math.max(index, 0), remaining.length - 1)];
        const target = /** @type {HTMLElement | null} */ (
          next?.querySelector("button") || host.querySelector("h2, h1")
        );
        if (target) {
          if (!target.matches("button")) target.setAttribute("tabindex", "-1");
          target.focus({ preventScroll: true });
        }
      }
    }
    if (pending && problem.exceptionSaved) {
      await pending.save();
      showToast({ title: t("exceptions.saved"), message: "", tone: "success" });
    } else if (pending) {
      showToast({
        title: t("card.deleteToast.title"),
        message: deletionSummary(problem.title, address),
        icon: "circle-check",
        tone: "success",
        focusAction: focusUndo,
        action: {
          label: t("common.undo"),
          run: () => pending.undo(),
        },
        onDismiss: () => {
          void pending.save();
        },
      });
    }
  }
}

/**
 * Strips the card's "NEW" / "NEEDS ACTION" meta prefix (and its separator) so
 * only the reference remains, in whatever language the card was rendered.
 * @returns {RegExp}
 */
function metaLabelPrefix() {
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const labels = [t("card.meta.new"), t("card.meta.needsAction")].map(escape);
  return new RegExp(`^(${labels.join("|")})\\s*•?\\s*`);
}

/** @param {string | undefined} label @param {string} address */
function deletionSummary(label, address) {
  const friendlyLabel = label || t("card.deleteToast.issueFallback");
  const firstAddressLine = address.split(/[\n,]/, 1)[0].trim();
  return firstAddressLine
    ? t("card.deleteToast.messageAt", {
        label: friendlyLabel,
        address: firstAddressLine,
      })
    : friendlyLabel;
}

/** @param {HTMLElement} card */
export function collapseCard(card) {
  // CSS owns intrinsic sizing, spacing, timing, and reduced motion. The inner
  // clip keeps the card's contents stationary as its grid row closes.
  const shell = document.createElement("div");
  const clip = document.createElement("div");
  shell.className = "analysis-card--deleting";
  clip.className = "analysis-card__deletion-clip";
  card.before(shell);
  shell.append(clip);
  clip.append(card);
  card.inert = true;
  // Observe CSS animations only; cancellation (including navigation) also
  // completes cleanup. With animation disabled, the empty list settles at once.
  return Promise.allSettled(
    shell.getAnimations().map((animation) => animation.finished),
  ).then(() => shell.remove());
}

/** System Back must respect the same in-flight save guard as Escape.
 * @param {HTMLElement} host @param {any} problem @param {HTMLDialogElement} dialog
 */
export function openCardDeletion(host, problem, dialog) {
  // A reused dialog must never reveal the ordinary actions before the
  // graffiti preview and linked-card scope have both settled.
  const needsPreview = problem.graffitiPhoto && exceptionsEnabled();
  dialog.removeAttribute("aria-busy");
  if (needsPreview) dialog.setAttribute("aria-busy", "true");
  void prepareCardDeletion(host, problem, needsPreview).finally(() => {
    if (host["_activeProblem"] === problem) dialog.removeAttribute("aria-busy");
  });
  openOverlayDialog(dialog, "analysis-delete", () => {
    if (dialog.dispatchEvent(new Event("cancel", { cancelable: true })))
      dialog.close();
  });
}

/**
 * Resolve the server-owned deletion scope before enabling confirmation.
 * @param {HTMLElement} host
 * @param {any} problem
 * @param {boolean} [needsPreview]
 */
export async function prepareCardDeletion(
  host,
  problem,
  needsPreview = problem.graffitiPhoto && exceptionsEnabled(),
) {
  const button = /** @type {HTMLButtonElement | null} */ (
    host.querySelector("#analysis-delete-confirm")
  );
  const copy = host.querySelector("#analysis-delete-copy");
  copy?.setAttribute("aria-live", "polite");
  host.querySelector("[data-delete-selected]")?.remove();
  delete problem.scopeKind;
  delete problem.canMarkGroup;
  delete problem.groupVersion;
  delete problem.deletionMode;
  delete problem.deletionTargets;
  if (button) {
    button.hidden = false;
    button.disabled = true;
    button.textContent = t("common.delete");
  }
  if (copy) copy.textContent = t("analysis.deleteDialog.loading");
  const dialog = button?.closest?.("dialog");
  dialog?.querySelector("[data-exception-editor]")?.remove();
  const preview =
    dialog && needsPreview
      ? import("./issue-exceptions.js")
          .then((m) => m.previewException(problem))
          .catch(() => null)
      : null;
  try {
    const deletion = problem.taskId
      ? await resolveDeletion(problem.taskId)
      : null;
    if (host["_activeProblem"] !== problem) return;
    if (deletion?.selectedOnly) problem.deletionMode = "selected";
    problem.deletionTargets = deletion?.targets;
    problem.scopeKind = deletion?.kind;
    problem.canMarkGroup = deletion?.canMarkGroup;
    problem.groupVersion = deletion?.groupVersion;
    const count = deletion?.targets.length;
    if (copy) {
      copy.textContent = deletion?.selectedOnly
        ? t("analysis.deleteDialog.matchingUnavailable")
        : deletion?.kind === "group" || deletion?.kind === "duplicate"
          ? t(`analysis.deleteDialog.${deletion.kind}`, { count })
          : "";
    }
    if (button) {
      if (deletion?.selectedOnly)
        button.textContent = t("analysis.deleteDialog.selectedDelete");
      else if (deletion?.kind === "group")
        button.textContent = t("analysis.deleteDialog.deleteAll", { count });
      button.disabled = false;
    }
  } catch (error) {
    if (host["_activeProblem"] !== problem) return;
    const code = error?.body?.code;
    const key =
      {
        group_changed: "groupChanged",
        group_too_large: "groupTooLarge",
      }[code] || "loadError";
    if (copy) copy.textContent = t(`analysis.deleteDialog.${key}`);
    if (code === "already_deleted" || error?.status === 404) {
      if (button) button.hidden = true;
      host.querySelector("[data-delete-selected]")?.remove();
      if (copy) copy.textContent = t("analysis.deleteDialog.alreadyDeleted");
      const refresh = document.createElement("button");
      refresh.type = "button";
      refresh.className =
        "btn-outline analysis-dialog__button analysis-dialog__button--outline";
      refresh.dataset.deleteSelected = "";
      refresh.textContent = t("analysis.deleteDialog.refresh");
      refresh.addEventListener("click", () => window.location.reload());
      button?.before(refresh);
    }
  } finally {
    if (preview && dialog && button && copy) {
      const result = await preview;
      if (
        result &&
        !button.hidden &&
        host["_activeProblem"] === problem &&
        dialog.open &&
        !button.disabled
      ) {
        const { bindException } = await import("./issue-exceptions.js");
        if (host["_activeProblem"] === problem && dialog.open)
          bindException(dialog, problem, result);
      }
    }
  }
}

/** Only unavailable matching permits an independently verified single-card deletion.
 * @param {string} taskId
 */
async function resolveDeletion(taskId) {
  try {
    const { deletion } = await getTaskDeletionScope(taskId);
    const targets = deletion?.targets;
    if (
      !targets?.some((target) => target.taskId === taskId) ||
      (deletion.kind === "group" ? targets.length < 2 : targets.length !== 1)
    )
      throw new Error("Invalid deletion scope");
    return { ...deletion, selectedOnly: false };
  } catch (error) {
    if (
      !["matching_pending", "matching_unavailable"].includes(error?.body?.code)
    )
      throw error;
    const { deletion } = await getTaskDeletionScope(taskId, true);
    if (
      deletion?.targets?.length !== 1 ||
      deletion.targets[0].taskId !== taskId
    )
      throw new Error("Invalid selected-card scope");
    return { ...deletion, kind: "single", selectedOnly: true };
  }
}
