import { pacificDateKey } from "../../../../frontend/src/i18n/dates.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { controlValue } from "../../form-state.js";

/**
 * @param {string} day
 * @param {number} days
 */
export function shiftDay(day, days) {
  const d = new Date(day + "T00:00:00Z");
  if (!Number.isFinite(d.getTime())) return "";
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export const todayPacific = () => pacificDateKey(new Date());
/** @param {any} term */
export const lastDay = (term) =>
  term.endedOn ||
  (term.expiresOnExclusive
    ? shiftDay(term.expiresOnExclusive, -1)
    : term.periodEnd || "");
/** @param {any[]} terms */
export function activeSiteTerms(terms) {
  const today = todayPacific();
  return terms.find(
    (term) =>
      term.status !== "cancelled" &&
      !term.endedAt &&
      term.effectiveStart <= today &&
      (!term.expiresOnExclusive || term.expiresOnExclusive > today) &&
      (!term.periodEnd || term.periodEnd >= today),
  );
}
/** @param {any} term */
export function originalEnd(term) {
  return term.originalExpiryExclusive === undefined
    ? lastDay(term)
    : shiftDay(term.originalExpiryExclusive, -1);
}
/** @param {HTMLFormElement} form */
export function schedulePreview(form) {
  const start = controlValue(form, "terms-start"),
    end = controlValue(form, "terms-expiry");
  const { limit, previousCount, previousStart } = form.dataset;
  const count = controlValue(form, "terms-checks-per-day");
  const preview = form.querySelector("[data-preview]");
  if (!preview) return true;
  const reset = /** @type {any} */ (form.querySelector("[name=terms-return]"));
  const valid =
    start > todayPacific() &&
    (!limit || start <= shiftDay(limit, 1)) &&
    (!end || end >= start);
  reset.hidden = !end || !valid;
  reset.disabled = !!limit && end >= limit;
  if (reset.hidden || reset.disabled) reset.checked = false;
  const lines = valid
    ? [
        t("admin.compliance.currentThrough", {
          count: previousCount,
          start: previousStart,
          end: shiftDay(start, -1),
        }),
        t(end ? "admin.compliance.newThrough" : "admin.compliance.newOpen", {
          count,
          start,
          end,
        }),
      ]
    : [t("admin.compliance.invalidRange")];
  if (reset.checked)
    lines.push(
      t(
        limit
          ? "admin.compliance.resumeThrough"
          : "admin.compliance.resumeOpen",
        { count: previousCount, start: shiftDay(end, 1), end: limit },
      ),
    );
  preview.replaceChildren(
    ...lines.map((line) => {
      const li = document.createElement("li");
      li.textContent = line;
      return li;
    }),
  );
  return valid;
}
