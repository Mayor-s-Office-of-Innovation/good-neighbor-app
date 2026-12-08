import { html, escapeHtml } from "../lib/html.js";
import { animatedEllipsis } from "../lib/ellipsis.js";
import { t } from "../i18n/i18n.js";
import { visibleProblemSelection } from "./analysis-results.templates.js";
import { matchCategory } from "./category-icon.js";
import "./capture-analysis.css";

/** @param {import("./analysis-results.templates.js").AnalysisItem} item */
const isPending = (item) =>
  ["queued", "analyzing"].includes(item.analysis?.status);

/** Decorative scanner is present only while this photo is pending. */
export function analysisScanner(item) {
  if (!isPending(item)) return "";
  return html`<span class="capture-scanner" aria-hidden="true"
    ><span class="capture-scanner__band"
      >${Array.from({ length: 8 }, () => "<span></span>").join("")}</span
    ></span
  >`;
}

/**
 * One deduplicated rubric list for the roll, followed by the pending placeholder.
 * @param {import("./analysis-results.templates.js").AnalysisItem[]} items
 * @returns {string}
 */
export function captureLabels(items) {
  const found = new Map();
  for (const item of items) {
    const { visibleConditions, visibleTasks } = visibleProblemSelection(item);
    for (const record of [...visibleConditions, ...visibleTasks]) {
      const category = matchCategory(record);
      if (category) found.set(category[1], category[0]);
    }
  }
  const labels = [...found]
    .map(
      ([key, icon]) =>
        html` <div class="capture-label" data-category="${key}">
          ${icon === "parking"
            ? /* No artwork on the icon grid yet; the label stands alone. */ ""
            : html`<span class="capture-category-icon" aria-hidden="true">
                <img
                  class="capture-category-icon--light"
                  src="/category-icons/${icon}-light.png"
                  alt=""
                />
                <img
                  class="capture-category-icon--dark"
                  src="/category-icons/${icon}-dark.png"
                  alt=""
                />
              </span>`}
          <span>${escapeHtml(t(`rulebook.category.${key}`))}</span>
        </div>`,
    )
    .join("");
  return (
    labels +
    (items.some(isPending)
      ? html` <div class="capture-label capture-label--pending">
          <wa-icon name="sparkles" aria-hidden="true"></wa-icon>
          ${animatedEllipsis()}
          <span class="visually-hidden"
            >${escapeHtml(t("card.pending.title"))}</span
          >
        </div>`
      : "")
  );
}
