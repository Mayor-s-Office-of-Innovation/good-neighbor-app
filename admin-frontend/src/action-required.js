import { t } from "../../frontend/src/i18n/i18n.js";
import { escapeHtml as h } from "./dom.js";

/** A prerequisite, separate from field validation and general status messages.
 * @param {string} message Plain text
 * @param {string[]} [items] Already escaped text or links
 * @param {string} [id] Target for the blocked control's aria-describedby
 */
export function actionRequired(message, items = [], id = "") {
  return `<wa-callout class="action-required" variant="warning" appearance="filled" size="m" role="status"${id ? ` id="${h(id)}"` : ""}>
   <wa-icon slot="icon" name="triangle-exclamation" aria-hidden="true"></wa-icon>
   <strong>${h(t("admin.fix.heading"))}</strong>
   ${message ? `<div>${h(message)}</div>` : ""}
   ${items.length ? `<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>` : ""}
 </wa-callout>`;
}

/** Preserve existing link handlers and form error cleanup on a failed save.
 * @param {Element} host
 * @param {Element[]} [links]
 */
export function wrapPrerequisite(host, links = []) {
  const content = [...host.childNodes];
  host.innerHTML = actionRequired("");
  const callout = host.querySelector("wa-callout");
  callout?.removeAttribute("role");
  const body = document.createElement("div");
  body.append(...content);
  callout?.append(body);
  if (links.length) {
    const list = document.createElement("ul");
    for (const link of links) {
      const item = document.createElement("li");
      item.append(link);
      list.append(item);
    }
    callout?.append(list);
  }
}
