import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml as h } from "../../dom.js";
import { closeOnBackdrop } from "./modal-backdrop.js";

/** @param {string} label @param {string} fields */
export function filterDrawer(label, fields) {
  return `<div class="insights__filter-toolbar">
    <button type="button" class="btn-secondary insights__filters-toggle" id="insights-filters-toggle" aria-haspopup="dialog" aria-controls="insights-filter-drawer"><wa-icon name="sliders" aria-hidden="true"></wa-icon><span>${h(label)}</span></button>
  </div>
  <dialog class="insights__filter-drawer" id="insights-filter-drawer" aria-labelledby="insights-filter-title">
    <header class="insights__panel-bar">
      <h2 id="insights-filter-title">${h(t("admin.insights.raw.filters"))}</h2>
      <button type="button" class="btn-icon" data-dismiss aria-label="${h(t("common.close"))}"><wa-icon name="xmark" aria-hidden="true"></wa-icon></button>
    </header>
    <div class="insights__filter-fields">${fields}</div>
    <footer>
      <button type="button" class="btn-text" id="insights-filter-clear">${h(t("admin.insights.clearFilters"))}</button>
      <button type="button" class="btn-secondary" data-dismiss>${h(t("common.cancel"))}</button>
      <button type="button" class="btn-primary" id="insights-filter-apply">${h(t("admin.insights.period.apply"))}</button>
    </footer>
  </dialog>`;
}

/** The controls hold a draft. Only Apply writes to the page's filter state.
 * @param {HTMLElement} page
 * @param {() => Record<string,string>} current
 * @param {(values:Record<string,string>)=>void} apply
 */
export function bindFilterDrawer(page, current, apply) {
  const dialog = /** @type {HTMLDialogElement} */ (
    page.querySelector("#insights-filter-drawer")
  );
  const trigger = /** @type {HTMLButtonElement} */ (
    page.querySelector("#insights-filters-toggle")
  );
  const controls = /** @type {Array<HTMLElement & {value:string}>} */ ([
    ...dialog.querySelectorAll("wa-select[data-filter]"),
  ]);
  /** @param {Record<string,string>} values */
  function populate(values) {
    for (const field of controls)
      field.value =
        values[field.dataset.filter ?? ""] || field.dataset.empty || "";
  }
  trigger.addEventListener("click", () => {
    populate(current());
    dialog.showModal();
    dialog.querySelector(".insights__filter-fields")?.scrollTo?.(0, 0);
  });
  const dismiss = () => {
    dialog.close();
    populate(current());
  };
  closeOnBackdrop(dialog, dismiss);
  dialog.addEventListener("cancel", () => populate(current()));
  for (const button of dialog.querySelectorAll("[data-dismiss]"))
    button.addEventListener("click", dismiss);
  dialog
    .querySelector("#insights-filter-clear")
    ?.addEventListener("click", () => populate({}));
  dialog
    .querySelector("#insights-filter-apply")
    ?.addEventListener("click", () => {
      const previous = current();
      const values = Object.fromEntries(
        controls.map((field) => [
          field.dataset.filter,
          field.value === field.dataset.empty ? "" : field.value || "",
        ]),
      );
      dialog.close();
      if (
        Object.keys(values).some((key) => values[key] !== (previous[key] || ""))
      )
        apply(values);
    });
}
