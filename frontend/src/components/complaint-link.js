// The complaint → issue link block on a complaint's detail screen: a dashed
// slot offering the likely matches one tap links, a See-all sheet over the
// related issues, and the stack of linked cards once links exist. One
// complaint can link to several issues — one street problem spawns several
// task cards.
import "./complaint-link.css";
import { html, escapeHtml, escapeAttr } from "../lib/html.js";
import { t } from "../i18n/i18n.js";
import { taskCardTitle } from "../domain/task-title.js";
import { statusTickerMarkup } from "./status-ticker.js";
import {
  getLinkedTaskIds,
  addLinkedTask,
  removeLinkedTask,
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
  return html`<div
    class="cl-card"
    data-linked-card="${escapeAttr(task.taskId)}"
  >
    <span class="cl-row__text">
      <span class="cl-row__title">${escapeHtml(taskCardTitle(task))}</span>
      <span class="cl-row__sub"
        >${escapeHtml(reference(task))}
        ${statusTickerMarkup(task, { history: isHistory(task) })}</span
      >
    </span>
    <button
      class="cl-row__verb cl-card__unlink"
      type="button"
      data-unlink-task="${escapeAttr(task.taskId)}"
    >
      ${escapeHtml(t("complaintLink.unlink"))}
    </button>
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
  const linkedIds = getLinkedTaskIds(complaint.complaintId);
  const linked = linkedIds
    .map((id) => tasks.find((task) => task.taskId === id))
    .filter(Boolean);
  const linkable = tasks.filter((task) => !linkedIds.includes(task.taskId));
  const related = rankRelatedTasks(complaint, linkable, {
    titleFor: taskCardTitle,
    limit: 12,
  });
  if (linked.length) {
    return html`<section
      class="complaint-link"
      data-complaint-link-section
      aria-label="${escapeAttr(t("complaintLink.linkedAria"))}"
    >
      <p class="cl-state">
        ${escapeHtml(
          t(
            linked.length > 1
              ? "complaintLink.linkedMany"
              : "complaintLink.linkedAria",
          ),
        )}
      </p>
      ${linked.map((task) => linkedCard(task)).join("")}
      ${linkable.length
        ? html`<button class="cl-quiet" type="button" data-see-all>
            ${escapeHtml(t("complaintLink.linkAnother"))}
          </button>`
        : ""}
      ${sheet(related)}
    </section>`;
  }
  const shortlist = related.slice(0, SHORTLIST);
  return html`<section
    class="complaint-link"
    data-complaint-link-section
    aria-label="${escapeAttr(t("complaintLink.notLinked"))}"
  >
    <p class="cl-state">${escapeHtml(t("complaintLink.notLinked"))}</p>
    <div class="cl-slot">
      ${shortlist.length
        ? `<p class="cl-slot__head">${escapeHtml(t("complaintLink.related"))}</p>`
        : ""}
      ${shortlist.map((task) => row(task, isHistory(task))).join("")}
      <button class="cl-quiet" type="button" data-see-all>
        ${escapeHtml(t("complaintLink.seeAll"))}
      </button>
    </div>
    ${sheet(related)}
  </section>`;
}

/** @param {Array<Record<string, any>>} related */
function sheet(related) {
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
  </dialog>`;
}

/**
 * Wire the rendered section. `onChange` re-renders the host view after a
 * link or unlink; a link passes the taskId so the new card can flash.
 * @param {HTMLElement} root
 * @param {{complaint: Record<string, any>, tasks: Array<Record<string, any>>, onChange: (linkedTaskId: string) => void}} input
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
    const holder =
      section.querySelector(".cl-slot") ||
      section.querySelector("[data-see-all]");
    if (holder) {
      holder.outerHTML = html`<div class="cl-slot">
        <p class="cl-linking" role="status">
          ${escapeHtml(t("complaintLink.linking"))}<span
            class="cl-linking__dot"
          ></span
          ><span class="cl-linking__dot"></span
          ><span class="cl-linking__dot"></span>
        </p>
      </div>`;
    }
    addLinkedTask(complaint.complaintId, taskId);
    // A floor on the beat, so a fast response doesn't flicker the state.
    setTimeout(() => onChange(taskId), 500);
  };
  const bindRows = (scope) => {
    scope
      ?.querySelectorAll("[data-link-task]")
      .forEach((button) =>
        button.addEventListener("click", () =>
          link(button.getAttribute("data-link-task")),
        ),
      );
  };
  bindRows(section);
  section.querySelectorAll("[data-unlink-task]").forEach((button) =>
    button.addEventListener("click", () => {
      removeLinkedTask(
        complaint.complaintId,
        button.getAttribute("data-unlink-task") || "",
      );
      onChange("");
    }),
  );
  section.querySelector("[data-see-all]")?.addEventListener("click", () => {
    dialog?.showModal();
  });
  section
    .querySelector("[data-close-sheet]")
    ?.addEventListener("click", () => dialog?.close());
  // Close on true backdrop taps only. Clicks on the sheet's own padding also
  // target the dialog element, so test the point against the sheet's box.
  dialog?.addEventListener("click", (event) => {
    const box = dialog.getBoundingClientRect();
    const inside =
      event.clientX >= box.left &&
      event.clientX <= box.right &&
      event.clientY >= box.top &&
      event.clientY <= box.bottom;
    if (!inside) dialog.close();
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
      return;
    }
    const linkedIds = getLinkedTaskIds(complaint.complaintId);
    const matches = tasks.filter(
      (task) =>
        !linkedIds.includes(task.taskId) &&
        `${taskCardTitle(task)} ${reference(task)}`
          .toLowerCase()
          .includes(query),
    );
    results.innerHTML = matches.length
      ? matches.map((task) => row(task, isHistory(task))).join("")
      : `<p class="cl-sheet__empty">${escapeHtml(t("complaintLink.empty"))}</p>`;
    groups.hidden = true;
    results.hidden = false;
    bindRows(results);
  });
}

/**
 * The two-second in-place acknowledgment after linking: the new card
 * renders with a check overlay, then settles.
 * @param {HTMLElement} root
 * @param {string} taskId
 */
export function flashLinked(root, taskId) {
  const card = taskId
    ? root.querySelector(`[data-linked-card="${CSS.escape(taskId)}"]`)
    : null;
  const flash = /** @type {HTMLElement | null} */ (
    card?.querySelector(".cl-card__flash")
  );
  if (!flash) return;
  flash.hidden = false;
  setTimeout(() => {
    flash.hidden = true;
  }, 2000);
}
