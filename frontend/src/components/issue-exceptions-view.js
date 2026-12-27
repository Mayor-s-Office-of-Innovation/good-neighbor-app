import { getSite } from "../db.js";
import { t } from "../i18n/i18n.js";
import { formatNumericDate } from "../i18n/dates.js";
import { escapeHtml as esc, escapeAttr } from "../lib/html.js";
import { backOrNavigate, currentRoute, navigate } from "../router.js";
import { announceScreenHeading } from "../screen-focus.js";
import { readSiteExceptions, getMediaUrl } from "../services/api.js";
import { adminHeader } from "./site-info-shell.js";
import { frame, draw } from "./issue-exceptions.js";
import "./site-admin.css";

const label = (key, params = {}) => esc(t("exceptions." + key, params));
const graffiti = () => esc(t("rulebook.category.graffiti-d371"));

function summary(item) {
  return (
    label(item.matchCount === 1 ? "usageOnce" : "usage", {
      count: item.matchCount,
      date: formatNumericDate(item.createdAt),
    }) +
    (item.lastMatchedAt
      ? " · " + label("last", { date: formatNumericDate(item.lastMatchedAt) })
      : "")
  );
}

class IssueExceptionsView extends HTMLElement {
  async connectedCallback() {
    const id = currentRoute().split("/")[2] || "";
    this.innerHTML = `<div class="site-admin-page">
      ${adminHeader(id ? t("rulebook.category.graffiti-d371") : t("exceptions.title"), true)}
      <div class="site-admin-content">
        ${id ? "" : `<div class="exception-intro"><p>${label("intro")}</p><p>${label("introAction")}</p></div>`}
        <div class="exception-stack" aria-busy="true">${esc(t("common.loading"))}</div>
      </div>
    </div>`;
    this.querySelector("[data-menu-back]")?.addEventListener("click", () => {
      if (!id) {
        try {
          sessionStorage.setItem("gnp-reopen-settings", "1");
        } catch {
          // The home screen still works without session storage.
        }
      }
      backOrNavigate(id ? "/issue-exceptions" : "/today");
    });
    announceScreenHeading(this, "h1");
    const body = /** @type {HTMLElement} */ (
      this.querySelector(".exception-stack")
    );
    try {
      const site = (await getSite())?.siteId;
      if (!this.isConnected) return;
      if (!site) throw new Error("Missing site");
      await renderExceptions(body, site, id);
    } catch {
      body.removeAttribute("aria-busy");
      body.textContent = t("exceptions.failed");
    }
  }
}
customElements.define("issue-exceptions-view", IssueExceptionsView);

/** @param {HTMLElement} body @param {string} site @param {string} id */
async function renderExceptions(body, site, id) {
  let generation = 0;
  const button = (text, attr, cls = "btn-outline") =>
    `<button type="button" class="${cls}" ${attr}>${text}</button>`;
  async function display(after = "") {
    const version = ++generation;
    const path = id ? "/" + encodeURIComponent(id) : "";
    const query = after ? "?" + new URLSearchParams({ after }) : "";
    body.setAttribute("aria-busy", "true");
    try {
      const result = await readSiteExceptions(path + query, site);
      if (generation !== version || !body.isConnected) return;

      if (!id) {
        const rows = result.items
          .filter((item) => item.status === "active")
          .map((item) =>
            button(
              `${item.thumbnail ? `<img alt="" src="${escapeAttr(item.thumbnail)}">` : ""}<span><strong>${graffiti()}</strong><span class="exception-usage">${summary(item)}</span></span><wa-icon name="chevron-right" aria-hidden="true"></wa-icon>`,
              `data-id="${escapeAttr(item.exceptionId)}"`,
              "btn-exception-row",
            ),
          )
          .join("");
        body.innerHTML = `<section class="site-admin-section">
          <h2>${label("active")}</h2>
          <div class="site-admin-card site-admin-letters">
            ${rows || `<p class="site-admin-empty">${label("empty")}</p>`}
          </div>
        </section>`;
        body
          .querySelectorAll("[data-id]")
          .forEach((el) =>
            el.addEventListener("click", () =>
              navigate(
                "/issue-exceptions/" +
                  encodeURIComponent(el.getAttribute("data-id") || ""),
              ),
            ),
          );
      } else {
        const reason = [
          result.reason ? label(result.reason) : "",
          esc(result.explanation?.trim() || ""),
        ]
          .filter(Boolean)
          .join(" · ");
        body.innerHTML = `${result.image ? frame(result.image) : label("removed")}
          <section class="site-admin-section"><h2>${label("original")}</h2><p class="site-admin-card site-admin-card--prose">${esc(result.originalDescription)}</p></section>
          ${reason ? `<section class="site-admin-section"><h2>${label("because")}</h2><p class="site-admin-card site-admin-card--prose">${reason}</p></section>` : ""}
          <p class="exception-usage">${summary(result)}</p>
          ${result.removedAt ? label("removal", { name: result.removedBy, date: formatNumericDate(result.removedAt) }) : ""}
          ${result.matches.map((m, i) => `<div data-match="${i}">${formatNumericDate(m.matchedAt)}</div>`).join("")}
          ${result.status === "active" ? button(label("remove"), "data-remove", "btn-danger") : ""}
          `;
        if (result.image)
          draw(body.querySelector(".exception-frame"), result.region);
        body.querySelector("[data-remove]")?.addEventListener("click", () => {
          body.innerHTML = `<h3>${label("confirm")}</h3><p>${label("warning")}</p>${button(label("remove"), "data-yes", "btn-danger")}${button(esc(t("common.cancel")), "data-no")}`;
          body
            .querySelector("[data-no]")
            .addEventListener("click", () => display());
          body
            .querySelector("[data-yes]")
            .addEventListener("click", async (e) => {
              /** @type {HTMLButtonElement} */ (e.target).disabled = true;
              try {
                await readSiteExceptions(path, site, true);
                if (body.isConnected) backOrNavigate("/issue-exceptions");
              } catch {
                /** @type {HTMLButtonElement} */ (e.target).disabled = false;
                body.prepend(t("exceptions.failed"));
              }
            });
          body.querySelector("button").focus();
        });
        result.matches.forEach(async (m, i) => {
          try {
            const { downloadUrl } = await getMediaUrl(m.checkId, m.artifactId);
            if (version !== generation || !body.isConnected) return;
            const img = new Image();
            img.alt = t("exceptions.photo");
            img.src = downloadUrl;
            img.onerror = () => img.remove();
            body.querySelector('[data-match="' + i + '"]')?.prepend(img);
          } catch {
            /* Match metadata outlives ordinary photos. */
          }
        });
      }
      if (result.next)
        body.insertAdjacentHTML(
          "beforeend",
          button(label("next"), "data-next"),
        );
      body
        .querySelector("[data-next]")
        ?.addEventListener("click", () => display(result.next));
      if (after)
        body.insertAdjacentHTML(
          "beforeend",
          button(label("first"), "data-first-page"),
        );
      body
        .querySelector("[data-first-page]")
        ?.addEventListener("click", () => display());
      if (version > 1)
        body.closest(".site-admin-page")?.querySelector("h1")?.focus();
    } catch {
      if (version === generation) body.textContent = t("exceptions.failed");
    } finally {
      if (version === generation) body.removeAttribute("aria-busy");
    }
  }
  await display();
}
