import { exceptionsEnabled } from "../services/feature-flags.js";
import { connectionAvailable } from "../services/evidence-recovery.js";
import { loadError } from "./load-error.js";
import { duplicateCountLabel } from "./duplicate-issue.templates.js";
/*
  Presentational templates for <today-view>, the home hub. Pure
  (data) → HTML string functions: state lives in today-view.js, which builds
  the view model, calls these, and wires the resulting DOM.
*/
import { html, escapeHtml, escapeAttr } from "../lib/html.js";
import { HOME_TABS } from "../domain/home-tasks.js";
import { getLocale, LOCALES, t } from "../i18n/i18n.js";
import {
  analysisResultsTray,
  clearCheckCard,
  historicalCheckTitle,
  recentCheckTitle,
  waitingTray,
} from "./analysis-results.templates.js";
import { analysisDialogs } from "./analysis-results.templates.js";

/* ---- Shell ---- */

/**
 * The whole home screen. `hero` and `results` are already-rendered markup
 * strings from the templates below. Capture lives on its own route
 * (/check, /problem) — the home screen has no capture region anymore. The
 * <location-dialog> placeholder is replaced by the host's persistent element
 * after render.
 * @param {{
 *   settingsMenuOpen: boolean,
 *   adminAccess: boolean,
 *   hero: string,
 *   results: string,
 *   showAnalysisDialogs: boolean,
 *   logoutError: string,
 *   logoutPending: boolean,
 *   logoutUnsent?: { checks?: number, careLogs?: number },
 *   busy?: boolean,
 *   settingsDisabled?: boolean,
 * }} vm `busy` marks the results region aria-busy; `settingsDisabled`
 *   renders the settings button inert (both: the pre-data skeleton)
 * @returns {string}
 */
export function homeShell({
  settingsMenuOpen,
  adminAccess,
  hero,
  results,
  showAnalysisDialogs,
  logoutError,
  logoutPending,
  logoutUnsent = {},
  busy = false,
  settingsDisabled = false,
}) {
  return html`
    <div class="home">
      <section class="home-region home-region--header">
        <div class="home-top-actions">
          <site-switcher></site-switcher>
          ${settingsMenu({
            open: settingsMenuOpen,
            adminAccess,
            disabled: settingsDisabled,
          })}
          <feedback-dialog
            class="feedback-dialog"
            hide-trigger
          ></feedback-dialog>
        </div>
        <div
          class="screen screen--today-hero"
          role="group"
          aria-label="${escapeAttr(t("today.hero.aria"))}"
        >
          ${hero}
        </div>
      </section>

      <section
        class="home-region home-region--results"
        aria-label="${escapeAttr(t("today.results.aria"))}"
        ${busy ? 'aria-busy="true"' : ""}
      >
        ${results}
      </section>
      ${showAnalysisDialogs ? analysisDialogs() : ""}
      <location-dialog></location-dialog>
      ${logoutDialog({
        error: logoutError,
        pending: logoutPending,
        unsent: logoutUnsent,
      })}
    </div>
  `;
}

/**
 * The home painted before the worklist responds: the real chrome from the
 * stored site record (identity, settings, tabs) plus placeholder cards, so
 * the first paint does not wait on the network. No `#start-check` here on
 * purpose — the real button arrives with the data, and the e2e suite treats
 * its presence as "home loaded". Replaced wholesale by the live render.
 * @param {{ siteName: string, adminAccess: boolean, homeFilter: string, checkLabel: string }} vm
 */
export function homeSkeleton({
  siteName,
  adminAccess,
  homeFilter,
  checkLabel,
}) {
  return homeShell({
    settingsMenuOpen: false,
    adminAccess,
    hero: html`
      <div class="screen__sec home-lead">
        <div class="home-identity home-identity--with-summary">
          <h1 class="home-identity__site" tabindex="-1">
            ${escapeHtml(siteName)}
          </h1>
          <div class="lastlog" aria-hidden="true">
            <span class="skeleton-line skeleton-line--eyebrow"></span>
          </div>
        </div>
        <div class="home-actions">
          <button
            id="start-check-pending"
            class="btn-blue"
            type="button"
            disabled
          >
            ${escapeHtml(checkLabel)}
          </button>
        </div>
      </div>
    `,
    results: html`${taskTabs({ activeId: homeFilter })}${pendingCards()}`,
    showAnalysisDialogs: false,
    logoutError: "",
    logoutPending: false,
    busy: true,
    settingsDisabled: true,
  });
}

/**
 * Placeholder card rail shown while a list is still loading: the pre-data
 * skeleton, and the In-progress / History tabs before their lists arrive.
 * @param {number} [count]
 */
export function pendingCards(count = 3) {
  const card = html`
    <div class="analysis-card analysis-card--pending">
      <div class="analysis-card__panel">
        <span class="skeleton-line skeleton-line--title"></span>
        <span class="skeleton-line"></span>
        <span class="skeleton-line skeleton-line--short"></span>
      </div>
    </div>
  `;
  return html`
    <div
      class="home-results__cards home-results__cards--pending"
      aria-hidden="true"
    >
      ${card.repeat(count)}
    </div>
  `;
}

/** @param {{ open: boolean, adminAccess?: boolean, disabled?: boolean }} state */
export function settingsMenu({ open, adminAccess = false, disabled = false }) {
  const showExceptions = exceptionsEnabled();
  const showManagement = adminAccess || showExceptions;
  return html`
    <div class="home-settings-wrap">
      <button
        class="home-settings"
        id="home-settings"
        type="button"
        aria-label="${escapeAttr(t("today.settings.aria"))}"
        aria-haspopup="dialog"
        aria-expanded="${open ? "true" : "false"}"
        ${disabled ? "disabled" : ""}
      >
        <span class="home-settings__icon" aria-hidden="true"></span>
      </button>
      ${open
        ? html`<dialog
            class="home-settings-menu"
            aria-labelledby="settings-title"
            aria-describedby="settings-release-version"
          >
            <div class="home-settings-head">
              <h2 id="settings-title">
                ${escapeHtml(t("today.settings.title"))}
              </h2>
              <button
                id="settings-close"
                autofocus
                type="button"
                aria-label="${escapeAttr(t("common.close"))}"
              >
                <wa-icon name="xmark" aria-hidden="true"></wa-icon>
              </button>
            </div>
            <div
              class="home-settings-actions"
              role="menu"
              aria-label="${escapeAttr(t("today.settings.title"))}"
              aria-describedby="settings-release-version"
            >
              ${adminAccess
                ? html`<p class="home-settings-group" role="presentation">
                      ${escapeHtml(t("today.settings.groupActivity"))}
                    </p>
                    <button id="settings-reports" type="button" role="menuitem">
                      <wa-icon name="list-check" aria-hidden="true"></wa-icon>
                      <span>${escapeHtml(t("today.settings.reports"))}</span>
                      <wa-icon
                        class="home-settings-chevron"
                        name="chevron-right"
                        aria-hidden="true"
                      ></wa-icon>
                    </button>
                    <hr class="home-settings-divider" />`
                : ""}
              ${showManagement
                ? html`<p class="home-settings-group" role="presentation">
                    ${escapeHtml(t("today.settings.groupManagement"))}
                  </p>`
                : ""}
              ${adminAccess
                ? html`<button
                      id="settings-access"
                      type="button"
                      role="menuitem"
                    >
                      <wa-icon name="key" aria-hidden="true"></wa-icon>
                      <span>${escapeHtml(t("access.title"))}</span>
                      <wa-icon
                        class="home-settings-chevron"
                        name="chevron-right"
                        aria-hidden="true"
                      ></wa-icon>
                    </button>
                    <button
                      id="settings-site-admin"
                      type="button"
                      role="menuitem"
                    >
                      <wa-icon name="location-dot" aria-hidden="true"></wa-icon>
                      <span>${escapeHtml(t("today.settings.siteAdmin"))}</span>
                      <wa-icon
                        class="home-settings-chevron"
                        name="chevron-right"
                        aria-hidden="true"
                      ></wa-icon>
                    </button>`
                : ""}
              ${showExceptions
                ? html`<button
                    class="btn-outline"
                    type="button"
                    id="settings-exceptions"
                    role="menuitem"
                  >
                    <wa-icon name="image" aria-hidden="true"></wa-icon
                    ><span>${escapeHtml(t("exceptions.title"))}</span
                    ><wa-icon
                      class="home-settings-chevron"
                      name="chevron-right"
                      aria-hidden="true"
                    ></wa-icon>
                  </button>`
                : ""}
              ${showManagement
                ? html`<hr class="home-settings-divider" />`
                : ""}
              <p class="home-settings-group" role="presentation">
                ${escapeHtml(t("today.settings.groupHelp"))}
              </p>
              <button id="settings-help" type="button" role="menuitem">
                <wa-icon name="circle-question" aria-hidden="true"></wa-icon>
                <span>${escapeHtml(t("support.title"))}</span>
                <wa-icon
                  class="home-settings-chevron"
                  name="chevron-right"
                  aria-hidden="true"
                ></wa-icon>
              </button>
              <button id="settings-feedback" type="button" role="menuitem">
                <wa-icon name="comment" aria-hidden="true"></wa-icon>
                <span>${escapeHtml(t("today.settings.feedback"))}</span>
                <wa-icon
                  class="home-settings-chevron"
                  name="chevron-right"
                  aria-hidden="true"
                ></wa-icon>
              </button>
              <button id="settings-language" type="button" role="menuitem">
                <wa-icon name="language" aria-hidden="true"></wa-icon>
                <span>${escapeHtml(t("today.settings.language"))}</span>
                <wa-icon
                  class="home-settings-chevron"
                  name="chevron-right"
                  aria-hidden="true"
                ></wa-icon>
              </button>
              <button id="settings-attributions" type="button" role="menuitem">
                <wa-icon name="file-lines" aria-hidden="true"></wa-icon>
                <span>${escapeHtml(t("today.settings.attributions"))}</span>
                <wa-icon
                  class="home-settings-chevron"
                  name="chevron-right"
                  aria-hidden="true"
                ></wa-icon>
              </button>
              <hr class="home-settings-divider" />
              <button id="settings-logout" type="button" role="menuitem">
                <wa-icon
                  name="arrow-right-from-bracket"
                  aria-hidden="true"
                ></wa-icon>
                <span>${escapeHtml(t("today.settings.logout"))}</span>
              </button>
            </div>
            <div class="home-settings-footer">
              <p class="home-settings-version" id="settings-release-version">
                ${escapeHtml(import.meta.env.VITE_RELEASE_VERSION || "dev")}
              </p>
            </div>
          </dialog>`
        : ""}
    </div>
  `;
}

export function attributionDialog() {
  return html`<dialog
    class="places-modal attributions-dialog"
    id="attributions-dialog"
    aria-labelledby="attributions-title"
    aria-describedby="attributions-copy"
  >
    <form class="places-modal__card" method="dialog">
      <div class="places-modal__copy">
        <h2 class="places-modal__title" id="attributions-title">
          ${escapeHtml(t("today.attributions.title"))}
        </h2>
        <p class="places-modal__text" id="attributions-copy">
          ${escapeHtml(t("today.attributions.text"))}
        </p>
        <ul class="attributions-list">
          <li>
            <a
              href="https://docs.aws.amazon.com/location/latest/developerguide/data-attribution.html"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="${escapeAttr(
                t("common.opensNewTab", {
                  label: t("today.attributions.aws"),
                }),
              )}"
            >
              ${escapeHtml(t("today.attributions.aws"))}
            </a>
          </li>
          <li>
            <a
              href="https://geocoding.geo.census.gov/geocoder/"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="${escapeAttr(
                t("common.opensNewTab", {
                  label: t("today.attributions.census"),
                }),
              )}"
            >
              ${escapeHtml(t("today.attributions.census"))}
            </a>
          </li>
        </ul>
      </div>
      <div class="places-modal__actions">
        <button class="btn-ink places-modal__primary" type="submit">
          ${escapeHtml(t("common.close"))}
        </button>
      </div>
    </form>
  </dialog>`;
}

/**
 * Language picker. Each option is a submit button whose value is the locale
 * id; the host reads dialog.returnValue on close and calls setLocale. The
 * current language is marked with aria-current; choosing it is a no-op.
 */
export function languageDialog() {
  const current = getLocale();
  return html`<dialog
    class="places-modal language-dialog"
    id="language-dialog"
    aria-labelledby="language-title"
    aria-describedby="language-copy"
  >
    <form class="places-modal__card" method="dialog">
      <button
        class="btn-circle-close language-dialog__close"
        type="submit"
        value=""
        aria-label="${escapeAttr(t("common.close"))}"
      >
        <wa-icon name="xmark" aria-hidden="true"></wa-icon>
      </button>
      <div class="places-modal__copy">
        <h2 class="places-modal__title" id="language-title">
          ${escapeHtml(t("today.language.title"))}
        </h2>
        <p class="places-modal__text" id="language-copy">
          ${escapeHtml(t("today.language.text"))}
        </p>
        <ul class="language-list" data-testid="language-options">
          ${LOCALES.map(
            (locale) =>
              html`<li>
                <button
                  class="language-list__option"
                  type="submit"
                  value="${escapeAttr(locale.id)}"
                  lang="${escapeAttr(locale.tag)}"
                  data-locale="${escapeAttr(locale.id)}"
                  ${locale.id === current ? 'aria-current="true"' : ""}
                >
                  ${escapeHtml(locale.label)}
                </button>
              </li>`,
          ).join("")}
        </ul>
      </div>
    </form>
  </dialog>`;
}

/**
 * Lines naming the work that logging out would delete before it uploads.
 * @param {{ checks?: number, careLogs?: number }} unsent
 * @returns {string[]}
 */
function unsentLines({ checks = 0, careLogs = 0 }) {
  return [
    checks ? t("today.logout.unsentChecks", { count: checks }) : "",
    careLogs ? t("today.logout.unsentCareLogs", { count: careLogs }) : "",
  ].filter(Boolean);
}

/** @param {{ error: string, pending: boolean, unsent?: { checks?: number, careLogs?: number } }} state */
export function logoutDialog({ error, pending, unsent = {} }) {
  const lines = unsentLines(unsent);
  return html`
    <dialog
      class="places-modal logout-dialog"
      id="logout-dialog"
      aria-labelledby="logout-title"
      aria-describedby="logout-copy${lines.length ? " logout-unsent" : ""}"
    >
      <form class="places-modal__card" method="dialog">
        <div class="places-modal__copy">
          <h2 class="places-modal__title" id="logout-title">
            ${escapeHtml(t("today.logout.title"))}
          </h2>
          <p class="places-modal__text" id="logout-copy">
            ${escapeHtml(t("notice.signoutWarning"))}
          </p>
          ${lines.length
            ? html`<div class="logout-dialog__unsent" id="logout-unsent">
                <p class="logout-dialog__unsent-title">
                  ${escapeHtml(t("today.logout.unsentTitle"))}
                </p>
                ${lines
                  .map(
                    (line) =>
                      html`<p class="logout-dialog__unsent-line">
                        ${escapeHtml(line)}
                      </p>`,
                  )
                  .join("")}
                <p class="logout-dialog__unsent-line">
                  ${escapeHtml(t("today.logout.unsentHint"))}
                </p>
              </div>`
            : ""}
          ${error
            ? html`<p class="logout-dialog__error" role="alert">
                ${escapeHtml(error)}
              </p>`
            : ""}
        </div>
        <div class="places-modal__actions logout-dialog__actions">
          <button
            class="places-modal__primary logout-dialog__confirm"
            id="logout-confirm"
            type="button"
            ${pending ? "disabled" : ""}
          >
            ${escapeHtml(
              pending ? t("today.logout.pending") : t("today.logout.confirm"),
            )}
          </button>
          <button class="logout-dialog__cancel" type="submit">
            ${escapeHtml(t("today.logout.cancel"))}
          </button>
        </div>
      </form>
    </dialog>
  `;
}

/* ---- Hero: site identity, switcher, summary, CTAs ---- */

/**
 * The <site-switcher> placeholder is replaced by the host's persistent
 * element after render (see today-view._mountSiteSwitcher).
 * @param {{ siteName: string, summary: string, checkLabel: string }} vm
 */
export function heroBlock({ siteName, summary, checkLabel }) {
  return html`
    <div class="screen__sec home-lead">
      <div class="home-identity home-identity--with-summary">
        <h1 class="home-identity__site" tabindex="-1">
          ${escapeHtml(siteName)}
        </h1>
        ${summary}
      </div>
      ${homeActions({ checkLabel })}
    </div>
  `;
}

/** @param {{ checkLabel: string }} labels */
export function homeActions({ checkLabel }) {
  return html`
    <div class="home-actions">
      <button id="start-check" class="btn-blue" type="button">
        ${escapeHtml(checkLabel)}
      </button>
      <div class="home-action-menu-wrap">
        <button
          id="home-action-menu-trigger"
          class="btn-outline home-action-menu-trigger"
          type="button"
          aria-haspopup="menu"
          aria-expanded="false"
          aria-label="${escapeAttr(t("today.actions.more"))}"
        >
          <wa-icon name="ellipsis" aria-hidden="true"></wa-icon>
        </button>
        <div class="home-action-menu" id="home-action-menu" role="menu" hidden>
          <button type="button" role="menuitem" id="report-problem">
            <wa-icon name="flag" aria-hidden="true"></wa-icon>
            ${escapeHtml(t("today.actions.report"))}
          </button>
          <button type="button" role="menuitem" id="view-complaints">
            <wa-icon name="bullhorn" aria-hidden="true"></wa-icon>
            ${escapeHtml(t("today.actions.complaints"))}
          </button>
          <button type="button" role="menuitem" id="view-care-work">
            <wa-icon name="broom" aria-hidden="true"></wa-icon>
            ${escapeHtml(t("care.menu"))}
          </button>
        </div>
      </div>
    </div>
  `;
}

/**
 * Last submitted check only: its recorded issue count and remaining actions,
 * or a nudge to switch sites when the device is not near this one.
 * @param {{ outsideRadius: boolean, label: string }} vm
 */
export function summaryBlock({ outsideRadius, label }) {
  if (outsideRadius) {
    return html`<div class="lastlog">
      <p class="lastlog__eyebrow">
        ${escapeHtml(t("today.summary.outsideRadius"))}
        <button
          id="lastlog-change-site"
          class="lastlog__switch"
          type="button"
          appearance="plain"
          data-opens-site-switcher
        >
          ${escapeHtml(t("today.summary.changeSite"))}
        </button>
      </p>
    </div>`;
  }
  if (!label) return "";
  return html`
    <div class="lastlog">
      <p class="lastlog__eyebrow">${escapeHtml(label)}</p>
    </div>
  `;
}

/* ---- Results: trays, tabs, empty states ---- */

/**
 * @param {{
 *   homeFilter: string,
 *   siteName: string,
 *   siteAddress: string,
 *   finalizationPending?: boolean,
 *   pendingSessionId: string,
 *   pendingFlowType?: string,
 *   hasPendingSession: boolean,
 *   recentCheckTime: string,
 *   recentItems: Array<object>,
 *   newTaskCards: Array<{ markup: string }>,
 *   newTaskCardsMarkup: string,
 *   newTaskCount: number,
 *   waitingCards?: string,
 *   waitingCount?: number,
 *   counts?: {newCount:number,duplicateCount:number},
 *   tabCounts?: Record<string, number>,
 *   activeClearCheck: { submittedAt?: string, startedAt?: string, flowType?: string } | null,
 *   pendingClearCheck?: { submittedAt?: string, startedAt?: string, flowType?: string } | null,
 *   showActiveClearTray?: boolean,
 *   historyGrouping?: string,
 *   remainingStatus?: "pending" | "loaded" | "error",
 *   pendingGuidanceFailed?: boolean,
 *   pendingGuidanceLoading?: boolean,
 *   pullRefreshState?: string,
 *   historyGroups: Array<{ checkTime: string | Date, cards: string, title?: string, compact?: boolean, counts?: any }>,
 * }} vm
 */
export function homeResults({
  finalizationPending = false,
  homeFilter,
  siteName,
  siteAddress,
  pendingSessionId,
  pendingFlowType = "perimeter",
  hasPendingSession,
  recentCheckTime,
  recentItems,
  newTaskCards,
  newTaskCardsMarkup,
  newTaskCount,
  waitingCards = "",
  waitingCount = 0,
  counts = { newCount: newTaskCount, duplicateCount: 0 },
  tabCounts = {},
  activeClearCheck,
  pendingClearCheck = null,
  showActiveClearTray = false,
  historyGroups,
  historyGrouping = "resolved",
  remainingStatus = "loaded",
  pendingGuidanceFailed = false,
  pendingGuidanceLoading = false,
  pullRefreshState = "idle",
}) {
  const hasVisibleCards =
    recentItems.length ||
    newTaskCount ||
    waitingCount ||
    Boolean(pendingClearCheck) ||
    Boolean(showActiveClearTray && activeClearCheck) ||
    historyGroups.length;
  // The In-progress and History lists load after the first paint (the open
  // list is all the To-do tab needs). Until they land those tabs show one
  // placeholder card instead of an empty state — never a previous load's
  // cards; a failed load says so and offers a retry.
  const awaitingRemaining =
    homeFilter !== "todo" && remainingStatus !== "loaded";
  const trayOptions = {
    questionsTray: true,
    waitingExtra: waitingCards,
    waitingExtraCount: waitingCount,
    id: "home-analysis-results",
    flowType: pendingFlowType,
    title: "",
    ariaLabel: t("today.newResults.aria"),
    tone: "new",
    siteName,
    siteAddress,
    checkTime: recentCheckTime,
    extraCards: newTaskCards,
  };
  return html`
    <div class="home-results">
      ${finalizationPending && connectionAvailable()
        ? `<p role="status">${escapeHtml(t("notice.finishingCheck"))}</p>`
        : ""}
      ${pendingClearCheck
        ? clearCheckTray(pendingClearCheck, true)
        : showActiveClearTray && activeClearCheck
          ? clearCheckTray(activeClearCheck, true)
          : ""}
      ${taskTabs({
        activeId: homeFilter,
        counts: tabCounts,
        refreshState: pullRefreshState,
      })}
      ${homeFilter === "todo" &&
      pendingGuidanceLoading &&
      !hasVisibleCards &&
      pullRefreshState === "idle"
        ? pendingCards(1)
        : ""}
      ${homeFilter === "todo" &&
      pendingGuidanceFailed &&
      pullRefreshState === "idle"
        ? html`<p class="home-results__empty" role="status">
            ${escapeHtml(t("today.questions.error"))}
            <button
              id="retry-guidance"
              class="btn-outline home-results__retry"
              type="button"
            >
              ${escapeHtml(t("common.retry"))}
            </button>
          </p>`
        : ""}
      ${homeFilter === "history"
        ? html`<div class="history-grouping">
            <wa-select
              id="history-grouping"
              label="${escapeAttr(t("card.history.groupBy"))}"
              value="${escapeAttr(historyGrouping)}"
              >${["resolved", "opened", "type"]
                .map(
                  (value) =>
                    html`<wa-option value="${value}"
                      >${escapeHtml(
                        t(`card.history.group.${value}`),
                      )}</wa-option
                    >`,
                )
                .join("")}</wa-select
            >
          </div>`
        : ""}
      ${waitingCount && !recentItems.length
        ? waitingTray({ cards: waitingCards })
        : ""}
      ${recentItems.length
        ? analysisResultsTray(recentItems, pendingSessionId, trayOptions)
        : ""}
      ${newTaskCount && !recentItems.length
        ? newTaskTray({
            cards: newTaskCardsMarkup,
            checkTime: recentCheckTime,
            counts,
          })
        : ""}
      ${historyGroups.length
        ? html`
            <div class="home-results__cards">
              ${historyGroups
                .map((group, index) => historyTray(group, index + 1))
                .join("")}
            </div>
          `
        : ""}
      ${awaitingRemaining
        ? remainingStatus === "error"
          ? html`<p
              class="app-error app-error--panel app-error--neutral"
              role="alert"
            >
              ${escapeHtml(t("today.remaining.error"))}
              <button
                id="retry-remaining"
                class="btn-outline home-results__retry"
                type="button"
              >
                ${escapeHtml(t("common.retry"))}
              </button>
            </p>`
          : pendingCards(1)
        : !hasVisibleCards
          ? homeFilter === "todo" &&
            (pendingGuidanceFailed || pendingGuidanceLoading)
            ? ""
            : homeFilter === "todo" && !hasPendingSession
              ? homeAllDonePanel()
              : emptyResults({ homeFilter })
          : ""}
    </div>
  `;
}

/** @param {{ cards: string, checkTime: string, counts?: {newCount:number,duplicateCount:number} }} vm */
export function newTaskTray({
  cards,
  checkTime,
  counts = { newCount: 0, duplicateCount: 0 },
}) {
  return html`
    <section
      class="analysis-tray analysis-tray--new analysis-tray--recent"
      aria-label="${escapeAttr(t("today.newResults.aria"))}"
    >
      <div class="analysis-tray__cards">
        <h2 class="analysis-tray__check-title">
          ${escapeHtml(recentCheckTitle(checkTime))}
        </h2>
        ${duplicateCountLabel(counts)} ${cards}
      </div>
    </section>
  `;
}

/**
 * @param {{ submittedAt?: string, startedAt?: string, flowType?: string }} check
 * @param {boolean} [recent]
 */
export function clearCheckTray(check, recent = false) {
  const checkTime = check.submittedAt || check.startedAt || "";
  const title =
    recent || check.flowType === "single-problem"
      ? recentCheckTitle(checkTime, check.flowType)
      : historicalCheckTitle(checkTime);
  return html`
    <section
      class="analysis-tray ${recent
        ? "analysis-tray--new analysis-tray--recent"
        : "analysis-tray--history"}"
      aria-label="${escapeAttr(title)}"
    >
      <div class="analysis-tray__cards">
        <h2 class="analysis-tray__check-title">${escapeHtml(title)}</h2>
        ${clearCheckCard(check.flowType)}
      </div>
    </section>
  `;
}

/**
 * A check or compact History group's tray. Its position distinguishes regions
 * whose visible titles coincide (same day/minute, translated types, no date).
 * @param {{ checkTime: string | Date, cards: string, title?: string, compact?: boolean, counts?: any }} group
 * @param {number} groupNumber one-based position in the displayed group list
 */
export function historyTray(
  { checkTime, cards, title = "", compact = false, counts = null },
  groupNumber,
) {
  const heading = title || historicalCheckTitle(checkTime);
  return html`
    <section
      class="analysis-tray analysis-tray--history ${compact
        ? "analysis-tray--compact"
        : ""}"
      aria-label="${escapeAttr(
        t("today.resultsGroup.aria", { number: groupNumber, title: heading }),
      )}"
    >
      <div class="analysis-tray__cards">
        <h2 class="analysis-tray__check-title">${escapeHtml(heading)}</h2>
        ${counts ? duplicateCountLabel(counts) : ""}
        ${compact
          ? html`<div class="history-card-list">${cards}</div>`
          : cards || ""}
      </div>
    </section>
  `;
}

/** @param {{ activeId: string, tabs?: Array<{ id: string, labelKey: string }>, counts?: Record<string, number>, refreshState?: string }} vm */
export function taskTabs({
  activeId,
  tabs = HOME_TABS,
  counts = {},
  refreshState = "idle",
}) {
  return html`
    <div
      class="home-tabs"
      role="group"
      aria-label="${escapeAttr(t("today.tabs.aria"))}"
    >
      ${tabs
        .map(
          (tab) => html`
            <button
              class="home-tabs__tab ${tab.id === activeId
                ? "home-tabs__tab--active"
                : ""}"
              type="button"
              aria-pressed="${tab.id === activeId ? "true" : "false"}"
              data-home-filter="${escapeAttr(tab.id)}"
            >
              ${escapeHtml(t(tab.labelKey))}${counts[tab.id]
                ? html`<span class="home-tabs__count"
                    >${Number(counts[tab.id])}</span
                  >`
                : ""}
            </button>
          `,
        )
        .join("")}
    </div>
    <div class="home-refresh">
      <div class="home-pull-indicator" aria-hidden="true">
        <wa-icon class="home-pull-arrow" name="rotate"></wa-icon>
        <wa-spinner class="home-pull-spinner"></wa-spinner>
      </div>
      <span class="home-pull-label" data-task-refresh-status role="status"
        >${refreshState === "refreshing"
          ? escapeHtml(t("home.refreshing"))
          : refreshState === "failed"
            ? escapeHtml(t("home.refreshFailed"))
            : ""}</span
      >
    </div>
  `;
}

/** @param {{ homeFilter: string }} vm */
export function emptyResults({ homeFilter }) {
  return html`<p class="home-results__empty" role="status">
    ${escapeHtml(
      homeFilter === "todo"
        ? t("today.empty.todo")
        : homeFilter === "in_progress"
          ? t("today.empty.inProgress")
          : t("today.empty.history"),
    )}
  </p>`;
}

/** @returns {string} */
export function homeAllDonePanel() {
  // The note is one sentence whose {link} slot holds the single-issue anchor;
  // escape the sentence first, then drop the trusted markup into the slot.
  const addProblem = html`<a href="/problem" data-start-capture="single-problem"
    >${escapeHtml(t("card.clear.addProblem"))}</a
  >`;
  const note = escapeHtml(t("today.allDone.note")).replace(
    "{link}",
    addProblem,
  );
  return html`
    <section
      class="home-results__complete"
      aria-labelledby="home-all-done-title"
    >
      <div class="home-results__complete-content">
        <img src="/clear-check-icon.webp" alt="" width="96" height="98" />
        <h2 id="home-all-done-title">
          ${escapeHtml(t("today.allDone.title"))}
        </h2>
        <p>${escapeHtml(t("today.allDone.text"))}</p>
        <p class="home-results__complete-note">${note}</p>
      </div>
    </section>
  `;
}

/* ---- Card action controls ---- */

/**
 * @param {{ kind: string, label: string, variant: string, href?: string | null }} a
 */
export function actionButton(a) {
  const cls =
    a.variant === "ink"
      ? "btn-ink btn-ink--sm"
      : a.variant === "blue"
        ? "btn-blue btn-blue--sm"
        : "btn-outline btn-outline--sm";
  // Link-style actions render as native anchors with no data-action, so the
  // click wiring skips them and the browser handles the URL.
  if (a.href) {
    return html`<a class="${cls}" href="${escapeAttr(a.href)}"
      >${escapeHtml(a.label)}</a
    >`;
  }
  // An email whose target isn't known yet: surface the instruction but keep
  // it non-interactive rather than misdialing or opening an empty composer.
  if (a.kind === "email") {
    return html`<button type="button" class="${cls}" disabled>
      ${escapeHtml(a.label)}
    </button>`;
  }
  return html`<button type="button" class="${cls}" data-action="${a.kind}">
    ${escapeHtml(a.label)}
  </button>`;
}

/* ---- Error view ---- */

/**
 * Backend unreachable on load: identity, a plain status, and a retry.
 * @param {{ identity: { org: string, site: string } }} vm
 */
export function errorView({ identity }) {
  return html`
    <div class="home">
      <div
        class="screen"
        role="group"
        aria-label="${escapeAttr(t("today.hero.aria"))}"
      >
        <div class="screen__sec home-lead">
          <div class="home-identity">
            ${identity.org
              ? html`<p class="home-identity__org">
                  ${escapeHtml(identity.org)}
                </p>`
              : ""}
            <h1 class="home-identity__site" tabindex="-1">
              ${escapeHtml(identity.site)}
            </h1>
          </div>
          ${loadError(t("today.error.title"), { retryId: "retry" })}
        </div>
      </div>
    </div>
  `;
}
