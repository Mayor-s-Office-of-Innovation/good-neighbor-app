import { getLocale, t } from "../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "./dom.js";
import { adminApi } from "./services/admin-api.js";
import "./dashboard-help.css";

const liveQuestions = {
  overdue: "admin.help.askOverdue",
  checks: "admin.help.askChecks",
  active: "admin.help.askActive",
};

const label = (key) => escapeHtml(t(`admin.help.${key}`));

class DashboardHelp extends HTMLElement {
  /** @type {AbortController | undefined} */
  pending;

  connectedCallback() {
    const inference = this.hasAttribute("inference");
    this.innerHTML = `
      <button type="button" class="btn-primary dashboard-help__launcher" aria-haspopup="dialog" aria-label="${label("open")}">
        <wa-icon name="circle-question" aria-hidden="true"></wa-icon>
      </button>
      <dialog class="dashboard-help__panel" aria-labelledby="dashboard-help-title">
        <header>
          <h2 id="dashboard-help-title">${label("title")}</h2>
          <button type="button" class="btn-secondary dashboard-help__close" data-close aria-label="${escapeHtml(t("common.close"))}"><wa-icon name="xmark" aria-hidden="true"></wa-icon></button>
        </header>
        <div class="dashboard-help__scroll">
          <p>${label(inference ? "intro" : "shortcutsOnly")}</p>
          <div class="dashboard-help__examples">
            ${Object.entries(liveQuestions)
              .map(([key, phrase]) =>
                !(key === "active"
                  ? this.hasAttribute("supervisor")
                  : this.hasAttribute("insights"))
                  ? ""
                  : `<button type="button" class="btn-secondary dashboard-help__question" data-query="${key}"><span>${escapeHtml(t(phrase))}</span><wa-icon name="chevron-right" aria-hidden="true"></wa-icon></button>`,
              )
              .join("")}
          </div>
          <div role="log" aria-label="${label("messages")}"></div>
          <p role="status" class="dashboard-help__status"></p>
        </div>
        ${
          inference
            ? `<form>
          <wa-textarea label="${label("question")}" name="question"
            rows="2" resize="none" maxlength="1000" required></wa-textarea>
          <button type="submit" class="btn-primary">${label("send")}</button>
        </form>`
            : ""
        }
      </dialog>
    `;
    const dialog = this.querySelector("dialog");
    const launcher = this.querySelector(".dashboard-help__launcher");
    const input = this.querySelector("wa-textarea");
    launcher.addEventListener("click", () => {
      launcher.focus({ preventScroll: true });
      dialog.showModal();
      input?.focus();
      if (dialog.querySelector("[role=log]").childElementCount)
        this.scrollToLatest();
    });
    dialog
      .querySelector("[data-close]")
      .addEventListener("click", () => dialog.close());
    for (const button of dialog.querySelectorAll("[data-query]")) {
      button.addEventListener(
        "click",
        () =>
          void this.ask(button.textContent, button.getAttribute("data-query")),
      );
    }
    dialog.querySelector("form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const question = input.value.trim();
      if (!question || this.pending) return;
      input.value = "";
      void this.ask(question);
    });
  }

  disconnectedCallback() {
    this.pending?.abort();
    this.pending = undefined;
    this.replaceChildren();
  }

  /** @param {string} question @param {string | null} [query] */
  async ask(question, query = null) {
    if (this.pending) return;
    const controller = new AbortController();
    this.pending = controller;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(20000),
    ]);
    this.appendMessage(t("admin.help.you"), { text: question }, true);
    this.setBusy(true);
    /** @type {{ text: string, href?: string, link?: string, links?: {href: string, label: string}[], sources?: string[] }} */
    let message;
    try {
      const supervisor = this.hasAttribute("supervisor");
      const reply = query
        ? { outcome: "live", query }
        : await adminApi.askDashboardHelp(question, getLocale(), signal);
      if (reply.outcome === "live") {
        if (reply.query === "active" || this.hasAttribute("insights")) {
          const { liveDashboardAnswer } = await import(
            "./dashboard-help-data.js"
          );
          message = await liveDashboardAnswer(reply.query, supervisor, signal);
        } else {
          message = { text: t("admin.insights.off.title") };
        }
      } else if (reply.outcome === "period_too_long") {
        message = { text: t("admin.help.dataPeriodTooLong") };
      } else if (reply.outcome === "answered") {
        message = {
          text: reply.answer,
          sources: [
            ...new Set(
              reply.sources.map((source) =>
                source.id.startsWith("WORKFLOW-")
                  ? t("admin.help.sourceCode")
                  : t("admin.help.sourceFaq", { question: source.title }),
              ),
            ),
          ],
        };
      } else {
        message = { text: t("admin.help.unknown") };
      }
    } catch (error) {
      message = {
        text: t(
          error.status === 429
            ? "admin.help.rateLimited"
            : "admin.help.unavailable",
        ),
      };
    }
    if (this.pending !== controller) return;
    this.pending = undefined;
    this.setBusy(false);
    this.appendMessage(t("admin.help.title"), message);
  }

  /** @param {boolean} busy */
  setBusy(busy) {
    this.querySelector("[role=status]").textContent = busy
      ? t("admin.help.waiting")
      : "";
    if (busy) this.scrollToLatest();
    // Keep the focused button focusable while the request is pending.
    for (const button of this.querySelectorAll("form button, [data-query]"))
      button.setAttribute("aria-disabled", String(busy));
  }

  /** @param {string} speaker @param {{ text: string, href?: string, link?: string, links?: {href: string, label: string}[], sources?: string[] }} message @param {boolean} [isQuestion] */
  appendMessage(speaker, message, isQuestion = false) {
    const log = this.querySelector("[role=log]");
    const bubble = document.createElement("div");
    bubble.className = "dashboard-help__message";
    bubble.toggleAttribute("data-question", isQuestion);
    const author = document.createElement("strong");
    author.textContent = speaker;
    const body = document.createElement("p");
    body.textContent = message.text;
    bubble.append(author, body);
    for (const source of message.sources ?? []) {
      const citation = document.createElement("small");
      citation.textContent = source;
      bubble.append(citation);
    }
    const links =
      message.links ??
      (message.href && message.link
        ? [{ href: message.href, label: message.link }]
        : []);
    for (const item of links) {
      const link = document.createElement("a");
      link.href = item.href;
      link.textContent = item.label;
      link.dataset.route = "";
      link.addEventListener("click", (event) => {
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        // Native close restores focus synchronously. The router can then focus
        // its destination without a later close event moving focus back.
        this.querySelector("dialog").close();
      });
      bubble.append(link);
    }
    if (log.childElementCount >= 20) log.firstElementChild?.remove();
    log.append(bubble);
    this.scrollToLatest();
  }

  scrollToLatest() {
    const scroll = this.querySelector(".dashboard-help__scroll");
    scroll.scrollTop = scroll.scrollHeight;
  }
}

customElements.define("dashboard-help", DashboardHelp);
