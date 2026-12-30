/// <reference types="vite/client" />
import savedPhotoSvg from "../assets/saved-photo.svg?raw";
const savedPhotoSrc = `data:image/svg+xml,${encodeURIComponent(savedPhotoSvg)}`;
import {
  canManuallyRetry,
  removingEvidence,
  connectionAvailable,
} from "../services/evidence-recovery.js";
import { capturePhoto } from "./capture-photo.templates.js";
import { needsResolutionProof } from "../domain/home-tasks.js";
import { artifactPhoto } from "./artifact-photo.templates.js";
import { cardDescription } from "./card-description.js";
import { categoryIconMarkup, matchCategory } from "./category-icon.js";
import { animatedEllipsis } from "../lib/ellipsis.js";
import { statusTickerMarkup } from "./status-ticker.js";
import {
  duplicateUiEnabled,
  exceptionsEnabled,
} from "../services/feature-flags.js";
import {
  duplicateCard,
  duplicateCountLabel,
} from "./duplicate-issue.templates.js";
import { localizedAnalyzerText } from "../i18n/analyzer.js";
import { taskRoute } from "../domain/task-route.js";
import { taskActionLabel } from "../domain/task-action-labels.js";
import { historyDuration, historyEnteredAt } from "../domain/task-history.js";
import "./analysis-results.css";
import { pendingDeletedConditionIds } from "../state/pending-deletions.js";
import { html, escapeHtml, escapeAttr } from "../lib/html.js";
import { formatPacificUpdated } from "../domain/task-updates.js";
import { taskMediaUrl, taskMediaArtifactId } from "../domain/task-media.js";
import { taskCardTitle } from "../domain/task-title.js";
import { filing311FailureMessage } from "../domain/task-actions.js";
import { t } from "../i18n/i18n.js";
import {
  rulebookOptionLabel,
  policyText,
  rulebookText,
} from "../i18n/rulebook.js";
import {
  formatMonthDay,
  formatNumericDate,
  formatTime,
  formatWeekday,
  pacificDaysAgo,
  pacificWeekdayIndex,
} from "../i18n/dates.js";

const CLEAR_CHECK_ICON = "/clear-check-icon.webp";

/**
 * @typedef {object} AnalysisCondition
 * @property {string} [conditionId]
 * @property {string} [category]
 * @property {string} [analyzerCategory]
 * @property {string} [canonicalCategory]
 * @property {string} [userFriendlyLabel]
 * @property {string} [user_friendly_label]
 * @property {string} [description]
 * @property {{ language?: string, user_friendly_label?: string, description?: string }} [translations]
 * @property {{ key?: string, prompt?: string, options: { label?: string, value?: boolean }[] } | null} [needsAnswer]
 */

/**
 * @typedef {object} AnalysisTask
 * @property {boolean} [duplicateHidden]
 * @property {any} [duplicate]
 * @property {number} [duplicateSeenCount]
 * @property {any[]} [appActionResults]
 * @property {string} [ticketClosedReason]
 * @property {string} [duplicateCheckState]
 * @property {string} [taskId]
 * @property {string} [status]
 * @property {string} [shortId]
 * @property {string} [displayId]
 * @property {string} [display_id]
 * @property {string} [assessmentId]
 * @property {string} [conditionId]
 * @property {string} [category]
 * @property {string} [analyzerCategory]
 * @property {string} [userFriendlyLabel]
 * @property {string} [user_friendly_label]
 * @property {string} [label]
 * @property {string} [description]
 * @property {{ language?: string, user_friendly_label?: string, description?: string }} [translations]
 * @property {Record<string, Record<string, string>>} [policyTranslations]
 * @property {string} [guidance]
 * @property {string} [kind]
 * @property {string} [phoneNumber]
 * @property {string[]} [buttons]
 * @property {Array<{ code?: string, payload?: { phoneNumber?: string } }>} [appActions]
 * @property {string} [createdAt]
 * @property {string} [created_at]
 */

/**
 * @typedef {object} AnalysisSource
 * @property {{exceptionId:string}[]} [appliedExceptions]
 * @property {string} [analysisId]
 */

/**
 * @typedef {object} AnalysisAssessment
 * @property {string} [assessmentId]
 */

/**
 * @typedef {{ uploaded?: string, sent?: string, waiting?: string }} AnalysisStages
 */

/**
 * @typedef {object} AnalysisState
 * @property {{concerns:any[],conditionIds:string[],removed?:string[]}} [ruleReview]
 * @property {string} [status]
 * @property {string} [evidenceArtifactId]
 * @property {string} [artifactId]
 * @property {string} [checkId]
 * @property {string} [georeferencedAddress]
 * @property {AnalysisAssessment} [assessment]
 * @property {AnalysisSource} [sourceAnalysis]
 * @property {AnalysisTask[]} [tasks]
 * @property {AnalysisCondition[]} [conditions]
 * @property {string[]} [resolvedConditionIds]
 * @property {string[]} [rejectedConditionIds]
 * @property {boolean} [hideNoIssuesCard]
 * @property {string} [noIssuesDescription]
 * @property {string} [error]
 * @property {string} [lastTriedAt]
 * @property {boolean} [repairingRegistration]
 * @property {boolean} [localSaveConfirmed]
 * @property {any} [recovery]
 * @property {number} [retryCount]
 * @property {AnalysisStages} [stages] progress checkpoints (uploaded / sent ISO stamps)
 * @property {{ leg?: string, uploaded?: boolean, enqueued?: boolean, waitedMs?: number, backendError?: boolean, code?: string }} [failure]
 */

/**
 * @typedef {object} AnalysisItem
 * @property {string} [id]
 * @property {"photo" | "text" | string} [kind]
 * @property {{key: string}} [media]
 * @property {string} [dataUrl]
 * @property {string} [text]
 * @property {string} [placeName] label under the evidence preview; legacy items
 *   carry a place name, current items are labeled with the site name by the host
 * @property {string} [georeferencedAddress]
 * @property {string} [address]
 * @property {string} [siteAddress]
 * @property {string} [uploadedAt]
 * @property {string} [createdAt]
 * @property {string} [checkId]
 * @property {AnalysisState} [analysis]
 * @property {{ artifactId?: string }} [upload]
 */

/**
 * @typedef {object} TaskEvidence
 * @property {"photo" | "text"} [kind]
 * @property {string} [evidenceArtifactId]
 * @property {string} [artifactId]
 * @property {string} [placeName]
 * @property {string} [georeferencedAddress]
 * @property {string} [text]
 */

/**
 * @typedef {object} HomeTask
 * @property {string} [mediaState]
 * @property {number} [mediaRetryAt]
 * @property {number} [mediaExpiresAt]
 * @property {boolean} [duplicateHidden]
 * @property {any} [duplicate]
 * @property {number} [duplicateSeenCount]
 * @property {any[]} [appActionResults]
 * @property {string} [ticketClosedReason]
 * @property {string} [duplicateCheckState]
 * @property {string} [taskId]
 * @property {string} [shortId]
 * @property {string} [displayId]
 * @property {string} [display_id]
 * @property {string} [conditionId]
 * @property {string} [checkId]
 * @property {string} [assessmentId]
 * @property {string} [category]
 * @property {string} [analyzerCategory]
 * @property {string} [userFriendlyLabel]
 * @property {string} [user_friendly_label]
 * @property {string} [label]
 * @property {string} [description]
 * @property {Record<string, Record<string, string>>} [policyTranslations]
 * @property {string} [guidance]
 * @property {string} [kind]
 * @property {string} [thumbnailUrl]
 * @property {string} [thumbUrl]
 * @property {string} [mediaUrl]
 * @property {string} [photoUrl]
 * @property {string} [imageUrl]
 * @property {string} [placeName]
 * @property {string} [location]
 * @property {string} [text]
 * @property {string[]} [sourceArtifactIds]
 * @property {TaskEvidence} [evidence]
 * @property {string} [phoneNumber]
 * @property {string[]} [buttons]
 * @property {Array<{ code?: string, payload?: { phoneNumber?: string } }>} [appActions]
 * @property {string} [createdAt]
 * @property {string} [created_at]
 * @property {string} [georeferencedAddress]
 * @property {string} [address]
 * @property {string} [siteAddress]
 * @property {string} [ticketStatus]
 * @property {string} [ticketStatusDetail]
 * @property {boolean} [ticketResponseOverdue]
 * @property {string} [ticketUpdatedAt]
 * @property {string} [status]
 * @property {string} [completedAt]
 * @property {string} [updatedAt]
 * @property {string} [latestUpdateLabel]
 */

/**
 * @typedef {object} CardAction
 * @property {string} [label]
 * @property {string} [variant]
 * @property {string} [kind]
 */

/**
 * @typedef {object} TrayOptions
 * @property {string} [flowType]
 * @property {string} [id]
 * @property {string} [title]
 * @property {string} [ariaLabel]
 * @property {string} [emptyText]
 * @property {string} [tone]
 * @property {string} [footer]
 * @property {string} [siteName] label for evidence previews that carry no place name
 * @property {string} [siteAddress] fallback address for current evidence
 * @property {string} [checkTime]
 * @property {AnalysisCardEntry[]} [extraCards]
 * @property {boolean} [questionsTray]
 * @property {string} [waitingExtra]
 * @property {number} [waitingExtraCount]
 */

/**
 * @typedef {{ markup: string, createdAt?: string, needsAnswer?: boolean, justAnswered?: boolean, isDuplicate?: boolean, isClear?: boolean, isException?: boolean, actionPriority?: number }} AnalysisCardEntry
 */

/**
 * Lower ranks appear first: emergency, non-emergency, 311, on-site.
 * @param {AnalysisTask | HomeTask} task
 * @returns {number}
 */
/**
 * Card titles display in sentence case whatever casing the analyzer stored:
 * first word capitalized, the rest lowercased. Words holding two or more
 * consecutive capitals (SFPD, 311 refs) or digits are left untouched.
 * @param {string} value
 * @returns {string}
 */
export function sentenceCaseTitle(value) {
  return String(value || "")
    .split(" ")
    .map((word, index) => {
      if (/[A-Z]{2}/.test(word) || /\d/.test(word)) return word;
      const lower = word.toLowerCase();
      return index === 0
        ? lower.charAt(0).toUpperCase() + lower.slice(1)
        : lower;
    })
    .join(" ");
}

export function analysisActionPriority(task) {
  switch (taskRoute(task).tone) {
    case "emergency":
      return 0;
    case "non-emergency":
      return 1;
    case "311":
      return 2;
    default:
      return 3;
  }
}

/**
 * Open questions, gathered out of the check trays so answering one never
 * reshuffles a tray in place. The tray disappears when nothing waits.
 * @param {{ cards: string }} vm
 */
export function waitingTray({ cards }) {
  return html`
    <section
      class="analysis-tray analysis-tray--waiting"
      aria-label="${escapeAttr(t("today.waiting.aria"))}"
    >
      <div class="analysis-tray__cards">${cards}</div>
    </section>
  `;
}

/**
 * The capture review pins open questions first; the home list shows them in
 * their own "Needs clarification" tray instead, so it turns pinning off. A card
 * answered this session holds the top of its tray, so it stays under the
 * finger that just answered it instead of re-sorting away.
 * @param {AnalysisCardEntry[]} cards
 * @param {{ pinQuestions?: boolean }} [options]
 * @returns {AnalysisCardEntry[]}
 */
export function sortAnalysisCards(cards, { pinQuestions = true } = {}) {
  return [...cards].sort(
    (a, b) =>
      (pinQuestions
        ? Number(Boolean(b.needsAnswer)) - Number(Boolean(a.needsAnswer))
        : 0) ||
      Number(Boolean(b.justAnswered)) - Number(Boolean(a.justAnswered)) ||
      (a.actionPriority ?? 4) - (b.actionPriority ?? 4) ||
      String(b.createdAt || "").localeCompare(String(a.createdAt || "")),
  );
}

/**
 * @typedef {object} ProblemSummary
 * @property {number} visible
 * @property {number} hidden
 */

/**
 * @typedef {object} VisibleProblemSelection
 * @property {Set<string>} hiddenConditionIds
 * @property {AnalysisTask[]} visibleTasks
 * @property {AnalysisCondition[]} visibleConditions
 */

/**
 * @param {AnalysisItem[]} items
 * @param {string} sessionCheckId
 * @param {TrayOptions} [options]
 * @returns {string}
 */
export function analysisResultsTray(
  items,
  sessionCheckId,
  {
    id = "analysis-tray",
    title = t("analysis.tray.title"),
    ariaLabel = t("analysis.tray.aria"),
    emptyText = t("analysis.tray.empty"),
    tone = "new",
    footer = "",
    siteName = "",
    siteAddress = "",
    checkTime = "",
    extraCards = [],
    flowType = "perimeter",
    questionsTray = false,
    waitingExtra = "",
    waitingExtraCount = 0,
  } = {},
) {
  const summary = problemSummary(items);
  const allEvidenceAnalyzed =
    items.length > 0 &&
    items.every((item) => item.analysis?.status === "analyzed");
  let clearCardRendered = false;
  const sorted = sortAnalysisCards(
    [
      ...items.flatMap((item) =>
        analysisCardEntries(item, sessionCheckId, {
          flowType,
          siteName,
          siteAddress,
        }).filter((card) => {
          if (!card.isClear) return true;
          if (
            !allEvidenceAnalyzed ||
            summary.visible > 0 ||
            summary.hidden > 0 ||
            extraCards.length > 0 ||
            clearCardRendered
          ) {
            return false;
          }
          clearCardRendered = true;
          return true;
        }),
      ),
      ...extraCards,
    ],
    { pinQuestions: !questionsTray },
  );
  // The home list shows open questions in their own tray above the check
  // tray, so answering one never reshuffles the tray it sits in.
  const waiting = questionsTray
    ? sorted.filter((card) => card.needsAnswer)
    : [];
  const cards = questionsTray
    ? sorted.filter((card) => !card.needsAnswer)
    : sorted;
  const waitingCount = waiting.length + waitingExtraCount;
  return html`
    ${questionsTray && waitingCount
      ? waitingTray({
          cards: waiting.map((card) => card.markup).join("") + waitingExtra,
        })
      : ""}
    <section
      class="analysis-tray analysis-tray--${escapeAttr(tone)} ${checkTime
        ? "analysis-tray--recent"
        : ""}"
      id="${escapeAttr(id)}"
      aria-label="${escapeAttr(ariaLabel)}"
    >
      ${title ? html`<h2>${escapeHtml(title)}</h2>` : ""}
      ${cards.length
        ? html`<div class="analysis-tray__cards">
            ${checkTime
              ? html`<h2 class="analysis-tray__check-title">
                    ${escapeHtml(recentCheckTitle(checkTime, flowType))}
                  </h2>
                  ${clearCardRendered
                    ? ""
                    : duplicateCountLabel({
                        newCount: cards.filter(
                          (c) => !c.isDuplicate && !c.isClear && !c.isException,
                        ).length,
                        duplicateCount: cards.filter((c) => c.isDuplicate)
                          .length,
                      })}`
              : ""}
            ${cards.map((card) => card.markup).join("")}${footer}
          </div>`
        : summary.hidden > 0
          ? html`<p class="analysis-tray__empty">${escapeHtml(emptyText)}</p>`
          : ""}
    </section>
  `;
}

/**
 * @param {string | Date} value date/time of the check
 * @param {string} [flowType]
 * @returns {string}
 */
export function recentCheckTitle(value, flowType = "perimeter") {
  if (flowType === "single-problem")
    return pacificDaysAgo(value) === null
      ? t("analysis.reportTitle.fallback")
      : t("analysis.reportTitle.dateTime", {
          date: formatMonthDay(value),
          time: formatTime(value),
        });
  const daysAgo = pacificDaysAgo(value);
  if (daysAgo === null) return t("analysis.checkTitle.todayFallback");
  const time = formatTime(value);
  if (daysAgo === 0) return t("analysis.checkTitle.today", { time });
  if (daysAgo === 1) return t("analysis.checkTitle.yesterdayTime", { time });
  return t("analysis.checkTitle.dateTime", {
    date: formatMonthDay(value),
    time,
  });
}

/**
 * Sunday-based weekday index (0–6) of an instant in Pacific calendar terms.
 * Computation only — the display name comes from formatWeekday.
 * @param {Date} date
 * @returns {number}
 */
/**
 * @param {string | Date} value date/time of the check
 * @param {Date} [now]
 * @returns {string}
 */
export function historicalCheckTitle(value, now = new Date()) {
  const daysAgo = pacificDaysAgo(value, now);
  if (daysAgo === null) return t("analysis.checkTitle.earlier");
  if (daysAgo === 0) {
    return t("analysis.checkTitle.today", { time: formatTime(value) });
  }
  if (daysAgo === 1) return t("analysis.checkTitle.yesterday");
  // Within the current Sunday-based calendar week (and not in the future).
  if (daysAgo > 1 && daysAgo <= (pacificWeekdayIndex(now) ?? 0)) {
    return t("analysis.checkTitle.weekday", { weekday: formatWeekday(value) });
  }
  return t("analysis.checkTitle.date", { date: formatNumericDate(value) });
}

/**
 * @param {AnalysisItem} item
 * @param {string} sessionCheckId
 * @param {{ siteName?: string, siteAddress?: string, flowType?: string }} [options]
 * @returns {string[]}
 */
export function analysisCards(item, sessionCheckId, options = {}) {
  return analysisCardEntries(item, sessionCheckId, options).map(
    (card) => card.markup,
  );
}

/**
 * @param {AnalysisItem} evidence
 * @param {string} sessionCheckId
 * @param {{ siteName?: string, siteAddress?: string, flowType?: string }} [options]
 * @returns {AnalysisCardEntry[]}
 */
function analysisCardEntries(evidence, sessionCheckId, options = {}) {
  /** @type {AnalysisCardEntry[]} */
  const entries = renderAnalysisCardEntries(evidence, sessionCheckId, options);
  const matches = evidence.analysis?.sourceAnalysis?.appliedExceptions;
  if (matches?.length && exceptionsEnabled())
    entries.push({
      // Keep the check result above disclosures, even across photo timestamps.
      actionPriority: 5,
      isException: true,
      createdAt: evidence.uploadedAt || evidence.createdAt || "",
      markup: html`<details class="exception-stack" data-exceptions>
        <summary>
          ✓
          ${escapeHtml(
            t(
              matches.length === 1
                ? "exceptions.applied"
                : "exceptions.appliedMany",
              { count: matches.length },
            ),
          )}
        </summary>
        ${matches
          .map(
            (m) =>
              html`<div data-applied-id="${escapeAttr(m.exceptionId)}">
                <div class="applied-exception__content">
                  <strong
                    >${escapeHtml(t("rulebook.category.graffiti-d371"))}</strong
                  >
                  <span></span>
                  <button type="button" class="btn-outline">
                    ${escapeHtml(t("exceptions.view"))}
                  </button>
                </div>
              </div>`,
          )
          .join("")}
      </details>`,
    });
  if (
    !evidence.analysis?.repairingRegistration ||
    evidence.analysis?.recovery?.state !== "working"
  )
    return entries;
  return entries.map((entry) => ({
    ...entry,
    markup: entry.markup.replace("<article", '<article aria-busy="true" inert'),
  }));
}

/** @param {AnalysisItem} evidence @param {string} sessionCheckId
 * @param {{siteName?: string, siteAddress?: string, flowType?: string}} options */
function renderAnalysisCardEntries(
  evidence,
  sessionCheckId,
  { siteName = "", siteAddress = "", flowType = "perimeter" } = {},
) {
  const item = {
    ...evidence,
    placeName: evidence.placeName || siteName,
    siteAddress: evidence.siteAddress || siteAddress,
    georeferencedAddress:
      evidence.georeferencedAddress ||
      evidence.analysis?.georeferencedAddress ||
      "",
  };
  // Keep existing results mounted visually while repairing their registration.
  if (
    item.analysis?.repairingRegistration &&
    item.analysis?.recovery?.state === "working" &&
    (item.analysis.tasks?.length ||
      item.analysis.conditions?.length ||
      item.analysis.sourceAnalysis)
  )
    item.analysis = {
      ...item.analysis,
      status: "analyzed",
      recovery: undefined,
    };
  const status = item.analysis?.status || "idle";
  const itemTime = item.uploadedAt || item.createdAt || "";
  if (
    !connectionAvailable() &&
    ["failed", "waiting", "queued", "analyzing"].includes(status) &&
    !(
      status === "failed" &&
      ["manual", "blocked"].includes(item.analysis?.recovery?.state)
    )
  )
    return [{ markup: waitingCard(item, true), createdAt: itemTime }];
  if (
    item.analysis?.recovery?.state === "scheduled" ||
    (item.analysis?.recovery?.state === "working" &&
      item.analysis?.recovery?.attempts > 0)
  )
    return [
      {
        markup: ["start", "upload", "register"].includes(
          item.analysis?.recovery?.stage,
        )
          ? pendingCard(item)
          : recoveryCard(item, "retrying"),
        createdAt: itemTime,
      },
    ];
  if (status === "failed") {
    return [{ markup: failedCard(item), createdAt: itemTime }];
  }
  if (status === "waiting") {
    return [{ markup: waitingCard(item), createdAt: itemTime }];
  }
  const review = item.analysis?.ruleReview;
  if (status === "analyzing" && review) {
    return review.concerns
      .filter((c) => c.rating > 0)
      .map((c) => ({
        createdAt: itemTime,
        markup: completedEvidenceCard(item, sessionCheckId, {
          title: displayCategory(c) || t("card.title.fallback"),
          description: displayDescription({ ...c, description: c.explanation }),
          categorySource: c,
          conditionId: c.conditionId,
          action: "",
          includeEditDelete: false,
          readOnly: true,
          tickerTask: {
            pendingReview: review.conditionIds.includes(c.conditionId)
              ? "rules"
              : "other",
          },
          removedByRules: review.removed?.includes(c.conditionId),
        }),
      }));
  }
  if (status !== "analyzed") {
    return [{ markup: pendingCard(item), createdAt: itemTime }];
  }
  const { hiddenConditionIds, visibleTasks, visibleConditions } =
    visibleProblemSelection(item);
  if (!visibleTasks.length && !visibleConditions.length) {
    if (hiddenConditionIds.size || item.analysis?.hideNoIssuesCard) return [];
    return [
      { markup: clearCheckCard(flowType), createdAt: itemTime, isClear: true },
    ];
  }
  if (visibleTasks.length) {
    const taskConditionIds = new Set(
      visibleTasks.map((task) => task.conditionId).filter(Boolean),
    );
    const unpairedConditions = visibleConditions.filter(
      (condition) => !taskConditionIds.has(condition.conditionId),
    );
    const taskCards = visibleTasks
      .filter((task) => !duplicateUiEnabled() || !task.duplicateHidden)
      .map((task) => {
        if (duplicateUiEnabled() && task.duplicate?.compact)
          return {
            markup: duplicateCard(task),
            createdAt: task.createdAt,
            isDuplicate: true,
          };
        const condition =
          visibleConditions.find(
            (candidate) =>
              task.conditionId && candidate.conditionId === task.conditionId,
          ) || {};
        const createdAt = task.createdAt || task.created_at || itemTime;
        return {
          markup: completedEvidenceCard(item, sessionCheckId, {
            title:
              displayCategory(task) ||
              displayCategory(condition) ||
              t("card.title.fallback"),
            description:
              policyText(task, "guidance", task.guidance) ||
              displayDescription(condition) ||
              t("card.description.fallback"),
            editableDescription:
              task.description || condition.description || "",
            action: taskButtonLabel(task) || actionLabel(task.kind),
            includeEditDelete: ![
              "in_progress",
              "completing",
              "resolving",
              "completed",
            ].includes(task.status),
            actionKind: task.kind || "",
            phoneNumber: task.phoneNumber || "",
            tickerTask: task,
            categorySource: condition,
            taskId: task.taskId || "",
            conditionId: task.conditionId || condition.conditionId || "",
            metaLabel: newTaskMetaLabel(task),
            createdAt,
            shortId: taskDisplayReference(task),
            duplicateNote: duplicateUiEnabled() && Boolean(task.duplicate),
            duplicateOriginalTaskId: task.duplicate?.original?.taskId,
            duplicateCheckState: duplicateUiEnabled()
              ? task.duplicateCheckState
              : undefined,
          }),
          createdAt,
          isDuplicate: duplicateUiEnabled() && Boolean(task.duplicate),
          needsAnswer: Boolean(condition.needsAnswer),
          actionPriority: analysisActionPriority(task),
        };
      });
    return [
      ...taskCards,
      ...unpairedConditions.map((condition) => ({
        markup: conditionEvidenceCard(item, sessionCheckId, condition),
        createdAt: itemTime,
        needsAnswer: Boolean(condition.needsAnswer),
      })),
    ];
  }
  return visibleConditions.map((condition) => ({
    markup: conditionEvidenceCard(item, sessionCheckId, condition),
    createdAt: itemTime,
    needsAnswer: Boolean(condition.needsAnswer),
  }));
}

/**
 * The clear-check sentence with its "Add a problem" link spliced in at the
 * {link} placeholder, so translators see one whole sentence.
 * @returns {string}
 */
function clearCheckCopy() {
  const link = html`<a href="/problem"
    >${escapeHtml(t("card.clear.addProblem"))}</a
  >`;
  return t("card.clear.copy")
    .split("{link}")
    .map((part) => escapeHtml(part))
    .join(link);
}

/** @param {string} [flowType] @returns {string} */
export function clearCheckCard(flowType = "perimeter") {
  return html`
    <article class="analysis-card analysis-card--clear">
      <div class="analysis-card__panel">
        <div class="analysis-card__clear-title">
          <img
            src="${escapeAttr(CLEAR_CHECK_ICON)}"
            alt=""
            width="96"
            height="98"
          />
          <h3>
            ${escapeHtml(
              t(
                flowType === "single-problem"
                  ? "card.clearReport.title"
                  : "card.clear.title",
              ),
            )}
          </h3>
        </div>
        <p class="analysis-card__clear-copy">
          ${flowType === "single-problem"
            ? escapeHtml(t("card.clearReport.copy"))
            : clearCheckCopy()}
        </p>
      </div>
    </article>
  `;
}

/**
 * @param {AnalysisItem} item
 * @param {string} sessionCheckId
 * @param {AnalysisCondition} condition
 * @returns {string}
 */
function conditionEvidenceCard(item, sessionCheckId, condition) {
  // A question card hides its description, so its title carries the
  // descriptive line rather than the bare category. A description is already
  // a written sentence: keep its casing and drop the closing period.
  const descriptionTitle =
    condition.needsAnswer && !displayLabel(condition)
      ? displayDescription(condition).replace(/\.\s*$/, "")
      : "";
  return completedEvidenceCard(item, sessionCheckId, {
    title:
      descriptionTitle ||
      displayCategory(condition) ||
      t("card.title.fallback"),
    titleIsSentence: Boolean(descriptionTitle),
    description:
      displayDescription(condition) || t("card.description.fallback"),
    action: "",
    actionKind: "",
    conditionId: condition.conditionId || "",
    editableDescription: condition.description || "",
    question: condition.needsAnswer,
    categorySource: condition,
  });
}

/**
 * @param {object} params
 * @param {HomeTask} params.task
 * @param {CardAction | null} params.action
 * @param {string} params.statusLabel
 * @param {boolean} [params.history]
 * @param {boolean} [params.isNew]
 * @param {boolean} [params.readOnly]
 * @param {boolean} [params.includeControls]
 * @param {string} [params.siteName] caption when the task's evidence has no place name
 * @returns {string}
 */
export function taskAnalysisCard({
  task,
  action,
  statusLabel,
  isNew = false,
  includeControls = true,
  readOnly = false,
  siteName = "",
  history = false,
}) {
  if (duplicateUiEnabled() && task.duplicate?.compact)
    return duplicateCard(task);
  if (history) return historyCard(task, readOnly);
  includeControls =
    includeControls &&
    !["in_progress", "completing", "resolving", "completed"].includes(
      task.status,
    );
  const mediaUrl = taskMediaUrl(task);
  const mediaArtifactId = taskMediaArtifactId(task);
  const unknownEvidence =
    !task.evidence?.kind && !mediaUrl && Boolean(mediaArtifactId);
  // `positionDescriptor` is deliberately not a fallback: since ADR 0014 it is
  // a fixed literal, not a location.
  const placeName =
    task.evidence?.placeName || task.placeName || task.location || "";
  const evidenceText = task.evidence?.text || task.text || "";
  const pseudoItem = {
    id: task.taskId || "",
    kind:
      task.evidence?.kind ||
      (mediaUrl || unknownEvidence || readOnly || action?.kind === "view311"
        ? "photo"
        : "text"),
    dataUrl: mediaUrl,
    fullDataUrl: task.mediaUrl || mediaUrl,
    text: evidenceText,
    placeName: placeName || siteName || t("card.place.fallback"),
    georeferencedAddress:
      task.georeferencedAddress || task.evidence?.georeferencedAddress || "",
    address: task.address || "",
    siteAddress: task.siteAddress || "",
    createdAt: task.createdAt || task.created_at || task.updatedAt || "",
    checkId: task.checkId || "",
    analysis: {
      artifactId: mediaArtifactId,
      assessment: {},
      sourceAnalysis: {},
    },
  };
  return completedEvidenceCard(pseudoItem, task.checkId || "", {
    duplicateNote: duplicateUiEnabled() && Boolean(task.duplicate),
    duplicateOriginalTaskId: task.duplicate?.original?.taskId,
    duplicateCheckState: duplicateUiEnabled()
      ? task.duplicateCheckState
      : undefined,
    title: taskCardTitle(task),
    description:
      task.status === "in_progress" || task.status === "completed"
        ? displayDescription(task) ||
          policyText(task, "guidance", task.guidance) ||
          policyText(task, "category", task.category) ||
          ""
        : policyText(task, "guidance", task.guidance) ||
          displayDescription(task) ||
          policyText(task, "category", task.category) ||
          "",
    editableDescription: task.description || "",
    action:
      action?.kind === "done"
        ? taskActionLabel(task) || action.label
        : action?.label || (includeControls ? t("common.done") : ""),
    phoneNumber: task.phoneNumber || "",
    actionVariant: action?.variant || "",
    actionKind:
      task.kind || (action?.variant === "blue" ? "escalation" : "action"),
    taskId: task.taskId || "",
    conditionId: task.conditionId || "",
    metaLabel: statusLabel || taskMetaLabel(task, isNew),
    actionAttribute: "data-action",
    actionValue: action?.kind || "done",
    includeEditDelete: includeControls,
    readOnly,
    isNew,
    tickerTask: task,
    createdAt: task.createdAt || task.created_at || "",
    footerTimeLabel: readOnly
      ? updatedCardTime(task.updatedAt || task.completedAt || task.createdAt)
      : task.status === "in_progress" &&
          (task.updatedAt || task.ticketUpdatedAt)
        ? updatedCardTime(task.updatedAt || task.ticketUpdatedAt)
        : "",
    mediaPlaceholder:
      unknownEvidence ||
      ((readOnly || action?.kind === "view311") &&
        !mediaUrl &&
        task.evidence?.kind !== "photo"),
    shortId: taskDisplayReference(task),
    filingNote: readOnly ? "" : filing311FailureMessage(task),
  });
}

/**
 * @param {string | number | Date} value
 * @param {string | number | Date} [now]
 */
export function updatedCardTime(value, now = new Date()) {
  return formatPacificUpdated(value, new Date(now));
}

/**
 * @param {AnalysisTask | HomeTask} task
 * @returns {string}
 */
function taskDisplayReference(task) {
  return String(
    task.shortId ||
      task.displayId ||
      task.display_id ||
      task.assessmentId ||
      task.taskId ||
      "",
  );
}

/**
 * @param {AnalysisTask | HomeTask} task
 * @returns {string}
 */
function newTaskMetaLabel(task) {
  const reference = taskDisplayReference(task);
  return reference
    ? t("card.meta.newWithReference", { reference })
    : t("card.meta.new");
}

/**
 * @param {HomeTask} task
 * @param {boolean} isNew
 * @returns {string}
 */
function taskMetaLabel(task, isNew) {
  if (isNew) return newTaskMetaLabel(task);
  const reference = taskDisplayReference(task);
  return reference
    ? t("card.meta.needsActionWithReference", { reference })
    : t("card.meta.needsAction");
}

function pendingCard(item) {
  const place = cardPlace(item);
  const stage = item.analysis?.recovery?.stage;
  const title =
    stage === "evaluate"
      ? "card.recovery.guidance"
      : item.kind === "photo" &&
          item.analysis?.status !== "analyzing" &&
          item.upload?.status !== "uploaded" &&
          !item.analysis?.artifactId
        ? item.upload?.status === "uploading"
          ? "card.recovery.uploading"
          : "card.recovery.queued"
        : "card.pending.title";
  return html`
    <article class="analysis-card analysis-card--pending analysis-card--new">
      <div class="analysis-card__panel">
        <span
          class="analysis-card__skeleton analysis-card__skeleton--route"
          aria-hidden="true"
        ></span>
        <div class="analysis-card__layout">
          <div class="analysis-card__content">
            <p class="analysis-card__place">
              ${escapeHtml(place || t("card.place.placeholder"))}
            </p>
            <h3>${escapeHtml(t(title))}${animatedEllipsis()}</h3>
            <div class="analysis-card__skeleton-copy" aria-hidden="true">
              <span
                class="analysis-card__skeleton analysis-card__skeleton--wide"
              ></span>
              <span
                class="analysis-card__skeleton analysis-card__skeleton--mid"
              ></span>
            </div>
            <span
              class="analysis-card__skeleton analysis-card__skeleton--button"
              aria-hidden="true"
            ></span>
          </div>
          ${evidencePreview(item, true)}
        </div>
      </div>
    </article>
  `;
}

/**
 * Saved on the device with no connection: not analyzing, not failed. The
 * background sender (services/check-submissions.js) resumes it.
 * @param {AnalysisItem} item
 * @returns {string}
 */
function waitingCard(item, offline = true) {
  return html`<article
    class="analysis-card analysis-card--waiting analysis-card--new"
    data-item-id="${escapeAttr(item.id || "")}"
  >
    <div class="analysis-error__body">
      <img
        src="${escapeAttr(savedPhotoSrc)}"
        alt=""
        class="analysis-saved__illustration"
      />
      <h3>
        ${escapeHtml(
          t(
            item.analysis?.localSaveConfirmed
              ? "notice.savedOnPhone"
              : "card.waiting.title",
          ),
        )}
      </h3>
      <p>
        ${escapeHtml(
          t(
            item.analysis?.localSaveConfirmed
              ? offline
                ? "notice.savedHelp"
                : "notice.savedRetryHelp"
              : "notice.keepOpen",
          ),
        )}
      </p>
      ${evidencePreview(item)}
      ${!offline
        ? `<button type="button" class="btn-outline btn-outline--sm" data-analysis-action="retry">${escapeHtml(t("notice.retry"))}</button>`
        : ""}
    </div>
    ${item.uploadedAt
      ? `<p class="analysis-error__time">${escapeHtml(formatTime(item.uploadedAt))}</p>`
      : ""}
  </article>`;
}

/** A failed upload or analysis keeps its evidence and offers recovery.
 * @param {AnalysisItem} item
 * @returns {string}
 */
function failedCard(item) {
  const failure = item.analysis?.failure || {};
  const upload = failure.leg === "upload";
  const stamp = item.analysis?.lastTriedAt || item.uploadedAt;
  const blocked = item.analysis?.recovery?.state === "blocked";
  const deleteOffline =
    Boolean(item.analysis?.artifactId || item.upload?.artifactId) &&
    !connectionAvailable();
  const deleting = removingEvidence.has(item.id);
  const unreadable =
    item.kind === "photo" && failure.code === "undecodable_input";
  return html`<article
    class="analysis-card analysis-card--failed analysis-card--new"
    data-item-id="${escapeAttr(item.id || "")}"
  >
    <div class="analysis-error__header">
      <wa-icon name="triangle-exclamation" aria-hidden="true"></wa-icon
      ><strong>${escapeHtml(t("notice.error"))}</strong>
      <button
        class="btn-icon"
        type="button"
        data-analysis-action="delete-failed-item"
        aria-label="${escapeAttr(t("card.failed.delete"))}"
        ${deleteOffline || deleting ? "disabled" : ""}
        ${deleteOffline
          ? `title="${escapeAttr(t("card.failed.deleteOffline"))}"`
          : ""}
      >
        <wa-icon name="xmark" aria-hidden="true"></wa-icon>
      </button>
    </div>
    <div class="analysis-error__body">
      <img
        class="analysis-error__illustration"
        src="/images/error-states/${upload
          ? "unplugged-upload"
          : "unplugged-analysis"}.svg"
        alt=""
      />
      <h3>
        ${escapeHtml(
          t(
            unreadable
              ? "card.failed.unreadableTitle"
              : upload
                ? "card.failed.uploadTitle"
                : "card.failed.analysisTitle",
          ),
        )}
      </h3>
      <p>
        ${escapeHtml(
          item.analysis?.recovery?.stage === "storage"
            ? t("card.recovery.unsaved")
            : unreadable
              ? t("card.failed.unreadableBody")
              : blocked
                ? t("card.recovery.blocked")
                : failureReasonLine(failure, item),
        )}${failure.waitedMs && formatWaited(failure.waitedMs)
          ? ` ${escapeHtml(t("card.failed.waited", { duration: formatWaited(failure.waitedMs) }))}`
          : ""}
      </p>
      ${canManuallyRetry(item)
        ? `<button class="btn-outline btn-outline--sm" type="button" data-analysis-action="retry">${escapeHtml(t("notice.retry"))}</button>`
        : ""}
      ${item.kind === "photo" ? evidencePreview(item) : ""}
      ${deleteOffline
        ? `<p role="status">${escapeHtml(t("card.failed.deleteOffline"))}</p>`
        : ""}
    </div>
    ${stamp
      ? `<p class="analysis-error__time">${escapeHtml(t("card.failed.lastTried", { time: formatTime(stamp) }))}</p>`
      : ""}
  </article>`;
}

/**
 * Human line for the failing leg, naming what to do next. Every string names
 * both the step that failed and what to do — no two failure modes read alike.
 * @param {{ leg?: string, backendError?: boolean }} failure
 * @param {AnalysisItem} item
 * @returns {string}
 */
function failureReasonLine(failure, item) {
  switch (failure.leg) {
    case "upload":
      return t("card.failed.reason.upload");
    case "analyze":
      return failure.backendError
        ? t("card.failed.reason.analyzeBackend")
        : item.kind === "text"
          ? t("card.failed.reason.analyzeText")
          : t("card.failed.reason.analyzePhoto");
    case "evaluate":
      return t("card.failed.reason.evaluate");
    default:
      return t("card.failed.reason.default");
  }
}

/**
 * @param {number | undefined} ms
 * @returns {string} "" under a second; otherwise e.g. "2m 5s"
 */
function formatWaited(ms) {
  if (typeof ms !== "number" || ms < 1000) return "";
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0
    ? t("date.elapsed.minutes", { minutes, seconds })
    : t("date.elapsed.seconds", { seconds });
}

function completedEvidenceCard(
  item,
  sessionCheckId,
  {
    title,
    duplicateNote = false,
    duplicateOriginalTaskId = "",
    duplicateCheckState = undefined,
    description,
    editableDescription = description,
    action,
    actionVariant = "",
    actionKind = "",
    phoneNumber = "",
    taskId = "",
    conditionId = "",
    question = null,
    metaLabel = t("card.meta.new"),
    actionAttribute = "data-analysis-action",
    actionValue = "resolve",
    includeEditDelete = true,
    readOnly = false,
    includeDelete = includeEditDelete,
    isNew = true,
    tickerTask = null,
    categorySource = null,
    createdAt = item.uploadedAt || item.createdAt || "",
    shortId = "",
    footerTimeLabel = "",
    mediaPlaceholder = false,
    titleIsSentence = false,
    filingNote = "",
    removedByRules = false,
  },
) {
  const callNumber =
    actionKind === "non_actionable_escalation" &&
    /^(?:911|311|[2-9]\d{2}-\d{3}-\d{4})$/.test(phoneNumber)
      ? phoneNumber
      : "";
  const actionClass =
    actionVariant === "outline"
      ? " analysis-card__primary--outline"
      : actionKind === "escalation"
        ? " analysis-card__primary--escalation"
        : "";
  const category = matchCategory(tickerTask) || matchCategory(categorySource);
  const headingIcon = categoryIconMarkup(
    category?.[0],
    "analysis-card__category",
  );
  const analysisId = item.analysis?.sourceAnalysis?.analysisId || "";
  const artifactId = item.analysis?.artifactId || "";
  const checkId =
    item.checkId || item.analysis?.checkId || sessionCheckId || "";
  const footerLabel = footerTimeLabel || cardTime(createdAt) || metaLabel;
  const heading = titleIsSentence ? title : sentenceCaseTitle(title);
  return html`
    <article
      class="analysis-card analysis-card--done ${removedByRules
        ? "analysis-card--removed "
        : ""}${isNew ? "analysis-card--new" : "analysis-card--standard"}"
      data-item-id="${escapeAttr(item.id || "")}"
      data-check-id="${escapeAttr(checkId)}"
      data-artifact-id="${escapeAttr(artifactId)}"
      ${category?.[0] === "graffiti" && item.kind !== "text"
        ? "data-graffiti-photo"
        : ""}
      tabindex="-1"
      data-task-id="${escapeAttr(taskId)}"
      data-analysis-id="${escapeAttr(analysisId)}"
      data-assessment-id="${escapeAttr(
        item.analysis?.assessment?.assessmentId || "",
      )}"
      data-condition-id="${escapeAttr(conditionId)}"
      data-action-kind="${escapeAttr(actionKind)}"
      data-card-title="${escapeAttr(title)}"
      data-card-description="${escapeAttr(description)}"
      data-card-edit-description="${escapeAttr(editableDescription)}"
    >
      ${removedByRules
        ? html`<div role="status" class="analysis-card__updated">
            <span class="analysis-card__updated-message"
              ><wa-icon name="check" aria-hidden="true"></wa-icon>${escapeHtml(
                t("card.removedByRules"),
              )}</span
            >
          </div>`
        : ""}
      <div class="analysis-card__panel">
        ${includeDelete
          ? html`<button
              class="btn-icon analysis-card__dismiss"
              type="button"
              aria-label="${escapeAttr(t("card.delete.aria"))}"
              data-analysis-action="delete"
            >
              <wa-icon name="xmark" aria-hidden="true"></wa-icon>
            </button>`
          : ""}
        ${statusTickerMarkup(
          question
            ? { ...(tickerTask || {}), needsAnswer: question }
            : tickerTask || {
                kind: actionKind,
                phoneNumber,
                duplicate: duplicateNote,
                duplicateCheckState,
              },
        )}
        <div class="analysis-card__layout">
          <div class="analysis-card__content">
            <p class="analysis-card__place">${escapeHtml(cardPlace(item))}</p>
            <h3>${headingIcon}${escapeHtml(heading)}</h3>
            ${duplicateNote
              ? html`<p class="analysis-card__duplicate-note">
                    ${t("duplicate.note", { issue: "\uFFFC" })
                      .split("\uFFFC")
                      .map(escapeHtml)
                      .join(
                        duplicateOriginalTaskId
                          ? html`<a
                              class="duplicate-earlier-link"
                              href="/today?issue=${escapeAttr(
                                encodeURIComponent(duplicateOriginalTaskId),
                              )}"
                              data-original-task-id="${escapeAttr(
                                duplicateOriginalTaskId,
                              )}"
                              >${escapeHtml(t("duplicate.earlierIssue"))}</a
                            >`
                          : escapeHtml(t("duplicate.earlierIssue")),
                      )}
                  </p>
                  <button
                    type="button"
                    class="btn-card"
                    data-action="duplicate"
                    data-analysis-action="duplicate"
                  >
                    ${escapeHtml(t("duplicate.view"))}
                  </button>`
              : ""}
            ${question ? "" : cardDescription(description)}
            ${question
              ? clarifyingQuestion(question, conditionId)
              : tickerTask?.answeredReceipt
                ? html`<p class="analysis-card__answered">
                    ${escapeHtml(
                      t("card.answeredReceipt", {
                        answer: tickerTask.answeredReceipt,
                      }),
                    )}
                  </p>`
                : ""}
            ${includeEditDelete && (!tickerTask || tickerTask.status === "open")
              ? html`<button
                  class="btn-card analysis-card__edit"
                  type="button"
                  data-analysis-action="edit"
                >
                  <wa-icon name="pen" aria-hidden="true"></wa-icon
                  ><span>${escapeHtml(t("card.editDetails"))}</span>
                </button>`
              : ""}
            ${!readOnly && tickerTask?.status === "in_progress"
              ? html`<button
                  type="button"
                  class="btn-outline issue-update-button analysis-card__resolve"
                  ${actionAttribute}="mark-resolved"
                >
                  ${escapeHtml(t("taskUpdate.markResolved"))}
                </button>`
              : ""}
            ${filingNote
              ? html`<p class="analysis-card__filing-note">
                  ${escapeHtml(filingNote)}
                </p>`
              : ""}
            <p class="actioncard__error" role="alert" hidden></p>
          </div>
          ${evidencePreview(item, mediaPlaceholder)}
        </div>
      </div>
      ${action
        ? html`<div class="analysis-card__action-area analysis-card__actions">
            ${["update", "view311"].includes(actionValue)
              ? html`<button
                  class="btn-card analysis-card__updates"
                  type="button"
                  ${actionAttribute}="${escapeAttr(actionValue)}"
                >
                  ${escapeHtml(
                    readOnly ? action : t("card.viewUpdates"),
                  )}<wa-icon name="chevron-right" aria-hidden="true"></wa-icon>
                </button>`
              : actionKind !== "escalation" &&
                  ["done", "resolve"].includes(actionValue)
                ? html`<button
                      class="btn-card analysis-card__check${callNumber
                        ? " analysis-card__check--phone"
                        : ""}"
                      type="button"
                      role="checkbox"
                      aria-checked="false"
                      ${actionAttribute}="${escapeAttr(actionValue)}"
                    >
                      <span
                        class="analysis-card__check-circle"
                        aria-hidden="true"
                        ><span class="analysis-card__check-tick"></span></span
                      ><span class="analysis-card__check-label"
                        >${escapeHtml(action)}</span
                      ></button
                    >${callNumber
                      ? html`<button
                          class="btn-blue analysis-card__primary analysis-card__primary--escalation analysis-card__phone"
                          type="button"
                          data-phone-number="${escapeAttr(callNumber)}"
                          ${actionAttribute}="${escapeAttr(actionValue)}"
                        >
                          ${escapeHtml(action)}
                        </button>`
                      : ""}`
                : html`<button
                    class="btn-blue analysis-card__primary${actionClass}"
                    type="button"
                    ${actionAttribute}="${escapeAttr(actionValue)}"
                  >
                    ${escapeHtml(action)}
                  </button>`}
          </div>`
        : ""}
      <footer class="analysis-card__footer">
        <span>${escapeHtml(footerLabel)}</span>
        ${shortId ? html`<span>${escapeHtml(shortId)}</span>` : ""}
      </footer>
    </article>
  `;
}

// The AI's scene label wins; the category fallbacks are rulebook text and
// render in the active language.
/**
 * "Status: detail" for a 311 route, each part shown in the active language.
 * Composed here (not in the template) so the formatter cannot split it.
 * @param {string} status
 * @param {string} [detail]
 * @param {string} [scope] key-prefix scope for the status text
 */
export function statusLine(status, detail = "", scope = "server.sf311") {
  if (!status) return "";
  const head = rulebookText(status, scope);
  return detail ? `${head}: ${rulebookText(detail, "server.sf311")}` : head;
}

// Prefer the active-locale analyzer translation when present; fall back to the
// canonical English wire fields, then rulebook text.

function displayLabel(record) {
  return (
    localizedAnalyzerText(
      record,
      record?.userFriendlyLabel,
      "user_friendly_label",
    ) ||
    record?.userFriendlyLabel ||
    record?.user_friendly_label ||
    ""
  );
}

function displayCategory(record) {
  return (
    displayLabel(record) ||
    policyText(record, "category", record?.category) ||
    policyText(record, "category", record?.analyzerCategory) ||
    policyText(record, "category", record?.canonicalCategory) ||
    ""
  );
}

function displayDescription(record) {
  return (
    localizedAnalyzerText(record, record?.description, "description") ||
    record?.description ||
    ""
  );
}

function clarifyingQuestion(question, conditionId) {
  const key = typeof question.key === "string" ? question.key : "";
  const prompt = typeof question.prompt === "string" ? question.prompt : "";
  const options = Array.isArray(question.options) ? question.options : [];
  if (!key || !prompt || !options.length) return "";
  return html`
    <div class="analysis-card__question">
      <p class="analysis-card__question-prompt">
        ${escapeHtml(policyText(question, "prompt", prompt))}
      </p>
      <div class="analysis-card__question-actions">
        ${options
          .map(
            (option) => html`
              <button
                class="analysis-card__primary"
                type="button"
                data-analysis-action="answer"
                data-answer-key="${escapeAttr(key)}"
                data-answer-value="${escapeAttr(String(option.value))}"
                data-condition-id="${escapeAttr(conditionId)}"
              >
                ${escapeHtml(rulebookOptionLabel(option))}
              </button>
            `,
          )
          .join("")}
      </div>
    </div>
  `;
}

function evidencePreview(item, placeholder = false) {
  if (placeholder && item.kind !== "text") {
    return html`<div
      class="analysis-card__media analysis-card__media--placeholder"
    >
      <wa-icon name="image" aria-hidden="true"></wa-icon>
    </div>`;
  }
  if (item.kind === "text") {
    return textPreview();
  }
  return imagePreview(item);
}

function imagePreview(item) {
  const placeName = item.placeName || t("card.place.fallback");
  const address =
    item.georeferencedAddress || item.address || item.siteAddress || "";
  const capturedAt = item.uploadedAt || item.createdAt || "";
  return html`
    <div class="analysis-card__media">
      <button
        type="button"
        data-photo-lightbox
        ${item.media ? "" : "disabled"}
        data-full-src="${escapeAttr(
          item.media ? "" : item.fullDataUrl || item.dataUrl,
        )}"
        data-photo-address="${escapeAttr(address)}"
        data-photo-time="${escapeAttr(capturedAt)}"
      >
        ${item.media
          ? capturePhoto(item, t("lightbox.image.alt"))
          : artifactPhoto({
              src: item.dataUrl,
              original: item.fullDataUrl,
              checkId: item.checkId,
              artifactId: item.evidenceArtifactId || item.analysis?.artifactId,
              alt: t("card.evidence.alt", {
                place: placeName || t("card.evidence.siteFallback"),
              }),
            })}
      </button>
    </div>
  `;
}

function textPreview() {
  return html`
    <div class="analysis-card__media analysis-card__media--text">
      <wa-icon name="file-lines" aria-hidden="true"></wa-icon>
    </div>
  `;
}

function cardPlace(record) {
  const value =
    record?.georeferencedAddress ||
    record?.siteAddress ||
    record?.address ||
    record?.placeName ||
    t("card.place.fallback");
  return (
    String(value)
      .split(/\r?\n|,/)[0]
      .trim() || t("card.place.fallback")
  );
}

function cardTime(value) {
  if (!value) return "";
  const daysAgo = pacificDaysAgo(value);
  if (daysAgo === null) return "";
  const time = formatTime(value);
  return daysAgo === 0
    ? t("card.time.today", { time })
    : t("card.time.date", { date: formatMonthDay(value), time });
}

function taskButtonLabel(task) {
  return taskActionLabel(task);
}

function actionLabel(kind) {
  if (kind === "non_actionable_escalation") return t("card.action.escalate");
  if (kind === "escalation") return t("card.action.escalate");
  if (kind === "action") return t("card.action.logAction");
  return "";
}

/**
 * @param {AnalysisItem[]} items
 * @returns {ProblemSummary}
 */
export function problemSummary(items) {
  return items.reduce(
    (summary, item) => {
      if (item.analysis?.status === "analyzing" && item.analysis.ruleReview) {
        summary.visible += item.analysis.ruleReview.concerns.filter(
          (c) => c.rating > 0,
        ).length;
        return summary;
      }
      if (item.analysis?.status !== "analyzed") return summary;
      const { hiddenConditionIds, visibleTasks, visibleConditions } =
        visibleProblemSelection(item);
      const taskConditionIds = new Set(
        visibleTasks.map((task) => task.conditionId).filter(Boolean),
      );
      const unpairedConditionCount = visibleConditions.filter(
        (condition) => !taskConditionIds.has(condition.conditionId),
      ).length;
      const visible = visibleTasks.length + unpairedConditionCount;
      summary.visible += visible;
      summary.hidden += hiddenConditionIds.size;
      return summary;
    },
    { visible: 0, hidden: 0 },
  );
}

/**
 * @param {ProblemSummary} summary
 * @returns {string}
 */
export function problemSummaryLabel({ visible, hidden }) {
  if (visible > 0) return t("analysis.summary.found", { count: visible });
  if (hidden > 0) return t("analysis.summary.allResolved");
  return t("analysis.summary.none");
}

function hiddenConditionIdSet(item) {
  return new Set(
    [
      ...pendingDeletedConditionIds({
        checkId: item.analysis?.checkId || item.checkId,
        artifactId: item.analysis?.artifactId || item.upload?.artifactId,
      }),
      ...(item.analysis?.resolvedConditionIds || []),
      ...(item.analysis?.rejectedConditionIds || []),
    ].filter(Boolean),
  );
}

/**
 * Select the exact problem units the tray should render for an analyzed item.
 * Prefer visible task cards when tasks remain; otherwise fall back to visible
 * analyzer conditions.
 * @param {AnalysisItem} item
 * @returns {VisibleProblemSelection}
 */
export function visibleProblemSelection(item) {
  const hiddenConditionIds = hiddenConditionIdSet(item);
  const visibleTasks = (item.analysis?.tasks || []).filter(
    (task) => !hiddenConditionIds.has(task.conditionId),
  );
  const visibleConditions = (item.analysis?.conditions || []).filter(
    (condition) => !hiddenConditionIds.has(condition.conditionId),
  );
  return { hiddenConditionIds, visibleTasks, visibleConditions };
}

/**
 * The success sentence with its emphasised ending spliced in at the
 * {resolved} placeholder, so translators see one whole sentence.
 * @returns {string}
 */
function successDialogCopy() {
  const resolved = html`<span
    >${escapeHtml(t("analysis.successDialog.resolved"))}</span
  >`;
  return t("analysis.successDialog.text")
    .split("{resolved}")
    .map((part) => escapeHtml(part))
    .join(resolved);
}

/**
 * The delete / edit / progress / success dialogs every analysis card action
 * uses. Rendered once per host element; the hosts wire the buttons.
 */
export const analysisDialogs = () => html`
  <dialog
    class="analysis-dialog"
    id="analysis-delete-dialog"
    aria-labelledby="analysis-delete-title"
    aria-describedby="analysis-delete-copy"
  >
    <form class="analysis-dialog__card" method="dialog">
      <div class="analysis-delete-loading" role="status">
        <wa-spinner aria-hidden="true"></wa-spinner>
        ${escapeHtml(t("analysis.deleteDialog.loading"))}
      </div>
      <div class="analysis-dialog__copy">
        <h2 class="analysis-dialog__title" id="analysis-delete-title"></h2>
        <p class="analysis-dialog__text" id="analysis-delete-copy"></p>
        <p class="analysis-dialog__error" id="analysis-delete-error" hidden></p>
      </div>
      <div class="analysis-dialog__actions">
        <button
          class="analysis-dialog__button analysis-dialog__button--danger"
          id="analysis-delete-confirm"
          type="button"
        >
          ${escapeHtml(t("common.delete"))}
        </button>
        <button class="analysis-dialog__button" type="submit">
          ${escapeHtml(t("common.cancel"))}
        </button>
      </div>
    </form>
  </dialog>

  <dialog
    class="analysis-dialog"
    id="analysis-success-dialog"
    aria-labelledby="analysis-success-title"
    aria-describedby="analysis-success-copy"
  >
    <form class="analysis-dialog__card" method="dialog">
      <div class="analysis-dialog__copy">
        <h2 class="analysis-dialog__title" id="analysis-success-title">
          ${escapeHtml(t("analysis.successDialog.title"))}
        </h2>
        <p class="analysis-dialog__text" id="analysis-success-copy">
          ${successDialogCopy()}
        </p>
      </div>
      <div class="analysis-dialog__actions">
        <button
          class="analysis-dialog__button analysis-dialog__button--success"
          type="submit"
        >
          ${escapeHtml(t("common.continue"))}
        </button>
        <button
          class="analysis-dialog__button"
          id="analysis-success-undo"
          type="button"
        >
          ${escapeHtml(t("common.undo"))}
        </button>
      </div>
    </form>
  </dialog>
`;

function historyCard(task, readOnly = false) {
  const title =
    displayCategory(task) ||
    policyText(task, "label", task.label) ||
    t("card.title.fallback");
  const entered = historyEnteredAt(task);
  const media = taskMediaUrl(task);
  return html`<article
    class="analysis-card analysis-card--history"
    data-task-id="${escapeAttr(task.taskId)}"
  >
    <button
      class="btn-card history-card__row"
      type="button"
      data-action="update"
    >
      <span class="history-card__photo"
        >${media || task.evidence?.kind === "photo"
          ? artifactPhoto({
              src: media,
              original: task.mediaUrl,
              checkId: task.checkId,
              artifactId: taskMediaArtifactId(task),
            })
          : task.evidence?.kind === "text"
            ? html`<wa-icon name="file-lines" aria-hidden="true"></wa-icon>`
            : html`<span
                class="history-card__unknown"
                aria-hidden="true"
              ></span>`}</span
      >
      <span class="history-card__copy"
        >${statusTickerMarkup(task, { history: true })}
        <span class="history-card__title"
          >${escapeHtml(sentenceCaseTitle(title))}</span
        ><span class="history-card__time"
          >${escapeHtml(
            entered
              ? formatMonthDay(entered) + ", " + formatTime(entered)
              : t("card.history.unknownDate"),
          )}${historyDuration(task)
            ? html` · ${escapeHtml(historyDuration(task))}`
            : ""}</span
        ></span
      >
      <wa-icon name="chevron-right" aria-hidden="true"></wa-icon>
    </button>
    ${task.proofAddedAt && task.autoProofUpdateId
      ? html`<div class="history-card__proof history-card__auto-proof">
          ${escapeHtml(t("taskUpdate.autoProof"))}
          ${readOnly
            ? ""
            : html`<button
                class="btn-link"
                type="button"
                data-action="undo-auto-proof"
              >
                ${escapeHtml(t("common.undo"))}
              </button>`}
        </div>`
      : ""}
    ${!readOnly && needsResolutionProof(task)
      ? html`<div class="history-card__proof">
          <button
            type="button"
            class="btn-outline issue-update-button analysis-card__resolve"
            data-action="add-proof"
          >
            ${escapeHtml(t("taskUpdate.addProof"))}
          </button>
        </div>`
      : ""}
  </article>`;
}

/** Persisted recovery drives presentation independently of the last failure.
 * @param {AnalysisItem} item @param {string} mode
 */
function recoveryCard(item, mode) {
  const saved = item.analysis?.localSaveConfirmed;
  const stage = item.analysis?.recovery?.stage;
  const key =
    mode === "offline"
      ? saved
        ? "card.recovery.offline"
        : "card.recovery.unsaved"
      : stage === "evaluate"
        ? "card.recovery.retryGuidance"
        : ["analyze", "observe", "restart"].includes(stage)
          ? "card.recovery.observing"
          : "card.recovery.retryUpload";
  return html`<article
    class="analysis-card analysis-card--waiting analysis-card--new"
    data-item-id="${escapeAttr(item.id || "")}"
  >
    <div class="analysis-error__body">
      <p role="status">
        ${escapeHtml(
          mode === "retrying" ? t(key).replace(/[.…]+$/u, "") : t(key),
        )}${mode === "retrying" ? animatedEllipsis() : ""}
      </p>
      ${evidencePreview(item)}
    </div>
  </article>`;
}
