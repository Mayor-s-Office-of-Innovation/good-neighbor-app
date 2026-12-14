// The complaint → issue link block on a complaint's detail screen: a dashed
// slot offering the likely matches one tap links, a See-all sheet over the
// related issues, and the solid linked card once a link exists.
import "./complaint-link.css";
import { html, escapeHtml, escapeAttr } from "../lib/html.js";
import { t } from "../i18n/i18n.js";
import { taskCardTitle } from "../domain/task-title.js";
import { statusTickerMarkup } from "./status-ticker.js";
import {
  getLinkedTaskId,
  setLinkedTaskId,
  rankRelatedTasks,
} from "../domain/complaint-links.js";

const SHORTLIST = 2;

/** @param {Record<string, any>} task @returns {string} */
function reference(task) {
  return String(task.shortId || task.displayId || task.taskId || "");
}

/** @param {Record<string, any>} task @returns {boolean} */
function isHistory(task) {
  return task.status === "completed";
}

/** @param {Record<string, any>} task @param {boolean} history */
function row(task, history) {
  return html`<button
    class="cl-row"
    type="button"
    data-link-task="${escapeAttr(task.taskId)}"
  >
    <span class="cl-row__text">
      <span class="cl-row__title">${escapeHtml(taskCardTitle(task))}</span>
      <span class="cl-row__sub"
        >${escapeHtml(reference(task))}
        ${statusTickerMarkup(task, { history })}</span
      >
    </span>
    <span class="cl-row__verb" aria-hidden="true"
      >${escapeHtml(t("complaintLink.link"))}</span
    >
  </button>`;
}

/** @param {Record<string, any>} task */
function linkedCard(task) {
  return html`<div class="cl-card">
    <span class="cl-row__text">
      <span class="cl-row__title">${escapeHtml(taskCardTitle(task))}</span>
      <span class="cl-row__sub"
        >${escapeHtml(reference(task))}
        ${statusTickerMarkup(task, { history: isHistory(task) })}</span
      >
    </span>
    <span class="cl-card__flash" hidden
      ><wa-icon name="check" aria-hidden="true"></wa-icon>${escapeHtml(
        t("complaintLink.linkedFlash"),
      )}</span
    >
  </div>`;
}

/** @param {Array<Record<string, any>>} tasks @param {string} heading */
function group(tasks, heading) {
  if (!tasks.length) return "";
  return html`<p class="cl-group">${escapeHtml(heading)}</p>
    ${tasks.map((task) => row(task, isHistory(task))).join("")}`;
}

/**
 * @param {{complaint: Record<string, any>, tasks: Array<Record<string, any>>}} input
 * @returns {string}
 */
export function complaintLinkSection({ complaint, tasks }) {
  if (!tasks.length) return "";
  const linkedId = getLinkedTaskId(complaint.complaintId);
  const linked = tasks.find((task) => task.taskId === linkedId);
  if (linked) {
    return html`<section
      class="complaint-link"
      data-complaint-link-section
      aria-label="${escapeAttr(t("complaintLink.linkedAria"))}"
    >
      ${linkedCard(linked)}
      <button class="cl-quiet" type="button" data-unlink>
        ${escapeHtml(t("complaintLink.unlink"))}
      </button>
    </section>`;
  }
  const related = rankRelatedTasks(complaint, tasks, {
    titleFor: taskCardTitle,
    limit: 12,
  });
  return html`<section
    class="complaint-link"
    data-complaint-link-section
    aria-label="${escapeAttr(t("complaintLink.notLinked"))}"
  >
    <div class="cl-slot">
      <p class="cl-slot__head">${escapeHtml(t("complaintLink.notLinked"))}</p>
      ${related
        .slice(0, SHORTLIST)
        .map((task) => row(task, isHistory(task)))
        .join("")}
      <button class="cl-quiet" type="button" data-see-all>
        ${escapeHtml(t("complaintLink.seeAll"))}
      </button>
    </div>
    ${sheet(related, tasks)}
  </section>`;
}

/**
 * @param {Array<Record<string, any>>} related
 * @param {Array<Record<string, any>>} tasks
 */
function sheet(related, tasks) {
  return html`<dialog
    class="cl-sheet"
    aria-label="${escapeAttr(t("complaintLink.sheetTitle"))}"
  >
    <div class="cl-sheet__handle" aria-hidden="true"></div>
    <button
      class="cl-sheet__close"
      type="button"
      data-close-sheet
      aria-label="${escapeAttr(t("common.close"))}"
    >
      <wa-icon name="xmark" aria-hidden="true"></wa-icon>
    </button>
    <h2>${escapeHtml(t("complaintLink.sheetTitle"))}</h2>
    <input
      class="cl-sheet__search"
      type="search"
      data-sheet-search
      placeholder="${escapeAttr(t("complaintLink.search"))}"
      aria-label="${escapeAttr(t("complaintLink.search"))}"
    />
    <div class="cl-sheet__groups" data-sheet-groups>
      ${group(
        related.filter((task) => !isHistory(task)),
        t("complaintLink.inProgress"),
      )}
      ${group(related.filter(isHistory), t("complaintLink.history"))}
    </div>
    <div class="cl-sheet__results" data-sheet-results hidden></div>
    <template data-all-count="${escapeAttr(String(tasks.length))}"></template>
  </dialog>`;
}

/**
 * Wire the rendered section. `onChange` re-renders the host view after a
 * link or unlink, so the slot and the solid card swap in place.
 * @param {HTMLElement} root
 * @param {{complaint: Record<string, any>, tasks: Array<Record<string, any>>, onChange: (justLinked: boolean) => void}} input
 */
export function bindComplaintLink(root, { complaint, tasks, onChange }) {
  const section = root.querySelector("[data-complaint-link-section]");
  if (!section) return;
  const dialog = /** @type {HTMLDialogElement | null} */ (
    section.querySelector(".cl-sheet")
  );
  const link = (taskId) => {
    if (dialog?.open) dialog.close();
    // The slot itself holds the moment: "Linking…" in place, then the card.
    const slot = section.querySelector(".cl-slot");
    if (slot) {
      slot.innerHTML = html`<p class="cl-linking" role="status">
        ${escapeHtml(t("complaintLink.linking"))}<span
          class="cl-linking__dot"
        ></span
        ><span class="cl-linking__dot"></span
        ><span class="cl-linking__dot"></span>
      </p>`;
    }
    setLinkedTaskId(complaint.complaintId, taskId);
    // A floor on the beat, so a fast response doesn't flicker the state.
    setTimeout(() => onChange(true), 500);
  };
  section
    .querySelectorAll("[data-link-task]")
    .forEach((button) =>
      button.addEventListener("click", () =>
        link(button.getAttribute("data-link-task")),
      ),
    );
  section.querySelector("[data-unlink]")?.addEventListener("click", () => {
    setLinkedTaskId(complaint.complaintId, "");
    onChange(false);
  });
  section.querySelector("[data-see-all]")?.addEventListener("click", () => {
    dialog?.showModal();
  });
  section
    .querySelector("[data-close-sheet]")
    ?.addEventListener("click", () => dialog?.close());
  dialog?.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  const search = /** @type {HTMLInputElement | null} */ (
    section.querySelector("[data-sheet-search]")
  );
  search?.addEventListener("input", () => {
    const query = search.value.trim().toLowerCase();
    const groups = /** @type {HTMLElement | null} */ (
      section.querySelector("[data-sheet-groups]")
    );
    const results = /** @type {HTMLElement | null} */ (
      section.querySelector("[data-sheet-results]")
    );
    if (!groups || !results) return;
    if (!query) {
      groups.hidden = false;
      results.hidden = true;
      bindRows(results);
      return;
    }
    const matches = tasks.filter((task) =>
      `${taskCardTitle(task)} ${reference(task)}`.toLowerCase().includes(query),
    );
    results.innerHTML = matches.length
      ? matches.map((task) => row(task, isHistory(task))).join("")
      : `<p class="cl-sheet__empty">${escapeHtml(t("complaintLink.empty"))}</p>`;
    groups.hidden = true;
    results.hidden = false;
    bindRows(results);
  });
  function bindRows(scope) {
    scope
      ?.querySelectorAll("[data-link-task]")
      .forEach((button) =>
        button.addEventListener("click", () =>
          link(button.getAttribute("data-link-task")),
        ),
      );
  }
}

/**
 * The two-second in-place acknowledgment after linking: the solid card
 * renders with a check overlay, then settles.
 * @param {HTMLElement} root
 */
export function flashLinked(root) {
  const flash = /** @type {HTMLElement | null} */ (
    root.querySelector(".cl-card__flash")
  );
  if (!flash) return;
  flash.hidden = false;
  setTimeout(() => {
    flash.hidden = true;
  }, 2000);
}
