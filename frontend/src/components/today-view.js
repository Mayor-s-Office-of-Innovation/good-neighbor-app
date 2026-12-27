import { containMenus } from "../lib/menu-viewport.js";
import { installHomeInteractionGuard } from "../services/home-interaction.js";
import { installHomeRefresh } from "../services/home-refresh.js";
import { reconcileHomeResults } from "./home-card-reconcile.js";
import { showInlineError } from "./error-notice.js";
import {
  loadPendingQuestionItems,
  mergePendingQuestionItems,
  reconcileLocalGuidance,
} from "../services/pending-guidance.js";
import { duplicateUiEnabled } from "../services/feature-flags.js";
import { animatedEllipsis } from "../lib/ellipsis.js";
import {
  projectDuplicateTasks,
  duplicateCounts,
} from "../domain/duplicate-issues.js";
import {
  observeDuplicateTasks,
  invalidateDuplicateIssues,
} from "../services/duplicate-invalidation.js";
import { watchDuplicateIssues } from "../services/duplicate-issues.js";
import { watchQueued311Filings } from "../services/queued-311-filings.js";
import { openDuplicateIssue } from "./duplicate-issue-launcher.js";
import {
  toggleCardCompletion,
  completeCardAction,
  isCompletingAnalysisCard,
  slideCompletedCard,
  holdCompletionCard,
} from "./analysis-card-completion.js";
import { taskCardTitle } from "../domain/task-title.js";
import { groupHistory } from "../domain/task-history.js";
import { restorePhoneCompletionErrors } from "../services/phone-completion.js";
import { statusTicker } from "../domain/status-ticker.js";
/*
  today-view — the home hub (the screen with the "Perimeter check" button).

  One always-on screen (no due/up-to-date fork), driven by real data. When we have
  the data, it shows a timestamp for the last check, the current issue count,
  and the site's real TASK# worklist. Cards carry the task's own action buttons,
  wired to the completion endpoint.

  311 filing is a backend app action: explicit escalation buttons file during
  completion, while action/non-actionable escalation rules may file silently when
  tasks are created. Markup lives in today-view.templates.js; this file owns
  state, data loading, and DOM wiring.
*/
import "./today-view.css";
import {
  show311FilingToast,
  show311ErrorToast,
  showActionSaveErrorToast,
  showAnswerSaveErrorToast,
  showDeleteErrorToast,
  showSiteCatalogErrorToast,
  showSiteSwitchBlockedToast,
  showSiteSwitchErrorToast,
} from "../state/toasts.js";
import {
  onDeletionsChange,
  isTaskPendingDeletion,
  pendingDeletedConditionIds,
} from "../state/pending-deletions.js";
import {
  deleteAnalysisCard,
  openCardDeletion,
  isDeletingAnalysisCard,
} from "./analysis-card-deletion.js";
import { navigate, forceNextRouteTransition } from "../router.js";
import { awaitOverlayUnwind, openOverlayDialog } from "../dialog-history.js";
import { announceScreenHeading } from "../screen-focus.js";
import {
  clearSiteSession,
  countUnsentWork,
  getSite,
  hasAdminAccess,
  listBoundSites,
} from "../db.js";
import { retireHandoff } from "../services/session-handoff.js";
import {
  createTaskUpdate,
  fetchHome,
  submitConditionAnswers,
  get311RequestDetails,
  getAssessmentGuidance,
} from "../services/api.js";
import {
  answerAnalysisQuestion,
  retryEvidenceItem,
  removeEvidenceItem,
} from "../services/photo-analysis.js";
import { adaptCheckHeader } from "../domain/check-adapter.js";
import {
  HOME_TABS,
  displayTaskId,
  hasProblemResults,
  homeTabForStatus,
  homeTaskStatus,
  isNewHomeTask,
  isOutsideSiteRadius,
  isStalePendingSession,
  lastLogSummary,
  needsResolutionProof,
  newestBlueCheckGroup,
  newestTaskEntriesFirst,
  normalizedHomeTab,
  relativeDay,
  sessionProblemItemHasBackendCards,
  splitSiteIdentity,
  taskArtifactIdSet,
  taskArtifactIds,
  taskCheckGroupId,
  taskCreatedAt,
  timeOf,
  uniqueTasks,
  visibleTaskEntriesForHydration,
} from "../domain/home-tasks.js";
import {
  hydrateTaskEvidence,
  mergeHydratedTasks,
  needsTaskEvidenceHydration,
} from "../services/task-evidence.js";
import {
  clearTaskStatusOverrides,
  repairSeparatedTaskStatusOverrides,
  readTaskStatusOverrides,
  writeTaskStatusOverrides,
} from "../state/task-status-overrides.js";
import { requestId, setBusy, setDialogError } from "../lib/dialog-controls.js";
import {
  missingConditionMessage,
  problemFromCard,
  rejectProblemCondition,
} from "./analysis-problem-actions.js";
import {
  appActionFailureMessage,
  canRetry311Filing,
  filing311State,
  isAccepted311Filing,
} from "../domain/task-actions.js";
import {
  getCurrentCheck,
  hasDraft,
  loadFinishedChecks,
  loadSubmitted,
  onCheckSessionChange,
  clearSubmittedSession,
  discardInMemorySession,
  pauseCheck,
  rejectConditionLocally,
  resolveConditionLocally,
} from "../state/check-session.js";
import {
  analysisActionPriority,
  sortAnalysisCards,
  taskAnalysisCard,
} from "./analysis-results.templates.js";
import {
  errorView,
  heroBlock,
  homeResults,
  homeShell,
  homeSkeleton,
  summaryBlock,
} from "./today-view.templates.js";
import { TaskSheets } from "./task-sheets.js";
import {
  merge311Statuses,
  submitted311Requests,
  taskWith311Status,
} from "../domain/task-311-status.js";
import "./site-switcher.js";
import "./location-dialog.js";
import { fetchProviderSites } from "../services/provider-sites.js";
import { switchToBoundSite } from "../services/site-switch.js";
import { t } from "../i18n/i18n.js";
import { policyText, rulebookText } from "../i18n/rulebook.js";
import {
  finishQuestionAnswerFocus,
  setQuestionAnswerBusy,
  showQuestionAnswerUpdated,
} from "./analysis-answer-controls.js";
import {
  finalizeCaptureScorecardInBackground,
  restoreFinalizationNotices,
} from "../services/submit-check.js";
import { isConnectionFailure } from "../services/photo-analysis.js";
import { getHomeSnapshot, saveHomeSnapshot } from "../db.js";
import {
  getSiteCheckDeviceLocation,
  getLastDeviceLocation,
  onDeviceLocationChange,
  refreshGrantedDeviceLocation,
  startCaptureDeviceLocation,
} from "../services/device-location.js";

/**
 * The outgoing home element's last rendered state, captured on unmount and
 * painted synchronously by the next element to mount. app-root mounts a
 * fresh element for every navigation and this screen paints only after its
 * data chain resolves, so a route transition arriving here otherwise
 * snapshots a blank work list and pops the content in after the slides.
 * One snapshot; cleared when an element unmounts with nothing rendered.
 * Keys mirror the adopting instance fields: model, homeFilter,
 * historyGrouping, taskOverrides, hasPerimeterDraft, site, siteId,
 * providerName, providerSites, providerSitesStatus, boundSites,
 * task311Statuses, duplicateLinks.
 * @type {Record<string, any> | null}
 */
let lastHomeState = null;

/** @param {TodayView} view */
function stashHomeState(view) {
  lastHomeState = view._homeModel
    ? {
        model: view._homeModel,
        homeFilter: view._homeFilter,
        historyGrouping: view._historyGrouping,
        taskOverrides: view._taskOverrides,
        confirmedTasks: new Map(view._confirmedTasks),
        hasPerimeterDraft: view._hasPerimeterDraft,
        site: view._site,
        siteId: view._siteId,
        providerName: view._providerName,
        providerSites: view._providerSites,
        providerSitesStatus: view._providerSitesStatus,
        boundSites: view._boundSites,
        task311Statuses: view._311StatusByTaskId,
        duplicateLinks: new Map(view._duplicateLinks),
        remainingStatus: view._remainingStatus,
        tabCountSnapshot: view._tabCountSnapshot,
      }
    : null;
}

// Home reads its lists through GET /v1/home in two tiers on a cold open. The
// first paint waits only for the check list and the open worklist (what the
// To-do tab shows); the In-progress / History lists are the second request,
// right after the first render, so the ever-growing completed list is never
// on the first paint's critical path. Refreshes read everything in one
// request. A cross-list action expires the second tier — see
// _expireRemainingLists.
const FIRST_PAINT_SECTIONS = ["checks", "open"];
const REMAINING_STATUSES = ["in_progress", "completing", "completed"];
// Page sizes for the Home reads; the same the per-list routes used.
const HOME_LIMITS = { checksLimit: 30, tasksLimit: 50 };

// The stash belongs to one site session and must never paint for the next
// one: sign-out and re-binding replace the device's binding in the same
// document (app-root re-renders setup, then `sitebound` navigates back to
// /today). A bound-site switch is a full `location.assign` reload, so the
// module state is already fresh there. Both events bubble to window
// (site-setup dispatches `sitebound` with bubbles: true).
if (typeof window !== "undefined") {
  window.addEventListener("authsignout", () => {
    lastHomeState = null;
  });
  window.addEventListener("sitebound", () => {
    lastHomeState = null;
  });
}

/**
 * The most recently started check header (any status), in UI shape.
 * @param {any[] | undefined} checks
 */
function latestStarted(checks) {
  return (checks || [])
    .map(adaptCheckHeader)
    .sort((a, b) =>
      String(b.startedAt || "").localeCompare(String(a.startedAt || "")),
    )[0];
}

/**
 * Submitted check headers from GET /v1/checks, newest first, in UI shape.
 * @param {any[] | undefined} checks
 */
function submittedChecks(checks) {
  return (checks || [])
    .map((h) => adaptCheckHeader(h))
    .filter((c) => c.status === "submitted")
    .sort((a, b) => (b.submittedAt || "").localeCompare(a.submittedAt || ""));
}

/** Server-relevant session changes; progress and duplicate projections stay local.
 * @param {any} session
 */
function sessionRefreshKey(session) {
  return JSON.stringify([
    session?.id,
    session?.status,
    (session?.items || []).map((item) => [
      item.id,
      item.analysis?.status === "analyzed"
        ? item.analysis?.sourceAnalysis?.analysisId || "analyzed"
        : null,
      item.analysis?.assessment?.assessmentId,
      item.analysis?.assessment?.assessmentRevision,
    ]),
  ]);
}

class TodayView extends HTMLElement {
  _wiredCards = new WeakSet();
  _wiredTabs = new WeakSet();
  _savedActionReceipts = new Set();
  /** @type {Map<string, string>} */
  _answerReceipts = new Map();
  constructor() {
    super();
    this._cardDeletedHandler = (event) => {
      if (!this._deferredDeletionRender) return;
      this._deferredDeletionRender = false;
      if (event.target === this) return;
      this._focusAfterRender = "home-primary-control";
      void this.connectedCallback();
    };
    this._focusAfterRender = null;
    this._homeModel = null;
    /** @type {Promise<void> | null} */
    this._homeRefresh = null;
    this._taskListFreshness = new Map();
    this._tabRefreshes = new Map();
    /** @type {string} */
    this._pullRefreshState = "idle";
    this._pullRefreshId = 0;
    this._pullRefreshPromise = null;
    /** @type {(() => "pending" | "loaded" | "error") | null} */
    this._tabListStatus = null;
    /** @type {{ promise: Promise<void> | null } | null} */
    this._tabRefreshBatch = null;
    this._tabRefreshEpoch = 0;
    this._homeRefreshQueued = false;
    this._homeRefreshGeneration = 0;
    /** @type {Promise<void> | null} */
    this._remainingRefresh = null;
    this._remainingRefreshQueued = false;
    /**
     * Cards with a non-checklist action in flight (the 311 filing, 5–20 s),
     * by task id: `_applyBusyCards` restores their busy state after any
     * repaint during the request, so renders are never held for them.
     * @type {Map<string, { action?: string, label?: string }>}
     */
    this._busyCards = new Map();
    this._hydrationGeneration = 0;
    this._answeringConditionIds = new Set();
    this._settingsMenuOpen = false;
    // A destination's Back button returns to the menu, not a bare home
    // screen: it leaves this one-shot flag before navigating back.
    try {
      if (sessionStorage.getItem("gnp-reopen-settings")) {
        sessionStorage.removeItem("gnp-reopen-settings");
        this._settingsMenuOpen = true;
      }
    } catch {
      /* storage unavailable: open as a plain home screen */
    }
    /** @type {any} the persistent <site-switcher>, created on first render */
    this._siteSwitcher = null;
    this._providerSites = [];
    this._providerSitesStatus = "idle";
    this._boundSites = [];
    this._providerName = "";
    this._logoutDialog = null;
    this._logoutDialogOpen = false;
    this._logoutPending = false;
    this._logoutError = "";
    /** @type {{ checks?: number, careLogs?: number }} */
    this._logoutUnsent = {};
    this._deviceLocation = getLastDeviceLocation();
    this._locationUnsub = null;
    /** @type {any} the persistent <location-dialog>, created on first render */
    this._locationDialog = null;
    /** @type {{ flowType: string, launcher: EventTarget | null } | null} capture waiting on the prompt */
    this._locationPrompt = null;
    this._pendingLocationRender = false;
    /** A home paint held while a native dialog in the subtree was open. */
    this._pendingDialogRender = false;
    this._startingCapture = false;
    /** @type {TaskSheets | null} the 311 and updates sheets, created on first use */
    this._sheets = null;
    /** @type {Map<string, import("../domain/task-311-status.js").Ticket311State>} */
    this._311StatusByTaskId = new Map();
    this._311StatusGeneration = 0;
    this._refresh311OnReturn = () => {
      void this._refreshHomeLists(30_000);
      if (
        this.isConnected &&
        document.visibilityState !== "hidden" &&
        navigator.onLine !== false &&
        Date.now() - (this._last311ReturnRefresh || 0) >= 60_000
      ) {
        this._last311ReturnRefresh = Date.now();
        this._refresh311Statuses();
      }
    };
    this._checksRefreshTimer = null;
    this._duplicateLinks = new Map();
    this._duplicateCloseHandler = () => {
      if (!document.querySelector("dialog[open]")) this._flushDialogRender();
      if (
        this._duplicatesNeedRender &&
        this.isConnected &&
        this._homeModel &&
        !document.querySelector("dialog[open]")
      ) {
        this._duplicatesNeedRender = false;
        this._renderHome(this._homeModel);
      }
    };
  }

  disconnectedCallback() {
    this._stopMenuContainment?.();
    this._stopMenuContainment = null;
    this._pullRefreshId++;
    this._pullRefreshState = "idle";
    this._pullRefreshPromise = null;
    this._stopHomeRefresh?.();
    this._stopHomeRefresh = null;
    this._interactionGuard?.dispose();
    this._interactionGuard = null;
    this._backgroundRefreshPromise = null;
    this._lastBackgroundRefresh = 0;
    this._backgroundFailures = 0;
    this._nextBackgroundRefresh = 0;
    clearInterval(this._checksRefreshTimer);
    this._checksRefreshTimer = null;
    this._tabRefreshEpoch++;
    this._tabRefreshes.clear();
    this._remainingRefresh = null;
    this._remainingRefreshQueued = false;
    this._homeRefreshGeneration++;
    this._homeRefreshQueued = false;
    this._homeRefresh = null;
    this._remainingGeneration = (this._remainingGeneration || 0) + 1;
    window.removeEventListener("focus", this._refresh311OnReturn);
    this._stopQueued311?.();
    this._queued311Key = "";
    document.removeEventListener("visibilitychange", this._refresh311OnReturn);
    this._stopDuplicates?.();
    this._stopDuplicates = null;
    if (this._skeletonTabClick) {
      this.removeEventListener("click", this._skeletonTabClick);
      this._skeletonTabClick = null;
    }
    document.removeEventListener("close", this._duplicateCloseHandler, true);
    window.removeEventListener("phonecompletionsaved", this._phoneSaved);
    this._deletionUnsub?.();
    this._deletionUnsub = null;
    this._sessionUnsub?.();
    this._sessionUnsub = null;
    window.removeEventListener("online", this._onlineReload);
    this._onlineReload = null;
    this.removeEventListener("analysiscarddeleted", this._cardDeletedHandler);
    document.removeEventListener("click", this._actionMenuDocumentClick);
    this._actionMenuDocumentClick = null;
    this._locationUnsub?.();
    this._locationUnsub = null;
    // Hand the freshly rendered state to the next element to mount, so route
    // transitions never snapshot a blank screen (see lastHomeState).
    stashHomeState(this);
  }

  connectedCallback() {
    this._stopMenuContainment ??= containMenus(this, (menu) => {
      if (menu.matches(".home-settings-menu")) this._removeSettingsMenu();
    });
    this._interactionGuard ??= installHomeInteractionGuard(this, () =>
      this._flushDialogRender(),
    );
    this._stopHomeRefresh ??= installHomeRefresh(this, () =>
      this._refreshFromPull(),
    );
    this._checksRefreshTimer ??= setInterval(() => {
      void this._refreshHomeLists(60_000);
    }, 60_000);
    if (this._homeRefresh) {
      this._homeRefreshQueued = true;
      return this._homeRefresh;
    }
    const generation = this._homeRefreshGeneration;
    const run = async () => {
      do {
        this._homeRefreshQueued = false;
        try {
          await this._loadHome(generation);
        } catch (error) {
          // An already-requested refresh may recover from a failed local read.
          // Do not retry on our own, or discard that explicit queued request.
          if (
            !this._homeRefreshQueued ||
            generation !== this._homeRefreshGeneration
          )
            throw error;
        }
      } while (
        this._homeRefreshQueued &&
        generation === this._homeRefreshGeneration
      );
    };
    const pending = run().finally(() => {
      if (this._homeRefresh === pending) this._homeRefresh = null;
    });
    this._homeRefresh = pending;
    return pending;
  }

  /** @param {number} generation */
  async _loadHome(generation) {
    const guidanceGeneration = (this._guidanceGeneration =
      (this._guidanceGeneration || 0) + 1);
    this._taskListFreshness.clear();
    this._tabRefreshEpoch++;
    this._tabRefreshes.clear();
    window.addEventListener("focus", this._refresh311OnReturn);
    document.addEventListener("visibilitychange", this._refresh311OnReturn);
    document.addEventListener("close", this._duplicateCloseHandler, true);
    if (!this._phoneSaved)
      this._phoneSaved = () => {
        void this.connectedCallback();
      };
    window.addEventListener("phonecompletionsaved", this._phoneSaved);
    if (isDeletingAnalysisCard(this) || isCompletingAnalysisCard(this)) {
      this._deferredDeletionRender = true;
      return;
    }
    if (!this._deletionUnsub) {
      this._deletionUnsub = onDeletionsChange((status) => {
        if (!this.isConnected) return;
        if (status === "saved") {
          this._expireRemainingLists();
          void this.connectedCallback();
        } else if (this._homeModel) this._renderHome(this._homeModel);
      });
    }
    if (!this._locationUnsub) {
      this._locationUnsub = onDeviceLocationChange((location) => {
        this._deviceLocation = location;
        if (this.isConnected && this._homeModel) {
          this._renderHome(this._homeModel, { preserveInteraction: true });
        }
      });
      void refreshGrantedDeviceLocation();
    }
    if (!this._sessionUnsub) {
      // One key per check: finished checks uploading in the background emit
      // their own changes alongside the one on screen.
      const refreshKeys = new Map();
      const initial = getCurrentCheck();
      refreshKeys.set(initial?.id, sessionRefreshKey(initial));
      this._sessionUnsub = onCheckSessionChange((session) => {
        if (session?.status === "in-progress") return;
        if (
          this._homeModel &&
          this._homeModel.pendingSession?.id === session?.id
        ) {
          this._renderHome({ ...this._homeModel, pendingSession: session });
        }
        const nextKey = sessionRefreshKey(session);
        if (nextKey === refreshKeys.get(session?.id)) return;
        refreshKeys.set(session?.id, nextKey);
        // A background check only matters to home once it is the one shown.
        if (
          session &&
          session !== getCurrentCheck() &&
          this._homeModel?.pendingSession?.id !== session.id
        )
          return;
        if (!this._answeringConditionIds.size) void this.connectedCallback();
      });
    }
    if (!this._onlineReload) {
      // Offline home is a saved snapshot: reload the live lists on reconnect.
      this._onlineReload = () => {
        this._reconnectRefreshNeeded = true;
        void this._refreshHomeLists(0);
      };
      window.addEventListener("online", this._onlineReload);
    }

    // Refreshing a completed card is not a new screen arrival. Re-focusing
    // the heading after that refresh would scroll the worklist to the top.
    // A restored snapshot IS an arrival (the outgoing element stashed its
    // state on unmount), and it must paint synchronously: the route
    // transition snapshots this screen the moment the swap callback returns,
    // before the data chain's first await lands. The chain below still
    // refetches everything and re-renders.
    const requestedFilter = new URLSearchParams(window.location.search).get(
      "filter",
    );
    const restoring = !this._homeModel && lastHomeState != null;
    const announceArrival = !this._homeModel || restoring;
    if (restoring)
      this._restoreHomeState(
        /** @type {any} */ (lastHomeState),
        requestedFilter,
      );
    const previousSiteId = this._siteId;
    const site = await getSite();
    if (generation !== this._homeRefreshGeneration) return;
    this._site = site;
    this._siteId =
      this._site.siteId || this._site.providerSiteId || this._site.id;
    if (previousSiteId && previousSiteId !== this._siteId) {
      this._stopDuplicates?.();
      this._stopDuplicates = null;
      this._stopQueued311?.();
      this._queued311Key = "";
      this._duplicateLinks = new Map();
      this._confirmedTasks = new Map();
    }
    // First arrival with nothing to show yet: paint the chrome and placeholder
    // cards from the stored site record now, so first contentful paint does
    // not wait on the worklist round trip below. A refresh (model present)
    // or a restored snapshot already has real content on screen.
    if (!this._homeModel && !restoring) this._renderSkeleton(requestedFilter);
    // What the switcher showed before this load; the catalog callback below
    // re-renders only when the new catalog differs from it.
    const catalogBefore = JSON.stringify([
      this._providerSitesStatus,
      this._providerName,
      this._providerSites,
    ]);
    this._providerSitesStatus = "loading";
    // The provider catalog only feeds the site switcher and the location
    // prompt, so it does not gate the first paint: it is requested alongside
    // the worklist and applied when it lands, re-rendering the switcher from
    // its "loading" state. Neither read can reject — a failed catalog is a
    // switcher state, and a failed bindings read must not take the worklist
    // down with it. The latter stays `null` (unknown) rather than an empty
    // list so a switch re-reads it instead of treating every bound site as
    // unbound.
    const bindingsRevision = this._bindingsRevision;
    const catalogLoad = Promise.all([
      fetchProviderSites().catch((error) => {
        console.error("listProviderSites failed", error);
        showSiteCatalogErrorToast();
        return null;
      }),
      listBoundSites().catch((error) => {
        console.error("listBoundSites failed", error);
        return null;
      }),
    ]);

    const active = getCurrentCheck();
    // An in-progress draft no longer re-enters capture from home: capture
    // lives on its own route (/check, /problem) and home stays the worklist.
    // A failed local read must not strand the skeleton: no pending session
    // is the safe reading, and the worklist load below carries on.
    let pendingSession =
      active && active.status === "capture-complete"
        ? active
        : await loadSubmitted().catch((err) => {
            console.error("loadSubmitted failed", err);
            return null;
          });
    // Legacy-stage records (uploading/analyzing/submitted) are unreachable now —
    // clear them instead of letting them linger in the review store forever.
    if (pendingSession && pendingSession.status !== "capture-complete") {
      await clearSubmittedSession(pendingSession.id);
      pendingSession = null;
    }

    // The check list and the open worklist are read from the backend on load
    // (AP6/AP10) in one request, GET /v1/home?sections=checks,open, newest
    // first, adapted to the UI record shape. Online-only: on failure show an
    // error, not a crash. Only those two gate the first paint: the open list
    // is all the default To-do tab shows, and the In-progress and History
    // lists (the slowest read is the ever-growing completed list) load in a
    // second request right after the first render — see _loadRemainingTasks.
    let submitted, tasks, latestStartedCheck, pendingQuestions, rawChecks;
    let pendingGuidanceFailed = false;
    void catalogLoad.then(([catalog, bindings]) => {
      if (generation !== this._homeRefreshGeneration) return;
      this._providerSitesStatus = catalog ? "loaded" : "error";
      this._providerSites = catalog?.sites || [];
      this._providerName =
        catalog?.providerName || this._site.providerName || "";
      if (this._bindingsRevision === bindingsRevision)
        this._boundSites = bindings;
      // Landed after the paint with something new: refresh the switcher and
      // identity in place. (A refresh whose catalog is unchanged, or a cold
      // open the catalog beat, needs no extra render.)
      const catalogAfter = JSON.stringify([
        this._providerSitesStatus,
        this._providerName,
        this._providerSites,
      ]);
      if (this._homeModel && catalogAfter !== catalogBefore)
        this._renderHome(this._homeModel, { preserveInteraction: true });
    });
    try {
      const home = await fetchHome({
        ...HOME_LIMITS,
        sections: FIRST_PAINT_SECTIONS,
      });
      if (generation !== this._homeRefreshGeneration) return;
      // A failed checks or open section is the error screen, as a failed
      // request for either was before.
      if (!home.checks?.ok || !home.tasks?.open?.ok)
        throw new Error("home: checks or open worklist unavailable");
      const checks = home.checks.items || [];
      this._taskListFreshness.set("open", Date.now());
      tasks = uniqueTasks(home.tasks.open.items || []);
      // Historical recovery is a second tier. Cached online questions are not
      // actionable until revalidated; offline snapshots remain available.
      pendingQuestions = [];
      // In-progress and History show a placeholder and the tab counts stay
      // hidden until the second request lands. Old cards are never shown.
      this._remainingStatus = "pending";
      rawChecks = checks;
      latestStartedCheck = latestStarted(checks);
      submitted = submittedChecks(checks);
      this._offline = null;
    } catch (err) {
      if (generation !== this._homeRefreshGeneration) return;
      console.error("home load failed", err);
      // No connection: show the last saved lists (or empty ones) so Start
      // check and checks waiting to upload stay reachable. Other failures
      // keep the error screen.
      if (!isConnectionFailure(err)) {
        this._renderError();
        return;
      }
      const snapshot = await getHomeSnapshot(this._siteId).catch(() => null);
      if (generation !== this._homeRefreshGeneration) return;
      this._offline = true;
      latestStartedCheck = latestStarted(snapshot?.checks);
      submitted = submittedChecks(snapshot?.checks);
      tasks = uniqueTasks(snapshot?.tasks || []);
      pendingQuestions = snapshot?.pendingQuestions || [];
      this._remainingStatus = "error";
    }

    const last = submitted[0];
    let effectivePendingSession =
      pendingSession && pendingSession.status === "capture-complete"
        ? pendingSession
        : null;

    if (
      !this._offline &&
      effectivePendingSession?.status === "capture-complete" &&
      !effectivePendingSession.scorecardDone
    ) {
      finalizeCaptureScorecardInBackground(effectivePendingSession.id, {
        expectedArtifacts: effectivePendingSession.expectedArtifacts,
      });
    }

    if (generation !== this._homeRefreshGeneration) return;
    this._taskOverrides = readTaskStatusOverrides();
    this._homeFilter =
      this._homeFilter || normalizedHomeTab(requestedFilter || "");
    // A background refresh keeps the open dialog mounted; keep its selection too.
    if (
      previousSiteId !== this._siteId ||
      !this.querySelector?.(".analysis-dialog[open]")
    )
      this._activeProblem = null;
    this._hasPerimeterDraft = await hasDraft("perimeter");
    if (generation !== this._homeRefreshGeneration) return;
    if (!duplicateUiEnabled()) this._duplicateLinks = new Map();
    const model = {
      last,
      checks: submitted,
      latestStartedCheck,
      tasks,
      pendingSession: effectivePendingSession,
      pendingQuestions,
      pendingGuidanceFailed,
      pendingGuidanceLoading: !this._offline,
      localGuidancePending: !this._offline,
    };
    this._renderHome(model);
    if (!this._offline)
      this._pendingGuidanceLoad = this._loadHomeGuidance(
        model,
        generation,
        guidanceGeneration,
        rawChecks,
      ).catch((error) => {
        console.error("guidance reconciliation failed", error);
        if (
          generation === this._homeRefreshGeneration &&
          guidanceGeneration === this._guidanceGeneration
        )
          this._renderHome({
            ...this._homeModel,
            pendingGuidanceLoading: false,
            pendingGuidanceFailed: true,
          });
      });
    // Evidence hydration is for the cards on screen now. The duplicate watcher
    // (a poll) and the 311 status batch wait for the complete list, so each
    // starts once per load: here when the remaining lists were reused, else
    // in _loadRemainingTasks.
    if (this._offline) {
      if (announceArrival) announceScreenHeading(this, ".home-identity__site");
      return;
    }
    void this._hydrateVisibleHomeTasks();
    this._startRemainingLoad();
    if (announceArrival) announceScreenHeading(this, ".home-identity__site");
  }

  /** Load recovery independently of live tasks; stale generations never publish. */
  async _loadHomeGuidance(
    initialModel,
    generation,
    guidanceGeneration,
    rawChecks,
  ) {
    const siteId = this._siteId;
    const current = () =>
      generation === this._homeRefreshGeneration &&
      siteId === this._siteId &&
      guidanceGeneration === this._guidanceGeneration;
    let model = initialModel;
    const publish = (patch) => {
      if (!current()) return;
      model = { ...model, ...(this._homeModel || {}), ...patch };
      this._renderHome(model, { preserveInteraction: true });
    };
    const localItems = this._sessionItems(initialModel.pendingSession);
    const confirmedItems = [...(this._confirmedTasks?.values() || [])]
      .filter((task) => task.assessmentId)
      .map((task) => ({
        id: `confirmed:${task.taskId}`,
        analysis: {
          status: "analyzed",
          assessment: { assessmentId: task.assessmentId },
          tasks: [task],
        },
      }));
    const local = reconcileLocalGuidance(
      [...localItems, ...confirmedItems],
      current,
    ).then((validated) => {
      const localIds = new Set(localItems.map((item) => item.id));
      const items = validated.filter((item) => localIds.has(item.id));
      if (!current()) return;
      const tasks = uniqueTasks([
        ...validated.flatMap((item) => item.analysis?.tasks || []),
        ...(this._homeModel || model).tasks,
      ]);
      for (const confirmed of confirmedItems) {
        const saved = validated.find((item) => item.id === confirmed.id);
        for (const task of confirmed.analysis.tasks)
          if (
            !saved?.analysis.tasks?.some(
              (current) => current.taskId === task.taskId,
            )
          )
            this._confirmedTasks.delete(task.taskId);
      }
      this._reconcileConfirmedTasks(tasks, true);
      publish({
        tasks,
        pendingSession: initialModel.pendingSession
          ? { ...initialModel.pendingSession, items }
          : null,
        localGuidancePending: false,
      });
    });
    // Observe both failures immediately, while rendering each successful page.
    const history = loadPendingQuestionItems(
      (items) => publish({ pendingQuestions: items }),
      current,
    );
    const results = await Promise.allSettled([local, history]);
    if (!current()) return;
    const failed = results.some((result) => result.status === "rejected");
    publish({ pendingGuidanceLoading: false, pendingGuidanceFailed: failed });
    if (failed) return;
    const covered = [
      ...model.tasks,
      ...(model.pendingQuestions || []).flatMap((item) =>
        item.analysis.conditions.map((condition) => ({
          conditionId: condition.conditionId,
          assessmentId: item.analysis.assessment.assessmentId,
        })),
      ),
    ];
    const finished = await loadFinishedChecks(siteId).catch(() => []);
    if (!current()) return;
    for (const check of [...finished, model.pendingSession].filter(Boolean)) {
      if (this._isStalePendingSession(check, model.checks, covered)) {
        await clearSubmittedSession(check.id);
        if (!current()) return;
        if (model.pendingSession?.id === check.id)
          publish({ pendingSession: null });
      }
    }
    void saveHomeSnapshot(siteId, {
      checks: rawChecks,
      tasks: this._reconcileConfirmedTasks(
        this._homeModel?.tasks || model.tasks,
      ),
      pendingQuestions: model.pendingQuestions,
    }).catch(() => {});
  }

  /**
   * A cross-list action (a task completed, filed to 311, moved to in
   * progress, or a card deleted) changes the In-progress / History lists.
   * Every reload re-reads them (one GET /v1/home), so all that is left to do
   * is retire a per-status fallback already in flight: its answer predates
   * the change and must not land and re-stamp the lists as fresh.
   */
  _expireRemainingLists() {
    this._remainingGeneration = (this._remainingGeneration || 0) + 1;
  }

  _startRemainingLoad() {
    if (this._remainingRefresh) {
      this._remainingRefreshQueued = true;
      // The active response predates the latest open-worklist refresh.
      this._remainingGeneration = (this._remainingGeneration || 0) + 1;
      return;
    }
    const generation = this._homeRefreshGeneration;
    const run = async () => {
      do {
        this._remainingRefreshQueued = false;
        await this._loadRemainingTasks().catch((err) =>
          console.error("remaining worklist failed", err),
        );
      } while (
        this._remainingRefreshQueued &&
        generation === this._homeRefreshGeneration
      );
    };
    const pending = run().finally(() => {
      if (this._remainingRefresh === pending) this._remainingRefresh = null;
    });
    this._remainingRefresh = pending;
    this._remainingLoad = pending;
  }

  /** The retry button on a failed In-progress / History load. */
  _retryRemaining() {
    this._remainingStatus = "pending";
    // The re-render replaces the focused button with the placeholder: keep
    // keyboard users on the tab they are looking at.
    this._focusAfterRender = "home-tab-current";
    if (this._homeModel) this._renderHome(this._homeModel);
    this._startRemainingLoad();
  }

  _taskWith311CardStatus(task) {
    return taskWith311Status(task, this._311StatusByTaskId);
  }

  /**
   * Follow background 311 filings until each is filed or fails,
   * then toast the outcome and repaint the card. Restarts only when the set
   * of queued tasks changes.
   * @param {Record<string, any>[]} tasks
   */
  _watchQueued311(tasks) {
    const ids = tasks
      .filter((task) => filing311State(task) === "queued")
      .map((task) => task.taskId)
      .sort();
    const key = ids.join();
    if (key === this._queued311Key) return;
    this._stopQueued311?.();
    this._queued311Key = key;
    const siteId = this._siteId;
    this._stopQueued311 = ids.length
      ? watchQueued311Filings(ids, (task) => {
          if (!this.isConnected || this._siteId !== siteId) return;
          // Hold the outcome over list reads that lag behind the worker.
          this._confirmedTasks ??= new Map();
          this._confirmedTasks.set(task.taskId, task);
          this._applyTaskResult(task.taskId, task);
          if (filing311State(task) === "failed") show311ErrorToast();

          void this._refreshAfter311();
        })
      : null;
  }

  /** @param {Record<string, any>[]} tasks */
  _watchDuplicates(tasks) {
    // A changed server task is evidence to refresh; returning to Home alone is
    // not. Include status because local authoritative action results may precede
    // the next worklist read. Invalidate dependents as well as the changed task.
    observeDuplicateTasks(this._siteId, tasks);
    const key = JSON.stringify([
      this._siteId,
      tasks.map((t) => t.taskId).sort(),
    ]);
    if (this._stopDuplicates && this._duplicateWatchKey === key) return;
    this._duplicateWatchKey = key;
    const stopPrevious = this._stopDuplicates;
    const siteId = this._siteId;
    this._stopDuplicates = watchDuplicateIssues(
      tasks.map((t) => t.taskId),
      (links) => {
        if (!this.isConnected || this._siteId !== siteId) return;
        this._duplicateLinks = links;
        if (
          this.querySelector(":scope > .home dialog[open]") ||
          document.querySelector?.("dialog[open]")
        ) {
          this._duplicatesNeedRender = true;
          return;
        }
        if (
          this._homeModel &&
          !isCompletingAnalysisCard(this) &&
          !isDeletingAnalysisCard(this)
        )
          this._renderHome(this._homeModel, { preserveInteraction: true });
      },
    );
    stopPrevious?.();
  }

  /**
   * Second data tier: the lists behind the In-progress and History tabs,
   * fetched after the first paint in one request (connectedCallback loads
   * only `checks` and `open`).
   * Merges into the current model and re-renders; the tab counts stay
   * hidden until this lands. A failure leaves those tabs on a retry state
   * (`#retry-remaining`) — the To-do tab is unaffected.
   */
  async _loadRemainingTasks() {
    const generation = (this._remainingGeneration =
      (this._remainingGeneration || 0) + 1);
    const siteId = this._siteId;
    const stillCurrent = () =>
      generation === this._remainingGeneration &&
      this._siteId === siteId &&
      this.isConnected &&
      Boolean(this._homeModel);
    let home;
    try {
      home = await fetchHome({ ...HOME_LIMITS, sections: REMAINING_STATUSES });
    } catch (err) {
      console.error("home (remaining lists) failed", err);
      if (!stillCurrent()) return;
      this._remainingStatus = "error";
      this._renderHome(this._homeModel, { preserveInteraction: true });
      // The open list is all we have; watch and hydrate that much.
      this._watchDuplicates(this._homeModel.tasks);
      void this._hydrate311CardStatuses(this._homeModel.tasks);
      return;
    }
    if (!stillCurrent()) return;
    // Every section that came back is merged and stamped fresh. A failed one
    // leaves those tabs on the retry state; the rows in hand stay visible.
    const loadedAt = Date.now();
    /** @type {Record<string, any>[]} */
    const fresh = [];
    let complete = true;
    for (const status of REMAINING_STATUSES) {
      const section = home.tasks?.[status];
      if (!section?.ok) {
        complete = false;
        continue;
      }
      fresh.push(...(section.items || []));
      this._taskListFreshness.set(status, loadedAt);
    }
    if (!complete)
      console.error("home (remaining lists) returned a failed section", home);
    this._reconcileConfirmedTasks(fresh, true);
    const model = this._homeModel;
    // Merge the fresh status lists with the first-tier model. _renderHome
    // retains confirmed completions while any index entries are still stale.
    const tasks = uniqueTasks([...fresh, ...model.tasks]);
    this._remainingStatus = complete ? "loaded" : "error";
    this._renderHome({ ...model, tasks }, { preserveInteraction: true });
    this._watchDuplicates(tasks);
    void this._hydrate311CardStatuses(tasks);
    void this._hydrateVisibleHomeTasks();
  }

  /**
   * Apply a fresh check list from a background refresh. True when the model is
   * current afterwards: changed, already equal, or the response was an older
   * snapshot than the one on screen and was ignored.
   * @param {Record<string, any>[]} rows
   */
  _applyChecks(rows) {
    if (!this.isConnected || !this._homeModel) return false;
    try {
      const headers = (rows || []).map(adaptCheckHeader);
      const latestStartedCheck = [...headers].sort((a, b) =>
        String(b.startedAt || "").localeCompare(String(a.startedAt || "")),
      )[0];
      const checks = headers
        .filter((check) => check.status === "submitted")
        .sort((a, b) =>
          String(b.submittedAt || "").localeCompare(
            String(a.submittedAt || ""),
          ),
        );
      // An older snapshot than the one on screen is ignored; the model is
      // still current, so the refresh counts as complete. Unchanged lists
      // avoid rebuilding their cards on each poll.
      if (
        String(latestStartedCheck?.startedAt || "") <
        String(this._homeModel.latestStartedCheck?.startedAt || "")
      )
        return true;
      if (
        JSON.stringify(checks) === JSON.stringify(this._homeModel.checks) &&
        JSON.stringify(latestStartedCheck) ===
          JSON.stringify(this._homeModel.latestStartedCheck)
      )
        return true;
      // Use the latest model so a background response cannot undo local actions.
      this._renderHome(
        {
          ...this._homeModel,
          checks,
          last: checks[0],
          latestStartedCheck,
        },
        { preserveInteraction: true },
      );
      return true;
    } catch {
      // Retain the last confirmed list; refresh again on return or the next poll.
      return false;
    }
  }

  _refreshFromPull({ background = false } = {}) {
    if (this._pullRefreshPromise) {
      if (!background && this._pullRefreshState !== "refreshing") {
        this._pullRefreshState = "refreshing";
        if (this._homeModel)
          this._renderHome(this._homeModel, { preserveInteraction: true });
      }
      return this._pullRefreshPromise;
    }
    const id = ++this._pullRefreshId;
    const siteId = this._siteId;
    const current = () =>
      this.isConnected && this._siteId === siteId && this._pullRefreshId === id;
    const setState = (state) => {
      if (!current()) return;
      this._pullRefreshState = state;
      if (this._homeModel)
        this._renderHome(this._homeModel, { preserveInteraction: true });
    };
    if (!background) setState("refreshing");
    const pending = Promise.resolve()
      .then(async () => {
        // Join an initial load before starting this explicitly requested batch.
        await Promise.all([
          this._homeRefresh,
          this._remainingRefresh,
          !background && this._backgroundRefreshPromise,
        ]);
        if (!current()) return;
        if (navigator.onLine === false || !this._homeModel)
          throw new Error("Refresh unavailable");
        const generation = this._homeRefreshGeneration;
        const guidanceGeneration = ++this._guidanceGeneration;
        const fetchedAt = Date.now();
        const home = fetchHome(HOME_LIMITS);
        const checks = home.then((response) => {
          if (!current()) return [];
          if (!response.checks?.ok) throw new Error("Checks unavailable");
          const rows = response.checks.items || [];
          const submitted = submittedChecks(rows);
          this._renderHome(
            {
              ...this._homeModel,
              checks: submitted,
              last: submitted[0],
              latestStartedCheck: latestStarted(rows),
            },
            { preserveInteraction: true },
          );
          return rows;
        });
        const tasks = Promise.all([
          home,
          import("../services/home-task-freshness.js"),
        ]).then(([response, { applyHomeTaskSections }]) =>
          current()
            ? applyHomeTaskSections(this, response.tasks, fetchedAt)
            : false,
        );
        const guidance = checks.then(async (rows) => {
          if (!current()) return;
          await this._loadHomeGuidance(
            this._homeModel,
            generation,
            guidanceGeneration,
            rows,
          );
          if (this._homeModel?.pendingGuidanceFailed)
            throw new Error("Guidance refresh failed");
        });
        const results = await Promise.allSettled([checks, tasks, guidance]);
        if (!current()) return;
        if (
          results.some((result) => result.status === "rejected") ||
          (results[1].status === "fulfilled" && results[1].value !== true)
        )
          throw new Error("Refresh incomplete");
        this._lastBackgroundRefresh = Date.now();
        this._nextBackgroundRefresh = 0;
        this._backgroundFailures = 0;
        this._reconnectRefreshNeeded = false;
        setState("idle");
        this.dispatchEvent(new Event("home-refresh-recovered"));
      })
      .catch((error) => {
        if (!background || this._pullRefreshState === "refreshing")
          setState("failed");
        throw error;
      })
      .finally(() => {
        if (this._pullRefreshPromise === pending)
          this._pullRefreshPromise = null;
      });
    this._pullRefreshPromise = pending;
    return pending;
  }

  async _refreshHomeLists(maxAge = 60_000) {
    if (
      !this.isConnected ||
      document.visibilityState === "hidden" ||
      navigator.onLine === false ||
      !this._homeModel
    )
      return;
    if (this._backgroundRefreshPromise) return this._backgroundRefreshPromise;
    if (this._pullRefreshPromise)
      return this._pullRefreshPromise.catch(() => {});
    const now = Date.now();
    if (
      now < (this._nextBackgroundRefresh || 0) ||
      (!this._reconnectRefreshNeeded &&
        now - (this._lastBackgroundRefresh || 0) < maxAge)
    )
      return;
    const siteId = this._siteId;
    const generation = this._homeRefreshGeneration;
    const current = () =>
      this.isConnected &&
      this._siteId === siteId &&
      this._homeRefreshGeneration === generation;
    const pending = Promise.resolve()
      .then(async () => {
        let success;
        if (
          this._reconnectRefreshNeeded ||
          this._pullRefreshState === "failed"
        ) {
          await this._refreshFromPull({ background: true });
          success = true;
        } else {
          success = await this._refreshAllLists();
          // A reconnect can arrive while the list requests are in flight.
          // Include guidance too, unless a manual batch is already waiting
          // for this batch (joining that promise here would deadlock).
          if (
            current() &&
            this._reconnectRefreshNeeded &&
            !this._pullRefreshPromise
          ) {
            await this._refreshFromPull({ background: true });
            success = true;
          }
        }
        if (!current()) return;
        if (!success) throw new Error("Background refresh incomplete");
        this._lastBackgroundRefresh = Date.now();
        this._nextBackgroundRefresh = 0;
        this._backgroundFailures = 0;
        this._reconnectRefreshNeeded = false;
      })
      .catch(() => {
        if (!current()) return;
        this._backgroundFailures = Math.min(
          3,
          (this._backgroundFailures || 0) + 1,
        );
        this._nextBackgroundRefresh =
          Date.now() +
          Math.min(300_000, 60_000 * 2 ** this._backgroundFailures);
      })
      .finally(() => {
        if (this._backgroundRefreshPromise === pending)
          this._backgroundRefreshPromise = null;
      });
    this._backgroundRefreshPromise = pending;
    return pending;
  }

  /**
   * The background timer's and the return-to-app batch's read: one
   * GET /v1/home with the check list and all four worklists, applied per
   * section. True only when every section applied, so a partial answer is
   * retried on the usual backoff. Skipped (false) while a full load or the
   * per-status fallback is in flight, as the targeted refresh is.
   */
  async _refreshAllLists() {
    if (
      !this.isConnected ||
      document.visibilityState === "hidden" ||
      navigator.onLine === false ||
      !this._homeModel ||
      this._homeRefresh ||
      this._remainingRefresh
    )
      return false;
    const siteId = this._siteId;
    const epoch = this._tabRefreshEpoch;
    // Stamped at request time: a targeted tab refresh that lands while this
    // read is in flight is newer, and applyTaskLists leaves its lists alone.
    const fetchedAt = Date.now();
    let response, applyHomeTaskSections;
    try {
      [response, { applyHomeTaskSections }] = await Promise.all([
        fetchHome(HOME_LIMITS),
        import("../services/home-task-freshness.js"),
      ]);
    } catch {
      return false;
    }
    if (
      !this.isConnected ||
      this._siteId !== siteId ||
      this._tabRefreshEpoch !== epoch
    )
      return false;
    const checksApplied = response.checks?.ok
      ? this._applyChecks(response.checks.items || []) === true
      : false;
    const tasksApplied = applyHomeTaskSections(this, response.tasks, fetchedAt);
    return checksApplied && tasksApplied;
  }

  _refreshActiveTab(options = {}) {
    return import("../services/home-task-freshness.js")
      .then(({ refreshActiveTab }) => refreshActiveTab(this, options))
      .catch(() => {});
  }

  _refresh311Statuses() {
    if (
      !this.isConnected ||
      document.visibilityState === "hidden" ||
      !this._homeModel ||
      document.querySelector("dialog[open]")
    )
      return;
    void this._hydrate311CardStatuses(this._homeModel.tasks);
  }

  async _hydrate311CardStatuses(tasks) {
    const generation = ++this._311StatusGeneration;
    const requests = submitted311Requests(tasks);
    if (!requests.length) return;
    let response;
    try {
      response = await get311RequestDetails(requests);
    } catch {
      response = { requests: [], unavailable: requests };
    }
    if (generation !== this._311StatusGeneration || !this.isConnected) return;
    this._311StatusByTaskId = merge311Statuses(
      this._311StatusByTaskId,
      response,
    );
    if (this._homeModel)
      this._renderHome(this._homeModel, { preserveInteraction: true });
  }

  /**
   * Adopt the state the outgoing home element stashed on unmount (see
   * lastHomeState) and paint its model immediately, before the data chain
   * resolves. Everything it adopts is re-derived or refetched below; this
   * exists so the route-transition snapshot shows a fully rendered screen.
   * @param {any} snapshot
   * @param {string | null} requestedFilter a `?filter=` that the arriving
   *   URL carries explicitly — deep links and direct navigations must show
   *   the tab they name, so it wins over the restored tab
   * @returns {void}
   */
  _restoreHomeState(snapshot, requestedFilter) {
    this._homeModel = {
      ...snapshot.model,
      // Local evidence and recovered questions need fresh server validation.
      pendingQuestions: [],
      localGuidancePending: true,
      pendingGuidanceLoading: true,
    };
    this._homeFilter = snapshot.homeFilter;
    // An explicit URL filter request wins over the restored tab; a plain
    // back-navigation carries none and keeps the tab that was on screen —
    // the URL is rewritten to match so a refresh stays on the same tab.
    if (requestedFilter) {
      this._homeFilter = normalizedHomeTab(requestedFilter);
    } else if (this._homeFilter) {
      const url = new URL(window.location.href);
      url.searchParams.set("filter", this._homeFilter);
      window.history.replaceState(window.history.state, "", url);
    }
    this._historyGrouping = snapshot.historyGrouping;
    this._taskOverrides = snapshot.taskOverrides;
    this._confirmedTasks = new Map(snapshot.confirmedTasks);
    this._hasPerimeterDraft = snapshot.hasPerimeterDraft;
    this._site = snapshot.site;
    this._siteId = snapshot.siteId;
    this._providerName = snapshot.providerName;
    this._providerSites = snapshot.providerSites;
    this._providerSitesStatus = snapshot.providerSitesStatus;
    this._boundSites = snapshot.boundSites;
    this._311StatusByTaskId = snapshot.task311Statuses;
    this._remainingStatus = snapshot.remainingStatus;
    this._tabCountSnapshot = snapshot.tabCountSnapshot;
    this._duplicateLinks = duplicateUiEnabled()
      ? new Map(snapshot.duplicateLinks ?? [])
      : new Map();
    this._renderHome(this._homeModel);
  }

  _renderHome(model, { preserveInteraction = false } = {}) {
    if (this._confirmedTasks?.size)
      model = {
        ...model,
        tasks: this._reconcileConfirmedTasks(
          model.tasks,
          false,
          !model.localGuidancePending,
        ),
      };
    // Worklist rows omit hydrated evidence; do not blank photos on each refresh.
    const previous = new Map(
      (this._homeModel?.tasks || []).map((task) => [task.taskId, task]),
    );
    const tasks = model.tasks.map((task) => {
      const old = previous.get(task.taskId);
      if (
        !old ||
        old.checkId !== task.checkId ||
        taskArtifactIds(old).join() !== taskArtifactIds(task).join()
      )
        return task;
      const cached = {};
      for (const key of [
        "evidence",
        "mediaUrl",
        "thumbnailUrl",
        "mediaExpiresAt",
        "mediaState",
        "mediaRetryAt",
      ])
        if (!Object.hasOwn(task, key) && Object.hasOwn(old, key))
          cached[key] = old[key];
      return Object.keys(cached).length ? { ...task, ...cached } : task;
    });
    if (tasks.some((task, index) => task !== model.tasks[index]))
      model = { ...model, tasks };
    this._homeModel = model;
    if (
      preserveInteraction &&
      this._homeMarkup &&
      this._interactionGuard?.busy()
    ) {
      this._pendingDialogRender = true;
      return;
    }
    if (this._answeringConditionIds.size) return;
    this._watchQueued311(model.tasks);
    // Keep the native dialog and its action buttons mounted while a location
    // decision is pending. A background location update can otherwise replace
    // the open dialog with a closed one.
    if (this._locationPrompt) {
      this._pendingLocationRender = true;
      return;
    }
    // Same for a native dialog open in the home subtree (success, delete,
    // edit): the innerHTML swap would remove it unseen, orphaning its overlay
    // history entry and any close handler. The paint resumes on its `close`
    // (wired below) with whatever model arrived meanwhile.
    if (
      this.querySelector(":scope > .home dialog[open]") ||
      document.querySelector?.("dialog[open]")
    ) {
      this._pendingDialogRender = true;
      return;
    }
    if (isDeletingAnalysisCard(this) || isCompletingAnalysisCard(this)) {
      this._deferredDeletionRender = true;
      return;
    }
    // Index tasks by id so card action handlers can read the task (e.g. its
    // action metadata) at click time.
    this._tasksById = new Map(model.tasks.map((t) => [t.taskId, t]));
    const markup = this._render(model);
    if (markup === this._homeMarkup && this.querySelector(":scope > .home")) {
      this._restoreQuestionAnchor();
      return;
    }
    // Background list/evidence updates must not dismiss an open action menu
    // or strand keyboard focus when its DOM is replaced.
    const previousActionMenu = /** @type {HTMLElement | null} */ (
      this.querySelector("#home-action-menu")
    );
    const actionMenuOpen = previousActionMenu && !previousActionMenu.hidden;
    const focusedActionId = previousActionMenu?.contains(document.activeElement)
      ? document.activeElement?.id
      : null;
    // Preserve a keyboard user's phone action across background card hydration.
    const focused = document.activeElement;
    const phoneCard = focused?.closest?.(".analysis-card[data-task-id]");
    const phoneNumber = focused?.getAttribute("data-phone-number");
    const phoneFocus =
      phoneCard && this.contains(phoneCard) && phoneNumber
        ? `.analysis-card[data-task-id="${CSS.escape(phoneCard.getAttribute("data-task-id") || "")}"] button[data-phone-number="${CSS.escape(phoneNumber)}"]`
        : "";
    const reconciled = reconcileHomeResults(
      this,
      this._homeMarkup || "",
      markup,
    );
    this._homeMarkup = markup;
    if (reconciled) {
      this._wireHomeTabs();
      this._restoreFocusAfterRender();
      restoreFinalizationNotices(model.pendingSession, this);
      this._wireCards();
      this._applyBusyCards();
      restorePhoneCompletionErrors(this, this._siteId);
      if (phoneFocus) {
        const replacement = this.querySelector(phoneFocus);
        if (replacement instanceof HTMLElement)
          replacement.focus({ preventScroll: true });
      }
      for (const conditionId of this._answeringConditionIds)
        setQuestionAnswerBusy(this, conditionId, true);
      this._restoreQuestionAnchor();
      return;
    }
    this.innerHTML = markup;
    restoreFinalizationNotices(model.pendingSession, this);

    const grouping = this.querySelector("#history-grouping");
    if (grouping) {
      void import("./history-grouping.js");
    }
    grouping?.addEventListener("change", async () => {
      this._historyGrouping = /** @type {any} */ (grouping).value;
      this._renderHome(this._homeModel);
      const replacement =
        /** @type {HTMLElement & { updateComplete?: Promise<boolean> }} */ (
          this.querySelector("#history-grouping")
        );
      await replacement?.updateComplete;
      if (replacement?.isConnected) replacement.focus({ preventScroll: true });
    });
    const start = this.querySelector("#start-check");
    if (start) {
      // Routed capture: the check screen (routed variant) owns the flow from
      // here; the draft session machinery is unchanged.
      start.addEventListener("click", (event) =>
        this._startCapture("perimeter", event.currentTarget),
      );
    }
    this.querySelector("#home-settings")?.addEventListener("click", () =>
      this._toggleSettingsMenu(),
    );
    this._mountSiteSwitcher();
    this.querySelector("#lastlog-change-site")?.addEventListener(
      "click",
      () => {
        this._siteSwitcher?.setOpen(true);
      },
    );
    const settings = /** @type {HTMLDialogElement | null} */ (
      this.querySelector("dialog.home-settings-menu")
    );
    this.querySelector("#settings-close")?.addEventListener("click", () =>
      this._closeSettingsMenu(),
    );
    settings?.addEventListener("close", () => {
      if (this.isConnected) this._closeSettingsMenu();
    });
    settings?.addEventListener("click", (event) => {
      if (event.target !== settings) return;
      const box = settings.getBoundingClientRect();
      if (
        event.clientX < box.left ||
        event.clientX > box.right ||
        event.clientY < box.top ||
        event.clientY > box.bottom
      )
        this._closeSettingsMenu();
    });
    if (settings && !settings.open) settings.showModal();
    this.querySelector("#settings-logout")?.addEventListener("click", () => {
      // Count first: logging out deletes work that hasn't uploaded yet.
      void countUnsentWork()
        .catch(() => ({}))
        .then((unsent) => {
          this._logoutUnsent = unsent;
          this._removeSettingsMenu();
          this._logoutDialogOpen = true;
          this._renderHome(this._homeModel);
        });
    });
    this.querySelector("#settings-help")?.addEventListener("click", () => {
      this._settingsMenuOpen = false;
      forceNextRouteTransition("push");
      navigate("/help");
    });
    this.querySelector("#settings-feedback")?.addEventListener("click", () => {
      this._settingsMenuOpen = false;
      forceNextRouteTransition("push");
      navigate("/feedback");
    });
    // Language and About & attributions are pushed screens now, not dialogs.
    this.querySelector("#settings-attributions")?.addEventListener(
      "click",
      () => {
        this._settingsMenuOpen = false;
        forceNextRouteTransition("push");
        navigate("/attributions");
      },
    );
    this.querySelector("#settings-exceptions")?.addEventListener(
      "click",
      () => {
        forceNextRouteTransition("push");
        navigate("/issue-exceptions");
      },
    );
    this.querySelector("#settings-language")?.addEventListener("click", () => {
      this._settingsMenuOpen = false;
      forceNextRouteTransition("push");
      navigate("/language");
    });
    // Destinations slide in from the right over the open menu sheet.
    this.querySelector("#settings-access")?.addEventListener("click", () => {
      forceNextRouteTransition("push");
      navigate("/manage-access");
    });
    this.querySelector("#settings-site-admin")?.addEventListener(
      "click",
      () => {
        forceNextRouteTransition("push");
        navigate("/site-admin");
      },
    );
    this.querySelector("#settings-reports")?.addEventListener("click", () => {
      // System Back bypasses the Reports header's return handler.
      try {
        sessionStorage.setItem("gnp-reopen-settings", "1");
      } catch {
        /* storage unavailable: return to a plain home screen */
      }
      forceNextRouteTransition("push");
      navigate("/reports");
    });
    this._logoutDialog = /** @type {HTMLDialogElement | null} */ (
      this.querySelector(":scope > .home > #logout-dialog")
    );
    this._logoutDialog?.addEventListener("click", (event) => {
      if (event.target === this._logoutDialog) this._logoutDialog.close();
    });
    this._logoutDialog?.addEventListener("close", () => {
      this._logoutDialogOpen = false;
      if (!this.isConnected || this._logoutPending) return;
      this._settingsMenuOpen = true;
      this._renderHome(this._homeModel);
    });
    this._restoreLogoutDialog();
    this._taskSheets().mount();
    this._mountLocationDialog();
    this.querySelector("#logout-confirm")?.addEventListener("click", () =>
      this._logout(),
    );
    const report = this.querySelector("#report-problem");
    if (report) {
      report.addEventListener("click", (event) =>
        this._startCapture("single-problem", event.currentTarget),
      );
    }
    const actionMenuTrigger = /** @type {HTMLButtonElement | null} */ (
      this.querySelector("#home-action-menu-trigger")
    );
    const actionMenu = /** @type {HTMLElement | null} */ (
      this.querySelector("#home-action-menu")
    );
    if (actionMenuOpen && actionMenu && actionMenuTrigger) {
      actionMenu.hidden = false;
      actionMenuTrigger.setAttribute("aria-expanded", "true");
      if (focusedActionId)
        /** @type {HTMLElement | null} */ (
          actionMenu.querySelector(`#${focusedActionId}`)
        )?.focus({ preventScroll: true });
    }
    this._stopMenuContainment?.update();
    actionMenuTrigger?.addEventListener("click", () => {
      const opening = actionMenu.hidden;
      actionMenu.hidden = !opening;
      actionMenuTrigger.setAttribute("aria-expanded", String(opening));
      this._stopMenuContainment?.update();
      if (opening)
        /** @type {HTMLElement | null} */ (
          actionMenu.querySelector('[role="menuitem"]')
        )?.focus();
    });
    // One document-level click closer per element, added once: a re-render
    // replaces the menu's nodes, so the stable handler resolves the live
    // menu + trigger at click time (the old render-scoped closure would
    // keep firing against the detached nodes after every re-render).
    if (!this._actionMenuDocumentClick) {
      this._actionMenuDocumentClick = /** @param {Event} event */ (event) => {
        const menu = /** @type {HTMLElement | null} */ (
          this.querySelector("#home-action-menu")
        );
        const trigger = /** @type {HTMLElement | null} */ (
          this.querySelector("#home-action-menu-trigger")
        );
        if (!menu?.isConnected || menu.hidden) return;
        const path = event.composedPath?.() || [];
        if (path.includes(trigger) || path.includes(menu)) return;
        menu.hidden = true;
        trigger?.setAttribute("aria-expanded", "false");
        this._stopMenuContainment?.update();
      };
      document.addEventListener("click", this._actionMenuDocumentClick);
    }
    actionMenu?.addEventListener("keydown", (event) => {
      const keyEvent = /** @type {KeyboardEvent} */ (event);
      const items = /** @type {HTMLElement[]} */ ([
        ...actionMenu.querySelectorAll('[role="menuitem"]'),
      ]);
      const index = items.indexOf(
        /** @type {HTMLElement} */ (document.activeElement),
      );
      if (keyEvent.key === "Escape") {
        actionMenu.hidden = true;
        actionMenuTrigger.setAttribute("aria-expanded", "false");
        this._stopMenuContainment?.update();
        actionMenuTrigger.focus();
      }
      if (keyEvent.key === "ArrowDown" || keyEvent.key === "ArrowUp") {
        event.preventDefault();
        const delta = keyEvent.key === "ArrowDown" ? 1 : -1;
        items[(index + delta + items.length) % items.length]?.focus();
      }
    });
    this.querySelector("#view-care-work")?.addEventListener("click", () =>
      navigate("/care-work"),
    );
    this.querySelector("#view-complaints")?.addEventListener("click", () =>
      navigate("/complaints"),
    );
    this.querySelectorAll("[data-start-capture='single-problem']").forEach(
      (control) => {
        control.addEventListener("click", (event) => {
          event.preventDefault();
          this._startCapture("single-problem", event.currentTarget);
        });
      },
    );
    this.querySelectorAll(
      ".analysis-card__clear-copy a[href='/problem']",
    ).forEach((control) => {
      control.addEventListener("click", (event) => {
        event.preventDefault();
        void this._startCapture("single-problem", control);
      });
    });
    this.querySelector("#retry-guidance")?.addEventListener("click", () => {
      void this.connectedCallback();
    });
    this.querySelector("#retry-remaining")?.addEventListener("click", () =>
      this._retryRemaining(),
    );
    this._wireHomeTabs();
    this._analysisDeleteDialog = /** @type {HTMLDialogElement | null} */ (
      this.querySelector(":scope > .home > #analysis-delete-dialog")
    );
    this._analysisSuccessDialog = /** @type {HTMLDialogElement | null} */ (
      this.querySelector(":scope > .home > #analysis-success-dialog")
    );
    this.querySelector(
      ":scope > .home > #analysis-delete-dialog #analysis-delete-confirm",
    )?.addEventListener("click", () => this._confirmDeleteProblem());
    this.querySelectorAll(":scope > .home > .analysis-dialog").forEach(
      (dialog) => {
        dialog.addEventListener("click", (e) => {
          if (e.target === dialog) {
            /** @type {HTMLDialogElement} */ (dialog).close();
          }
        });
        dialog.addEventListener("close", () => this._flushDialogRender());
      },
    );
    this._wireCards();
    this._restoreQuestionAnchor();
    this._applyBusyCards();
    restorePhoneCompletionErrors(this, this._siteId);
    for (const conditionId of this._answeringConditionIds) {
      setQuestionAnswerBusy(this, conditionId, true);
    }

    if (phoneFocus) {
      const replacement = this.querySelector(phoneFocus);
      if (replacement instanceof HTMLElement)
        replacement.focus({ preventScroll: true });
    }
    this._restoreFocusAfterRender();
    const requestedIssue = new URLSearchParams(window.location.search).get(
      "issue",
    );
    if (
      requestedIssue &&
      requestedIssue !== this._focusedIssueId &&
      this._focusIssueCard(requestedIssue)
    )
      this._focusedIssueId = requestedIssue;
  }

  async _hydrateVisibleHomeTasks() {
    const model = this._homeModel;
    if (!model) return;
    const hydrationGeneration = ++this._hydrationGeneration;
    const siteId = this._siteId;
    const refreshGeneration = this._homeRefreshGeneration;
    const visibleTasks = visibleTaskEntriesForHydration(
      this._homeTasks(model.tasks),
      this._homeFilter,
    )
      .map((entry) => entry.task)
      .filter((task) => needsTaskEvidenceHydration(task));
    if (!visibleTasks.length) return;

    const hydratedTasks = await hydrateTaskEvidence(uniqueTasks(visibleTasks), {
      batch: true,
    });
    if (
      hydrationGeneration !== this._hydrationGeneration ||
      !this.isConnected ||
      this._siteId !== siteId ||
      this._homeRefreshGeneration !== refreshGeneration ||
      !this._homeModel
    ) {
      return;
    }
    const current = this._homeModel;
    const tasks = mergeHydratedTasks(current.tasks, hydratedTasks);
    this._sheets?.updateTask(
      tasks.find((task) => task.taskId === this._sheets?.ticketTaskId),
    );
    this._renderHome({ ...current, tasks }, { preserveInteraction: true });
  }

  _render({
    last,
    checks = [],
    tasks,
    pendingSession,
    latestStartedCheck,
    pendingQuestions = [],
  }) {
    const allRecentItems = pendingSession
      ? this._sessionItems(pendingSession).filter(
          (item) =>
            !this._homeModel?.localGuidancePending ||
            item.analysis?.status !== "analyzed" ||
            !item.analysis?.assessment?.assessmentId,
        )
      : [];
    const taskArtifactIds = taskArtifactIdSet(tasks);
    const localRecentItems = allRecentItems.filter((item) => {
      const artifactId = item.analysis?.artifactId || item.upload?.artifactId;
      if (item.analysis?.status === "analyzed") {
        return (
          !hasProblemResults(item) ||
          !sessionProblemItemHasBackendCards(item, tasks)
        );
      }
      return !taskArtifactIds.has(artifactId);
    });
    const recentItems = mergePendingQuestionItems(
      localRecentItems,
      pendingQuestions,
      tasks,
    );
    const homeTasks = this._homeTasks(tasks);
    const taskCheckIds = new Set(
      homeTasks.map((entry) => taskCheckGroupId(entry.task)),
    );
    const clearChecks = checks.filter(
      (check) =>
        check.status === "submitted" &&
        Number(check.issueCount) === 0 &&
        !taskCheckIds.has(check.id),
    );
    const newestCheck = newestBlueCheckGroup(homeTasks, checks, pendingSession);
    const selectedTaskEntries = newestTaskEntriesFirst(
      homeTasks.filter(
        (entry) => homeTabForStatus(entry.homeStatus) === this._homeFilter,
      ),
    );
    const tabCounts = {
      todo: recentItems.reduce(
        (count, item) =>
          count +
          (item.analysis?.conditions || []).filter(
            (condition) =>
              condition.needsAnswer &&
              !pendingDeletedConditionIds({
                checkId: item.analysis?.checkId || pendingSession?.id,
                artifactId:
                  item.analysis?.artifactId || item.upload?.artifactId,
              }).includes(condition.conditionId),
          ).length,
        0,
      ),
      in_progress: 0,
      history: 0,
    };
    for (const entry of homeTasks) {
      const tab = homeTabForStatus(entry.homeStatus);
      if (tab === "history" && needsResolutionProof(entry.task))
        tabCounts.history += 1;
      if (tab === "todo") tabCounts.todo += 1;
      if (
        tab === "in_progress" &&
        ["cityClosed", "old", "overdue"].includes(
          statusTicker(this._taskWith311CardStatus(entry.task)).key,
        )
      )
        tabCounts.in_progress += 1;
    }
    const newTaskEntries = selectedTaskEntries.filter(
      (entry) =>
        this._homeFilter !== "history" &&
        taskCheckGroupId(entry.task) === newestCheck.id,
    );
    const visibleTasks = selectedTaskEntries.filter(
      (entry) =>
        this._homeFilter === "history" ||
        taskCheckGroupId(entry.task) !== newestCheck.id,
    );
    const latestSubmittedCheck = [...checks].sort((a, b) =>
      String(b.submittedAt || b.startedAt || "").localeCompare(
        String(a.submittedAt || a.startedAt || ""),
      ),
    )[0];
    const activeClearCheck =
      Number(latestSubmittedCheck?.issueCount) === 0
        ? clearChecks.find((check) => check.id === latestSubmittedCheck.id) ||
          null
        : null;
    const hasPendingAssessment = !!pendingSession;
    const pendingHasTaskCards = homeTasks.some(
      (entry) => entry.task.checkId === pendingSession?.id,
    );
    let displayRecentItems = pendingHasTaskCards
      ? recentItems.filter(
          (item) =>
            item.analysis?.status !== "analyzed" || hasProblemResults(item),
        )
      : recentItems;
    const latestCheck = latestStartedCheck || latestSubmittedCheck;
    const pendingSuperseded =
      latestCheck &&
      pendingSession &&
      latestCheck.id !== pendingSession.id &&
      String(latestCheck.startedAt || latestCheck.submittedAt || "") >
        String(pendingSession.submittedAt || pendingSession.startedAt || "");
    if (
      pendingSuperseded &&
      displayRecentItems.every(
        (item) =>
          item.analysis?.status === "analyzed" && !hasProblemResults(item),
      )
    )
      displayRecentItems = [];
    // Only this check's evidence decides whether it is clear. Recovered
    // questions from older checks must not hide its result while saving.
    const hasPendingClearResult =
      this._homeFilter === "todo" &&
      !pendingSuperseded &&
      !pendingHasTaskCards &&
      allRecentItems.length > 0 &&
      allRecentItems.every(
        (item) =>
          item.analysis?.status === "analyzed" && !hasProblemResults(item),
      );
    const visibleRecentItems =
      this._homeFilter !== "todo"
        ? []
        : hasPendingClearResult
          ? displayRecentItems.filter(
              (item) =>
                item.analysis?.status !== "analyzed" || hasProblemResults(item),
            )
          : displayRecentItems;
    // A submitted check supersedes the prior result before analysis finishes.
    const newerSubmission =
      pendingSession &&
      pendingSession.id !== activeClearCheck?.id &&
      String(pendingSession.submittedAt || pendingSession.startedAt || "") >=
        String(
          activeClearCheck?.submittedAt || activeClearCheck?.startedAt || "",
        );
    const showActiveClearTray =
      this._homeFilter === "todo" &&
      Boolean(activeClearCheck) &&
      !hasPendingClearResult &&
      !newerSubmission &&
      !(
        latestStartedCheck &&
        latestStartedCheck.id !== activeClearCheck?.id &&
        String(latestStartedCheck.startedAt || "") >
          String(
            activeClearCheck?.startedAt || activeClearCheck?.submittedAt || "",
          )
      );
    const hasResultCards =
      recentItems.length || homeTasks.length || clearChecks.length;
    // First-run hero only for a truly empty account: no submitted check, no
    // worklist, no in-review session results.
    const showFirstRun = !last && tasks.length === 0 && !hasResultCards;

    return homeShell({
      settingsMenuOpen: this._settingsMenuOpen,
      adminAccess: hasAdminAccess(this._site),
      // The visible tab's list is still loading (In-progress / History
      // before the second data tier lands).
      busy:
        this._homeFilter !== "todo" &&
        (this._remainingStatus || "loaded") === "pending",
      hero: showFirstRun
        ? this._firstRunBlock()
        : this._activityBlock({ last, homeTasks }),
      results: this._homeResults({
        pendingSession,
        tabCounts,
        recentCheckTime: recentItems.some(
          (item) => item.checkId && item.checkId !== newestCheck.id,
        )
          ? ""
          : newestCheck.time ||
            pendingSession?.startedAt ||
            last?.submittedAt ||
            "",
        checks,
        recentItems: visibleRecentItems,
        newTaskEntries,
        visibleTasks,
        activeClearCheck,
        pendingClearCheck: hasPendingClearResult ? pendingSession : null,
        showActiveClearTray,
      }),
      showAnalysisDialogs: Boolean(hasPendingAssessment || hasResultCards),
      logoutError: this._logoutError,
      logoutPending: this._logoutPending,
      logoutUnsent: this._logoutUnsent,
    });
  }

  // Close in place so the dialog about to open keeps its mounted element.
  // This DOM edit invalidates the last rendered markup, even if opening the
  // menu again would produce exactly the same string as the previous render.
  _removeSettingsMenu() {
    this._settingsMenuOpen = false;
    this._homeMarkup = null;
    this.querySelector(".home-settings-menu")?.remove();
    this._stopMenuContainment?.update();
    this.querySelector("#home-settings")?.setAttribute(
      "aria-expanded",
      "false",
    );
  }

  _toggleSettingsMenu() {
    this._settingsMenuOpen = !this._settingsMenuOpen;
    if (this._homeModel) this._renderHome(this._homeModel);
  }

  _taskSheets() {
    if (!this._sheets) {
      this._sheets = new TaskSheets({
        host: this,
        container: () => this.querySelector(":scope > .home"),
        resolveTask: (task) => this._tasksById.get(task.taskId) || task,
        onTaskUpdated: (task) => {
          if (task.status === "completed") {
            this._confirmedTasks ??= new Map();
            this._confirmedTasks.set(task.taskId, task);
          }
          this._applyTaskResult(task.taskId, task);
          if (this._homeModel) this._renderHome(this._homeModel);
        },
        reload: () => this.connectedCallback(),
        fallbackFocus: () => this.querySelector(".home-tabs__tab--active"),
      });
    }
    this._sheets.site = this._site;
    return this._sheets;
  }

  _open311Detail(task, trigger) {
    this._taskSheets().open311(task, trigger);
  }

  async _openTaskUpdate(task, trigger) {
    await this._taskSheets().openUpdates(task, trigger);
  }

  _closeSettingsMenu() {
    if (!this._settingsMenuOpen) return;
    this._settingsMenuOpen = false;
    const dialog = /** @type {HTMLDialogElement | null} */ (
      this.querySelector("dialog.home-settings-menu")
    );
    if (dialog?.open) dialog.close();
    if (this._homeModel) this._renderHome(this._homeModel);
    /** @type {HTMLElement | null} */ (
      this.querySelector("#home-settings")
    )?.focus({ preventScroll: true });
  }

  _restoreLogoutDialog() {
    if (!this._logoutDialogOpen || this._logoutDialog?.open) return;
    openOverlayDialog(
      /** @type {HTMLDialogElement} */ (this._logoutDialog),
      "logout",
    );
  }

  async _logout() {
    if (this._logoutPending) return;
    this._logoutPending = true;
    this._logoutError = "";
    if (this._homeModel) this._renderHome(this._homeModel);
    try {
      // Before the session goes: retire the Home Screen handoff grant and
      // put the static manifest back (services/session-handoff.js).
      await retireHandoff();
      await clearSiteSession();
      discardInMemorySession();
      this._logoutDialogOpen = false;
      window.dispatchEvent(new CustomEvent("authsignout"));
    } catch {
      this._logoutPending = false;
      this._logoutError = t("today.logout.error");
      if (this._homeModel) this._renderHome(this._homeModel);
    }
  }

  _homeResults({
    pendingSession,
    tabCounts,
    recentCheckTime,
    checks,
    recentItems,
    newTaskEntries,
    visibleTasks,
    activeClearCheck,
    pendingClearCheck,
    showActiveClearTray,
  }) {
    // Open questions leave the check trays for their own "Waiting on you"
    // tray, so answering never reshuffles a tray under the user's finger.
    const awaitsAnswer = (/** @type {any} */ entry) =>
      Boolean(
        entry.task.status !== "completed" &&
          (entry.task.needsAnswer || entry.task.status === "needs_answer"),
      );
    const waitingIds = new Set();
    const waitingEntries =
      this._homeFilter === "todo"
        ? [...newTaskEntries, ...visibleTasks].filter((entry) => {
            if (!awaitsAnswer(entry)) return false;
            const id = entry.task.conditionId || entry.task.taskId;
            if (waitingIds.has(id)) return false;
            waitingIds.add(id);
            return true;
          })
        : [];
    const inWaiting = (/** @type {any} */ entry) =>
      waitingIds.has(entry.task.conditionId || entry.task.taskId);
    const shownNewTaskEntries = newTaskEntries.filter(
      (entry) => !inWaiting(entry),
    );
    const shownVisibleTasks = visibleTasks.filter((entry) => !inWaiting(entry));
    const waitingCards = newestTaskEntriesFirst(waitingEntries)
      .map((entry) => this._taskCardEntry(entry, true).markup)
      .join("");
    const newTaskCards = this._newTaskCardEntries(shownNewTaskEntries);
    const remainingStatus = /** @type {"pending" | "loaded" | "error"} */ (
      this._remainingStatus || "loaded"
    );
    const counts =
      this._tabCountSnapshot?.siteId === this._siteId
        ? { ...this._tabCountSnapshot.counts }
        : {};
    if (remainingStatus === "loaded") {
      counts.in_progress = tabCounts.in_progress;
      counts.history = tabCounts.history;
      if (
        !this._homeModel?.pendingGuidanceFailed &&
        !this._homeModel?.pendingGuidanceLoading
      )
        counts.todo = tabCounts.todo;
    }
    if (this._homeModel?.pendingGuidanceFailed) delete counts.todo;
    this._tabCountSnapshot = { siteId: this._siteId, counts };
    return homeResults({
      pullRefreshState: this._pullRefreshState,
      historyGrouping: this._historyGrouping || "resolved",
      homeFilter: this._homeFilter,
      // Retain confirmed counts during refresh; update each once its lists land.
      tabCounts: counts,
      pendingGuidanceFailed: Boolean(this._homeModel?.pendingGuidanceFailed),
      pendingGuidanceLoading: Boolean(this._homeModel?.pendingGuidanceLoading),
      remainingStatus: this._tabListStatus?.() || remainingStatus,
      siteName: this._site?.name || "",
      siteAddress: this._site?.address || "",
      finalizationPending:
        pendingSession?.status === "capture-complete" &&
        !pendingSession.scorecardDone &&
        !["manual", "blocked"].includes(
          pendingSession.finalizationRecovery?.state,
        ),
      pendingSessionId: pendingSession?.id || "",
      pendingFlowType: pendingSession?.flowType,
      hasPendingSession: Boolean(pendingSession),
      recentCheckTime,
      recentItems,
      newTaskCards,
      newTaskCardsMarkup: sortAnalysisCards([...newTaskCards], {
        pinQuestions: false,
      })
        .map((card) => card.markup)
        .join(""),
      newTaskCount: shownNewTaskEntries.length,
      counts: duplicateCounts(shownNewTaskEntries.map((e) => e.task)),
      waitingCards,
      waitingCount: waitingEntries.length,
      activeClearCheck,
      pendingClearCheck,
      showActiveClearTray,
      historyGroups: this._historyGroups(shownVisibleTasks, checks),
    });
  }

  _newTaskCardEntries(entries) {
    return entries.map((entry) => this._taskCardEntry(entry, true));
  }

  _taskCardEntry(entry, isNew) {
    const answeredReceipt =
      this._answerReceipts.get(entry.task.conditionId || "") || "";
    return {
      markup: taskAnalysisCard({
        history: ["resolved", "archived"].includes(entry.homeStatus),
        task: this._taskWith311CardStatus({
          ...entry.task,
          ...(answeredReceipt && !entry.task.needsAnswer
            ? { answeredReceipt }
            : {}),
          createdAt: entry.createdAt,
          siteAddress: entry.task.siteAddress || this._site?.address || "",
        }),
        siteName: this._site?.name || "",
        action:
          entry.homeStatus === "needs_action" ||
          (entry.homeStatus === "in_progress" && entry.task.status === "open")
            ? this._primaryCardAction(entry.task)
            : entry.homeStatus === "in_progress"
              ? canRetry311Filing(entry.task)
                ? {
                    kind: "file311",
                    label: t("today.action.retryFiling"),
                    variant: "blue",
                  }
                : {
                    kind: "update",
                    label: t("card.viewUpdates"),
                    variant: "outline",
                  }
              : null,
        statusLabel: isNew
          ? this._newTaskStatusMeta(entry)
          : this._taskStatusMeta(entry),
        isNew,
        includeControls: entry.homeStatus === "needs_action",
      }),
      createdAt: entry.createdAt,
      isDuplicate: Boolean(entry.task.duplicate),
      needsAnswer: Boolean(entry.task.needsAnswer),
      justAnswered: Boolean(answeredReceipt && !entry.task.needsAnswer),
      actionPriority: analysisActionPriority(entry.task),
    };
  }

  // Active work stays grouped by check; History uses the selected grouping.
  // History contains issues only.
  _historyGroups(entries, checks, clearChecks = []) {
    if (this._homeFilter === "history") {
      const groups = groupHistory(
        entries,
        this._historyGrouping || "resolved",
      ).map((group) => ({
        dateKey: group.key,
        title: group.title,
        checkTime: "",
        compact: true,
        cards: group.entries
          .map((entry) => this._taskCardEntry(entry, false).markup)
          .join(""),
      }));
      return groups;
    }
    const checkTimes = new Map(
      checks.map((check) => [check.id, check.submittedAt || check.startedAt]),
    );
    const groups = new Map();
    for (const entry of entries) {
      const checkId = taskCheckGroupId(entry.task);
      if (!groups.has(checkId)) groups.set(checkId, []);
      groups.get(checkId).push(entry);
    }
    for (const check of clearChecks) {
      if (!groups.has(check.id)) groups.set(check.id, []);
    }
    return [...groups.entries()]
      .sort((a, b) => {
        const aTime = checkTimes.get(a[0]) || a[1][0]?.createdAt || "";
        const bTime = checkTimes.get(b[0]) || b[1][0]?.createdAt || "";
        return String(bTime).localeCompare(String(aTime));
      })
      .map(([checkId, group]) => ({
        checkTime: checkTimes.get(checkId) || group[0]?.createdAt || new Date(),
        counts: duplicateCounts(group.map((e) => e.task)),
        cards: sortAnalysisCards(
          group.map((entry) => this._taskCardEntry(entry, false)),
          { pinQuestions: false },
        )
          .map((card) => card.markup)
          .join(""),
      }));
  }

  async _startCapture(flowType, launcher = null) {
    if (this._startingCapture) return;
    this._startingCapture = true;
    // Start acquiring GPS early, so we get accurate location faster when user takes a photo.
    void startCaptureDeviceLocation();
    try {
      const position = await getSiteCheckDeviceLocation();
      if (!position) {
        console.warn(
          `[location] No usable device location when starting ${flowType === "single-problem" ? "a single issue" : "a full check"}; site proximity check skipped.`,
        );
      }
      if (isOutsideSiteRadius(position, this._site?.location)) {
        this._locationPrompt = { flowType, launcher };
        this._showLocationDialog();
        return;
      }
      this._enterCaptureRoute(flowType);
    } finally {
      this._startingCapture = false;
    }
  }

  _enterCaptureRoute(flowType) {
    // Routed capture: navigate so the flow has a real URL. The routed
    // component bootstraps itself (resume-or-start) from IndexedDB on
    // connect; today-view keeps no capture phase state.
    navigate(flowType === "single-problem" ? "/problem" : "/check");
  }

  _scrollCaptureStartIntoView() {
    const scrollingElement =
      document.scrollingElement || document.documentElement || document.body;
    if (scrollingElement) {
      scrollingElement.scrollTop = 0;
      scrollingElement.scrollLeft = 0;
    }
    try {
      window.scrollTo({ top: 0, left: 0, behavior: "auto" });
    } catch {
      window.scrollTo(0, 0);
    }
  }

  _isStalePendingSession(session, submitted, tasks) {
    return isStalePendingSession(session, submitted, tasks);
  }

  _firstRunBlock() {
    return this._activityBlock({ last: null, homeTasks: [] });
  }

  /**
   * Pre-data paint (see connectedCallback). Markup only — no handlers are
   * wired, nothing here is interactive, and the live render replaces it.
   * @param {string | null} requestedFilter the ?filter= query value
   */
  _renderSkeleton(requestedFilter) {
    this._homeFilter =
      this._homeFilter || normalizedHomeTab(requestedFilter || "");
    this.innerHTML = homeSkeleton({
      siteName: this._siteIdentity().site,
      adminAccess: hasAdminAccess(this._site),
      homeFilter: this._homeFilter,
      checkLabel: t("today.actions.startCheck"),
    });
    // The skeleton's tabs are live: a tap selects the tab the worklist will
    // open on. Delegated on the host (the markup has no handlers of its
    // own) and inert once the live render has wired the real tabs.
    if (!this._skeletonTabClick) {
      this._skeletonTabClick = (event) => {
        if (this._homeModel) return;
        const tab = /** @type {Element | null} */ (
          /** @type {any} */ (event.target)?.closest?.("[data-home-filter]")
        );
        if (!tab) return;
        this._homeFilter = normalizedHomeTab(
          tab.getAttribute("data-home-filter") || "todo",
        );
        this._renderSkeleton(null);
      };
      this.addEventListener("click", this._skeletonTabClick);
    }
  }

  _activityBlock({ last, homeTasks }) {
    const identity = this._siteIdentity();
    return heroBlock({
      siteName: identity.site,
      summary: this._summaryBlock(last, homeTasks),
      checkLabel: this._checkActionLabel(),
    });
  }

  _checkActionLabel() {
    return this._hasPerimeterDraft
      ? t("today.actions.resumeCheck")
      : t("today.actions.startCheck");
  }

  async _retryProviderSites() {
    if (this._providerSitesStatus === "loading") return;
    const requestedSiteId = this._siteId;
    this._providerSitesStatus = "loading";
    if (this._homeModel) this._renderHome(this._homeModel);
    try {
      const catalog = await fetchProviderSites();
      if (requestedSiteId !== this._siteId) return;
      this._providerSites = catalog.sites;
      this._providerName =
        catalog.providerName || this._site?.providerName || "";
      this._providerSitesStatus = "loaded";
    } catch (error) {
      console.error("listProviderSites retry failed", error);
      this._providerSitesStatus = "error";
      showSiteCatalogErrorToast();
    } finally {
      if (requestedSiteId === this._siteId && this._homeModel) {
        this._renderHome(this._homeModel);
      }
    }
  }

  _siteIdentity() {
    const org =
      this._providerName ||
      (this._site &&
        (this._site.providerName ||
          this._site.orgName ||
          this._site.organizationName)) ||
      "";
    const name = (this._site && this._site.name) || t("today.site.fallback");
    if (org) return { org, site: name };
    return splitSiteIdentity(name) || { org: "", site: name };
  }

  /** Update only the site menu; preserve the current screen and draft. */
  async refreshSiteBindings() {
    const bindings = await listBoundSites();
    if (!this.isConnected) return;
    this._bindingsRevision = (this._bindingsRevision || 0) + 1;
    this._boundSites = bindings;
    if (!this._siteSwitcher) return;
    this._mountSiteSwitcher();
    this._siteSwitcher?.render();
  }

  _mountSiteSwitcher() {
    if (!this._siteSwitcher) {
      const switcher = document.createElement("site-switcher");
      switcher.addEventListener("switchsite", (event) => {
        void this._switchToSite(
          /** @type {CustomEvent} */ (event).detail.siteId || "",
        );
      });
      switcher.addEventListener("retrysites", () => {
        void this._retryProviderSites();
      });
      this._siteSwitcher = switcher;
    }
    const switcher = this._siteSwitcher;
    switcher.providerName = this._siteIdentity().org;
    switcher.sites = [
      ...this._providerSites,
      ...(this._boundSites || [])
        .filter(
          (bound) =>
            !this._providerSites.some((site) => site.siteId === bound.siteId),
        )
        .map((bound) => ({ siteId: bound.siteId, name: bound.name })),
    ];
    switcher.currentSite = { siteId: this._siteId, name: this._site?.name };
    switcher.status = this._providerSitesStatus;
    // Swapping the same instance in for the placeholder keeps its open state
    // across innerHTML replacement.
    this.querySelector(":scope > .home site-switcher")?.replaceWith(switcher);
  }

  _mountLocationDialog() {
    if (!this._locationDialog) {
      const dialog = document.createElement("location-dialog");
      dialog.addEventListener("locationclosed", (event) =>
        this._onLocationDialogClosed(/** @type {CustomEvent} */ (event).detail),
      );
      dialog.addEventListener("locationconfirm", (event) => {
        void this._switchToSite(
          /** @type {CustomEvent} */ (event).detail.siteId || "",
        );
      });
      dialog.addEventListener("locationstay", (event) =>
        this._onLocationStay(/** @type {CustomEvent} */ (event).detail),
      );
      this._locationDialog = dialog;
    }
    const dialog = this._locationDialog;
    dialog.siteName = this._site?.name || t("today.site.thisSite");
    dialog.sites = this._providerSites;
    dialog.currentSite = {
      siteId: this._siteId,
      name: this._site?.name || t("today.site.fallback"),
    };
    this.querySelector(":scope > .home location-dialog")?.replaceWith(dialog);
  }

  _showLocationDialog() {
    this._locationDialog?.open(this._locationPrompt);
  }

  /**
   * The prompt closed (Stay, Confirm, Escape, backdrop). A home render that
   * was deferred while it was open runs now, unless a site switch is about
   * to replace the page anyway.
   * @param {{ changingSite: boolean }} detail
   */
  /** A home dialog closed: paint whatever `_renderHome` held while it was open. */
  _flushDialogRender() {
    if (!this._pendingDialogRender || this._interactionGuard?.busy()) return;
    this._pendingDialogRender = false;
    const scroll = { left: window.scrollX, top: window.scrollY };
    if (this._homeModel) this._renderHome(this._homeModel);
    window.scrollTo?.(scroll);
  }

  _onLocationDialogClosed({ changingSite }) {
    this._locationPrompt = null;
    if (this._pendingLocationRender) {
      this._pendingLocationRender = false;
      if (!changingSite && this._homeModel) {
        this._renderHome(this._homeModel);
      }
    }
  }

  /** @param {{ prompt: { flowType: string, launcher: EventTarget | null } | null }} detail */
  async _onLocationStay({ prompt }) {
    // The user explicitly confirmed the bound site is correct. Rechecking the
    // same out-of-radius fix here would immediately reopen the prompt.
    if (!prompt) return;
    await awaitOverlayUnwind("location");
    this._enterCaptureRoute(prompt.flowType);
  }

  async _requestAnotherSite(mode = "code", siteId = "", siteName = "") {
    const active = getCurrentCheck();
    if (active?.status === "capture-complete") {
      showSiteSwitchBlockedToast();
      return;
    }
    try {
      if (active) await pauseCheck();
      discardInMemorySession();
      this._siteSwitcher?.close();
      this.dispatchEvent(
        new CustomEvent("siterequested", {
          bubbles: true,
          detail: { siteId, siteName, mode },
        }),
      );
    } catch (error) {
      console.error("site switch preparation failed", error);
      showSiteSwitchErrorToast();
    }
  }

  async _switchToSite(siteId) {
    // The bindings read failed at load (kept as null, not an empty list):
    // retry it now rather than offer enrollment for a site that is bound.
    if (!this._boundSites) {
      this._boundSites = await listBoundSites().catch((error) => {
        console.error("listBoundSites failed", error);
        return null;
      });
      if (!this._boundSites) {
        showSiteCatalogErrorToast();
        return;
      }
    }
    const outcome = await switchToBoundSite({
      siteId,
      currentSiteId: this._siteId,
      boundSites: this._boundSites,
      destination: "/today",
      onError: () => {
        const destination =
          this._providerSites.find((site) => site.siteId === siteId)?.name ||
          t("today.site.fallback");
        const locationOpen =
          this._locationDialog?.querySelector("dialog")?.open;
        const picker = locationOpen ? this._locationDialog : this._siteSwitcher;
        if (picker?.showSwitchError)
          picker.showSwitchError(destination, () => this._switchToSite(siteId));
        else showSiteSwitchErrorToast();
      },
    });
    if (outcome === "same") {
      this._siteSwitcher?.close();
      return;
    }
    if (outcome === "needs-binding") {
      const target = this._providerSites.find((site) => site.siteId === siteId);
      await this._requestAnotherSite("code", siteId, target?.name || "");
    }
  }

  _summaryBlock(last, homeTasks) {
    return summaryBlock({
      outsideRadius: isOutsideSiteRadius(
        this._deviceLocation,
        this._site?.location,
      ),
      label: lastLogSummary(last, homeTasks),
    });
  }

  _sessionItems(session) {
    return Array.isArray(session?.items) ? session.items : [];
  }

  _homeTasks(tasks) {
    // Repair overrides left by older clients before duplicate separation.
    const separated = tasks.filter(
      (task) =>
        task.status === "open" &&
        this._duplicateLinks?.get(task.taskId)?.state === "separated",
    );
    if (separated.length)
      this._taskOverrides = repairSeparatedTaskStatusOverrides(
        ...separated.map((task) => task.taskId),
      );
    const now = new Date();
    return projectDuplicateTasks(tasks, this._duplicateLinks)
      .filter(
        (task) => task.status !== "superseded" && !isTaskPendingDeletion(task),
      )
      .map((task) => ({
        task,
        createdAt: taskCreatedAt(task),
        homeStatus: homeTaskStatus(
          task,
          this._taskOverrides?.[task.taskId],
          now,
        ),
        isNew: isNewHomeTask(task, this._taskOverrides?.[task.taskId], now),
      }));
  }

  _wireHomeTabs() {
    this.querySelectorAll("[data-home-filter]").forEach((button) => {
      if (this._wiredTabs.has(button)) return;
      this._wiredTabs.add(button);
      button.addEventListener("click", () => {
        this._activateHomeTab(
          button.getAttribute("data-home-filter") || "todo",
        );
      });
      button.addEventListener("keydown", (event) => {
        const key = /** @type {KeyboardEvent} */ (event).key;
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) {
          return;
        }
        event.preventDefault();
        const currentIndex = HOME_TABS.findIndex(
          ({ id }) => id === this._homeFilter,
        );
        const nextIndex =
          key === "Home"
            ? 0
            : key === "End"
              ? HOME_TABS.length - 1
              : (currentIndex +
                  (key === "ArrowRight" ? 1 : -1) +
                  HOME_TABS.length) %
                HOME_TABS.length;
        this._activateHomeTab(HOME_TABS[nextIndex].id);
      });
    });
  }

  _activateHomeTab(tabId) {
    for (const dismiss of this._savedActionReceipts) dismiss();
    this._homeFilter = normalizedHomeTab(tabId);
    const url = new URL(window.location.href);
    url.searchParams.set("filter", this._homeFilter);
    window.history.replaceState(window.history.state, "", url);
    this._focusAfterRender = "home-tab-current";
    if (this._homeModel) {
      this._renderHome(this._homeModel);
      void this._hydrateVisibleHomeTasks();
      this._refresh311Statuses();
      // A later check may have supplied proof since the last Home snapshot.
      if (
        this._homeFilter === "history" &&
        this._site?.featureFlags?.autoProof === true &&
        this._homeModel.tasks.some(needsResolutionProof)
      )
        this._taskListFreshness.delete("completed");
      void this._refreshActiveTab();
    }
  }

  _restoreFocusAfterRender() {
    const target = this._focusAfterRender;
    this._focusAfterRender = null;
    if (!target) return;
    const selector = this._focusSelector(target);
    window.requestAnimationFrame(() => {
      const element = selector ? this.querySelector(selector) : null;
      if (element instanceof HTMLElement) element.focus();
    });
  }

  _focusSelector(target) {
    if (target === "home-tab-current") return ".home-tabs__tab--active";
    if (target === "capture-heading") {
      return ".check-timeline__title, .single-issue__title, .home-region--capture button";
    }
    if (target === "home-primary-control") {
      return "#start-check, #report-problem, .screen--today-hero h1";
    }
    return target;
  }

  _primaryCardAction(task) {
    return this._cardActions(task)[0] || null;
  }

  _taskStatusMeta(entry) {
    const createdAt = taskCreatedAt(entry.task);
    const when = createdAt
      ? t("today.card.when", {
          day: relativeDay(createdAt),
          time: timeOf(createdAt),
        })
      : t("today.card.existing");
    const id = displayTaskId(entry.task);
    return id ? t("today.card.meta", { when, id }) : when;
  }

  _newTaskStatusMeta(entry) {
    const id = displayTaskId(entry.task);
    return id ? t("today.card.newMeta", { id }) : t("card.meta.new");
  }

  // Resolve a task's persisted actions into the concrete controls this screen
  // renders. Driven by the task's STRUCTURED `appActions` (create_311_ticket /
  // compose_email / …) paired with its `buttons` labels —
  // NOT by string-matching the label. Falls back to a sensible per-type default
  // when a task carries neither, and always offers the task's allowlisted
  // resolutions when present, so every card is actionable and closeable.
  _cardActions(task) {
    const buttons = Array.isArray(task.buttons) ? task.buttons : [];
    const appActions = Array.isArray(task.appActions) ? task.appActions : [];
    const actions = [];
    const count = Math.max(buttons.length, appActions.length);
    for (let i = 0; i < count; i++) {
      const label = buttons[i] != null ? String(buttons[i]) : "";
      const a = this._resolveAction(appActions[i], label);
      if (a) actions.push(a);
    }
    if (!actions.length) {
      actions.push({
        kind: "done",
        label: t("common.done"),
        variant: "ink",
      });
    }
    return actions;
  }

  // Map one persisted app action (+ its display label) to a rendered control.
  // Returns null for actions with no wired behavior yet (fire-hazard report,
  // generic manual steps) — they always co-occur with a call/311 action, so the
  // card stays actionable without rendering a dead button.
  // `storedLabel` is the English rulebook string persisted on the task: the
  // label-shape checks below run against it, and only the rendered `label`
  // goes through the active-language lookup.
  _resolveAction(appAction, storedLabel) {
    const code = appAction?.code;
    const payload = appAction?.payload || {};
    const l = storedLabel.toLowerCase();
    const label = rulebookText(storedLabel);
    if (payload.executionTrigger === "task_created") {
      return label ? { kind: "done", label, variant: "ink" } : null;
    }
    if (code === "open_phone" || /^call\b/.test(l)) {
      return {
        kind: "done",
        label:
          rulebookText(payload.completionLabel) || label || t("common.done"),
        variant: "blue",
      };
    }
    if (code === "create_311_ticket") {
      return {
        kind: "file311",
        label: label || t("today.action.file311"),
        variant: "blue",
      };
    }
    if (code === "compose_email") {
      const to = String(payload.to || "");
      return {
        kind: "email",
        label: label || t("today.action.email"),
        variant: "blue",
        href: to ? `mailto:${to}` : null,
      };
    }
    if (l === "done") {
      return { kind: "done", label: t("common.done"), variant: "ink" };
    }
    return null;
  }

  _focusIssueCard(taskId) {
    const card = [
      ...this.querySelectorAll(
        ":scope > .home > .home-region--results article[data-task-id]",
      ),
    ].find((candidate) => candidate.getAttribute("data-task-id") === taskId);
    if (!(card instanceof HTMLElement)) return false;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: "center", behavior: "instant" });
    return true;
  }

  _wireCards() {
    this._wiredCards ??= new WeakSet();
    this.querySelectorAll(".duplicate-earlier-link").forEach((link) => {
      if (this._wiredCards.has(link)) return;
      this._wiredCards.add(link);
      link.addEventListener("click", (event) => {
        if (!(event instanceof MouseEvent)) return;
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        if (this._focusIssueCard(link.getAttribute("data-original-task-id")))
          event.preventDefault();
      });
    });
    this.querySelectorAll(
      ":scope > .home > .home-region--results [data-task-id]",
    ).forEach((card) => {
      const taskId = card.getAttribute("data-task-id");
      const task = this._tasksById.get(taskId);
      if (!task || this._wiredCards.has(card)) return;
      this._wireCardButtons(card, task);
    });
    this.querySelectorAll(
      ":scope > .home > .home-region--results .analysis-card",
    ).forEach((card) => {
      if (this._wiredCards.has(card)) return;
      this._wiredCards.add(card);
      if (!card.querySelector("[data-analysis-action]")) return;
      const taskId = card.getAttribute("data-task-id");
      const task = taskId ? this._tasksById.get(taskId) || null : null;
      this._wireAnalysisCardButtons(card, task);
    });
  }

  // Attach click handlers to every [data-action] button currently inside a card.
  _wireCardButtons(card, task) {
    card.querySelectorAll("[data-action]").forEach((btn) => {
      btn.addEventListener("click", () => this._onAction(card, task, btn));
    });
  }

  _wireAnalysisCardButtons(card, task = null) {
    card.querySelectorAll("[data-analysis-action]").forEach((btn) => {
      btn.addEventListener("click", () =>
        this._onAnalysisAction(card, task, btn),
      );
    });
  }

  _onAnalysisAction(card, task, btn) {
    task = this._tasksById?.get(card.getAttribute("data-task-id")) || task;
    const action = btn.getAttribute("data-analysis-action");
    const problem = this._problemFromCard(card, task);
    if (action === "add-proof" && task) {
      void this._taskSheets().openUpdates(task, btn, "results");
    } else if (action === "mark-resolved") {
      const current =
        task ||
        this._sessionItem(problem)?.analysis?.tasks?.find(
          (candidate) => candidate.taskId === problem.taskId,
        );
      if (current) void this._taskSheets().openUpdates(current, btn, "resolve");
    } else if (action === "view311" && task) {
      void this._open311Detail(task, btn);
    } else if (action === "delete") {
      this._openDeleteProblem(problem);
    } else if (action === "edit") {
      if (task && btn instanceof HTMLElement) {
        void import("./task-details-dialog.js").then(
          ({ openTaskDetails, showSavedActionCard }) =>
            openTaskDetails(
              task,
              problem,
              btn,
              (result, options) =>
                this._onTaskDetailsSaved(
                  card,
                  result,
                  options,
                  showSavedActionCard,
                ),
              () => holdCompletionCard(this, card),
            ),
        );
      } else {
        this._openEditProblem(problem);
      }
    } else if (action === "resolve") {
      if (
        btn.getAttribute("role") === "checkbox" ||
        btn.hasAttribute("data-phone-number")
      ) {
        toggleCardCompletion(this, card, btn, {
          task,
          onSaved: (saved) => {
            this._markAnalysisProblemResolved(problem, {
              taskStatus:
                saved.status === "in_progress" ? "in_progress" : "resolved",
            });
            this._applyTaskResult(problem.taskId, saved);
          },
          render: () => this._refreshAfterAction(),
        });
      } else this._resolveAnalysisProblem(problem, card);
    } else if (action === "answer") {
      this._answerAnalysisQuestion(problem, btn);
    } else if (action === "delete-failed-item") {
      if (!problem.itemId || btn.disabled) return;
      btn.disabled = true;
      void removeEvidenceItem(problem.itemId).catch(() => {
        btn.disabled = false;
        showInlineError(t("card.failed.deleteError"), {
          target: this,
          key: "delete-failed-item",
          duration: 5000,
        });
      });
    } else if (action === "retry") {
      if (problem.itemId && retryEvidenceItem(problem.itemId))
        btn.setAttribute("disabled", "");
    }
  }

  // Home cards may be backed by a backend task; fill any coordinates the
  // card markup lacks from the task record.
  _problemFromCard(card, task = null) {
    const base = problemFromCard(card);
    return {
      ...base,
      checkId: base.checkId || task?.checkId || "",
      artifactId:
        base.artifactId || (task ? taskArtifactIds(task)[0] : "") || "",
      taskId: base.taskId || task?.taskId || "",
      conditionId: base.conditionId || task?.conditionId || "",
      actionKind: base.actionKind || task?.kind || "",
      title:
        card.getAttribute("data-card-title") ||
        policyText(task, "category", task?.category) ||
        t("card.title.problemFallback"),
      description:
        card.getAttribute("data-card-edit-description") ||
        task?.description ||
        card.getAttribute("data-card-description") ||
        "",
    };
  }

  _openDeleteProblem(problem) {
    if (this._deletingProblem) return;
    this._activeProblem = problem;
    this._setDialogError("analysis-delete-error", "");
    const title = this.querySelector(
      ":scope > .home > #analysis-delete-dialog #analysis-delete-title",
    );
    if (title) {
      title.textContent = t("analysis.deleteDialog.titleFor", {
        title: problem.title,
      });
    }
    openCardDeletion(
      this,
      problem,
      /** @type {HTMLDialogElement} */ (this._analysisDeleteDialog),
    );
  }

  async _onTaskDetailsSaved(card, result, options, showSavedActionCard) {
    if (!options?.customAction || !result?.task || !this.isConnected) {
      if (this.isConnected) await this.connectedCallback();
      return false;
    }
    const siteId = this._siteId;
    const release = holdCompletionCard(this, card);
    const controller = new AbortController();
    const dismiss = () => {
      release();
      controller.abort();
    };
    this._savedActionReceipts.add(dismiss);
    let receipt;
    try {
      this._applyTaskResult(card.getAttribute("data-task-id"), result.task);
      receipt = await showSavedActionCard(card, result.task, {
        signal: controller.signal,
      });
    } finally {
      this._savedActionReceipts.delete(dismiss);
      release();
    }
    if (!this.isConnected || this._siteId !== siteId) return Boolean(receipt);
    if (controller.signal.aborted) {
      // Navigation cancels only the receipt. A duplicate edit can also update
      // rows absent from the returned root, so reconcile every worklist even
      // when the newly selected tab's cached statuses are still fresh.
      void this.connectedCallback();
      return Boolean(receipt);
    }
    const restoreFocus =
      card.contains(document.activeElement) ||
      document.activeElement === document.body;
    if (receipt?.viewRequested) {
      this._activateHomeTab(receipt.destination);
      this._focusIssueCard(result.task.taskId);
    } else {
      if (restoreFocus) this._focusAfterRender = "home-tab-current";
      if (this._homeModel) this._renderHome(this._homeModel);
    }
    // The response is authoritative; refresh all lists behind the receipt.
    void this.connectedCallback();
    return Boolean(receipt);
  }

  _openEditProblem(problem) {
    const trigger = document.activeElement;
    void import("./task-details-dialog.js").then(
      async ({ openDescriptionDetails }) => {
        const itemId = await this._localQuestionItemId(problem.itemId);
        openDescriptionDetails(
          { ...problem, itemId: itemId || problem.itemId },
          trigger,
          () => {
            if (this.isConnected) return this.connectedCallback();
          },
        );
      },
    );
  }

  async _confirmDeleteProblem() {
    const problem = this._activeProblem;
    if (!problem || this._deletingProblem) return;
    if (!problem.checkId || !problem.artifactId || !problem.conditionId) {
      this._setDialogError(
        "analysis-delete-error",
        missingConditionMessage(problem, "deleted"),
      );
      return;
    }

    this._deletingProblem = true;
    const button = this.querySelector(
      ":scope > .home > #analysis-delete-dialog #analysis-delete-confirm",
    );
    const focusUndo = button?.matches(":focus-visible") || false;
    setBusy(button, true);
    this._setDialogError("analysis-delete-error", "");
    try {
      await deleteAnalysisCard(
        this,
        problem,
        async () => {
          const localProblem = {
            ...problem,
            itemId: (await this._localQuestionItemId(problem.itemId)) || "",
          };
          let removed = false;
          const deleteLocally = () => {
            if (removed) return;
            removed = true;
            this._deleteProblemLocally(localProblem);
          };
          await rejectProblemCondition(localProblem, {
            requestId: this._requestId("delete", problem),
            deleteLocally,
            onRefreshFailure: deleteLocally,
          });
          // Retained finished checks must also remember the rejection, even
          // when the shared refresh helper only updates the current check.
          deleteLocally();
        },
        () => {
          if (this._homeModel) this._renderHome(this._homeModel);
        },
        { focusUndo, address: this._site?.address || "" },
      );
      this._activeProblem = null;
    } catch (err) {
      console.error("delete analysis condition failed", err);
      showDeleteErrorToast();
    } finally {
      this._deletingProblem = false;
      setBusy(button, false);
    }
  }

  _deleteProblemLocally(problem) {
    rejectConditionLocally(problem);
  }

  async _resolveAnalysisProblem(problem, card) {
    if (!problem.taskId) {
      if (card.isConnected) await slideCompletedCard(card);
      this._markAnalysisProblemResolved(problem);
      openOverlayDialog(
        /** @type {HTMLDialogElement} */ (this._analysisSuccessDialog),
        "analysis-success",
      );
      return;
    }

    if (problem.actionKind === "escalation") {
      show311FilingToast(problem);
      const result = await completeCardAction(problem.taskId, {
        completionMethod: "311_filed",
      }).catch((err) => {
        console.error("escalation failed", err);
        return null;
      });
      if (!isAccepted311Filing(result?.task)) {
        show311ErrorToast();
        return;
      }
      this._expireRemainingLists(); // filed → In-progress on the server
      if (card.isConnected) await slideCompletedCard(card);
      this._markAnalysisProblemResolved(problem, { taskStatus: null });
      this._applyTaskResult(problem.taskId, result.task);
      void this._refreshAfterAction();
      return;
    }

    try {
      const result = await completeCardAction(problem.taskId, {
        completionMethod: "manual",
      });
      if (card.isConnected) await slideCompletedCard(card);
      this._markAnalysisProblemResolved(problem, {
        taskStatus:
          result?.task?.status === "in_progress" ? "in_progress" : "resolved",
      });
      this._applyTaskResult(problem.taskId, result?.task);
      openOverlayDialog(
        /** @type {HTMLDialogElement} */ (this._analysisSuccessDialog),
        "analysis-success",
      );
      // The reload starts now; every paint it (or anything else) requests is
      // held by _renderHome while the dialog is open and lands on its close.
      void this._refreshAfterAction();
    } catch (err) {
      console.error("resolve task failed", err);
      showActionSaveErrorToast();
    }
  }

  async _answerAnalysisQuestion(problem, button) {
    if (!(button instanceof HTMLButtonElement)) return;
    const answerKey = button.getAttribute("data-answer-key") || "";
    const answerValue = button.getAttribute("data-answer-value") === "true";
    const answerLabel = button.textContent?.trim() || "";
    if (!problem.itemId || !problem.conditionId || !answerKey) {
      showAnswerSaveErrorToast();
      return;
    }
    if (this._answeringConditionIds.has(problem.conditionId)) return;

    const answerSiteId = this._siteId;
    const answerGeneration = this._homeRefreshGeneration;
    const questions = [
      ...this.querySelectorAll(".analysis-card[data-condition-id]"),
    ].filter((card) => card.querySelector('[data-analysis-action="answer"]'));
    const currentIndex = questions.indexOf(button.closest?.(".analysis-card"));
    const nextQuestion =
      questions[currentIndex + 1] ||
      questions[currentIndex - 1] ||
      questions[currentIndex];
    this._questionAnchor = nextQuestion
      ? {
          id: nextQuestion.getAttribute("data-condition-id"),
          itemId: nextQuestion.getAttribute("data-item-id"),
          checkId: nextQuestion.getAttribute("data-check-id"),
          top: nextQuestion.getBoundingClientRect().top,
          keyboard: button.matches?.(":focus-visible"),
        }
      : null;
    this._answeringConditionIds.add(problem.conditionId);
    setQuestionAnswerBusy(this, problem.conditionId, true);
    this._setInlineProblemError(problem, "");
    let confirmationPending = false;
    try {
      const persisted = (this._homeModel?.pendingQuestions || []).find(
        (item) => item.id === problem.itemId,
      );
      const localItemId = persisted
        ? await this._localQuestionItemId(problem.itemId)
        : problem.itemId;
      const validated = this._sessionItems(
        this._homeModel?.pendingSession,
      ).find((item) => item.id === localItemId);
      const result =
        persisted && !localItemId
          ? await submitConditionAnswers(
              (persisted || validated).analysis.assessment.assessmentId,
              problem.conditionId,
              { answers: { [answerKey]: answerValue } },
            )
          : await answerAnalysisQuestion(
              localItemId,
              problem.conditionId,
              answerKey,
              answerValue,
              !this._homeModel?.localGuidancePending
                ? validated?.analysis
                : undefined,
            );
      if (
        answerSiteId !== this._siteId ||
        answerGeneration !== this._homeRefreshGeneration
      )
        return;
      const currentItem = this._sessionItems(
        this._homeModel?.pendingSession,
      ).find((item) => item.id === localItemId);
      const expectedId = (validated || persisted)?.analysis?.assessment
        ?.assessmentId;
      if (
        currentItem?.analysis?.assessment?.assessmentId &&
        expectedId &&
        currentItem.analysis.assessment.assessmentId !== expectedId &&
        currentItem.analysis.assessment.assessmentId !==
          result.assessmentItem?.assessmentId
      )
        return;
      // Recovery reads issued before this answer must not restore the old question.
      this._guidanceGeneration = (this._guidanceGeneration || 0) + 1;
      if (persisted || validated) {
        // Publish the authoritative answer immediately, even while GSI2 catches up.
        if (this._homeModel)
          this._homeModel = {
            ...this._homeModel,
            pendingSession: this._homeModel.pendingSession
              ? {
                  ...this._homeModel.pendingSession,
                  items: this._sessionItems(this._homeModel.pendingSession).map(
                    (item) =>
                      item.id === localItemId
                        ? {
                            ...item,
                            analysis: {
                              ...item.analysis,
                              assessment:
                                result.assessmentItem ||
                                item.analysis.assessment,
                              conditions: (item.analysis.conditions || []).map(
                                (condition) =>
                                  condition.conditionId === problem.conditionId
                                    ? result.conditionItem || condition
                                    : condition,
                              ),
                              tasks: [
                                ...(item.analysis.tasks || []).filter(
                                  (task) =>
                                    task.conditionId !== problem.conditionId,
                                ),
                                ...(result.taskItem ? [result.taskItem] : []),
                              ],
                            },
                          }
                        : item,
                  ),
                }
              : null,
            pendingQuestions: (this._homeModel.pendingQuestions || []).flatMap(
              (item) => {
                if (item.id !== persisted?.id) return [item];
                return result.conditionItem?.status === "needs_answer"
                  ? [
                      {
                        ...item,
                        analysis: {
                          ...item.analysis,
                          conditions: [result.conditionItem],
                          assessment:
                            result.assessmentItem || item.analysis.assessment,
                        },
                      },
                    ]
                  : [];
              },
            ),
          };
        if (result.taskItem) {
          this._confirmedTasks ??= new Map();
          this._confirmedTasks.set(result.taskItem.taskId, result.taskItem);
          this._applyTaskResult(result.taskItem.taskId, result.taskItem);
        }
        const assessmentId = result.assessmentItem?.assessmentId || expectedId;
        if (assessmentId)
          void this._quietQuestionRefresh(
            assessmentId,
            result.assessmentItem?.assessmentRevision || 0,
          );
      }
      if (
        answerSiteId === this._siteId &&
        answerGeneration === this._homeRefreshGeneration
      ) {
        // The receipt line and the card's hold at the top of its tray last
        // for this visit only; the next load uses the regular order.
        this._answerReceipts.set(problem.conditionId, answerLabel);
        showQuestionAnswerUpdated(this, problem.conditionId, {
          itemId: problem.itemId,
          onComplete: () =>
            this._finishQuestionConfirmation(
              problem.conditionId,
              answerSiteId,
              answerGeneration,
            ),
        });
        confirmationPending = true;
      }
    } catch (err) {
      if (
        answerSiteId !== this._siteId ||
        answerGeneration !== this._homeRefreshGeneration
      )
        return;
      this._questionAnchor = null;
      console.error("answer condition failed", err);
      showAnswerSaveErrorToast();
    } finally {
      if (!confirmationPending) {
        this._answeringConditionIds.delete(problem.conditionId);
        if (!this._answeringConditionIds.size && this._homeModel)
          this._renderHome(this._homeModel);
        setQuestionAnswerBusy(this, problem.conditionId, false);
      }
    }
  }

  _finishQuestionConfirmation(conditionId, siteId, generation) {
    finishQuestionAnswerFocus(this, conditionId);
    this._answeringConditionIds.delete(conditionId);
    if (
      !this.isConnected ||
      this._siteId !== siteId ||
      this._homeRefreshGeneration !== generation
    )
      return;
    // Another visible confirmation still owns the current order.
    if (this._answeringConditionIds.size) return;
    const active = document.activeElement;
    if (
      this._questionAnchor?.keyboard &&
      active &&
      active !== document.body &&
      active.closest(".analysis-card")?.getAttribute("data-condition-id") !==
        conditionId
    )
      this._questionAnchor.keyboard = false;
    const anchorCard =
      this._questionAnchor &&
      [...this.querySelectorAll(".analysis-card[data-condition-id]")].find(
        (card) =>
          card.getAttribute("data-condition-id") === this._questionAnchor.id &&
          card.getAttribute("data-item-id") === this._questionAnchor.itemId &&
          card.getAttribute("data-check-id") === this._questionAnchor.checkId,
      );
    if (anchorCard)
      this._questionAnchor.top = anchorCard.getBoundingClientRect().top;
    this._renderHome(this._homeModel);
    setQuestionAnswerBusy(this, conditionId, false);
  }

  _restoreQuestionAnchor() {
    const anchor = this._questionAnchor;
    if (!anchor) return;
    this._questionAnchor = null;
    const card = [
      ...this.querySelectorAll(".analysis-card[data-condition-id]"),
    ].find(
      (node) =>
        node.getAttribute("data-condition-id") === anchor.id &&
        node.getAttribute("data-item-id") === anchor.itemId &&
        node.getAttribute("data-check-id") === anchor.checkId,
    );
    if (!card) {
      const next = this.querySelector(".analysis-card button:not([disabled])");
      if (anchor.keyboard && next instanceof HTMLElement)
        next.focus({ preventScroll: true });
      return;
    }
    window.scrollBy({
      top: card.getBoundingClientRect().top - anchor.top,
      behavior: "instant",
    });
    if (anchor.keyboard) {
      const button = card.querySelector("button:not([disabled])");
      if (button instanceof HTMLElement) button.focus({ preventScroll: true });
    }
  }

  async _quietQuestionRefresh(assessmentId, revision) {
    const siteId = this._siteId;
    const generation = this._guidanceGeneration;
    try {
      const latest = await getAssessmentGuidance(assessmentId);
      if (
        !this.isConnected ||
        this._siteId !== siteId ||
        generation !== this._guidanceGeneration ||
        latest.assessment?.assessmentId !== assessmentId ||
        !this._homeModel ||
        (latest.assessment?.assessmentRevision || 0) < revision
      )
        return;
      // The answer response already supplied the new task. Refresh remaining
      // questions without clearing the list or introducing loading placeholders.
      const pendingQuestions = this._homeModel.pendingQuestions.flatMap(
        (item) => {
          if (item.analysis.assessment.assessmentId !== assessmentId)
            return [item];
          const id = item.analysis.conditions[0]?.conditionId;
          const condition = (latest.conditions || []).find(
            (entry) => entry.conditionId === id,
          );
          return condition?.status === "needs_answer"
            ? [
                {
                  ...item,
                  analysis: {
                    ...item.analysis,
                    assessment: latest.assessment,
                    conditions: [condition],
                  },
                },
              ]
            : [];
        },
      );
      this._renderHome({ ...this._homeModel, pendingQuestions });
    } catch {
      /* The authoritative answer remains visible; later refreshes reconcile. */
    }
  }

  _markAnalysisProblemResolved(problem, { taskStatus = "resolved" } = {}) {
    if (problem.itemId) resolveConditionLocally(problem);
    if (problem.taskId && taskStatus) {
      this._setTaskOverride(problem.taskId, taskStatus);
    }
  }

  /** Resolve synthetic recovered-card ids to their retained local evidence. */
  async _localQuestionItemId(itemId) {
    const persisted = (this._homeModel?.pendingQuestions || []).find(
      (item) => item.id === itemId,
    );
    if (!persisted) return itemId;
    const items = [
      ...this._sessionItems(getCurrentCheck()),
      ...(await loadFinishedChecks(this._siteId)).flatMap((check) =>
        this._sessionItems(check),
      ),
    ];
    return (
      items.find(
        (item) =>
          item.analysis?.assessment?.assessmentId ===
          persisted.analysis.assessment.assessmentId,
      )?.id || null
    );
  }

  _sessionItem(problem) {
    return [
      ...(this._homeModel?.pendingQuestions || []),
      ...this._sessionItems(this._homeModel?.pendingSession),
      ...this._sessionItems(getCurrentCheck()),
    ].find((item) => item.id === problem.itemId);
  }

  _setInlineProblemError(problem, message) {
    const card = [
      ...this.querySelectorAll(
        ":scope > .home > .home-region--results .analysis-card",
      ),
    ].find(
      (candidate) =>
        candidate.getAttribute("data-task-id") === problem.taskId &&
        (!problem.conditionId ||
          candidate.getAttribute("data-condition-id") === problem.conditionId),
    );
    const error = card?.querySelector(".actioncard__error");
    if (!(error instanceof HTMLElement)) return;
    error.textContent = message;
    error.hidden = !message;
  }

  _setDialogError(id, message) {
    // Scoped past the embedded <perimeter-check>, which renders the same dialog ids.
    setDialogError(this, `:scope > .home > .analysis-dialog #${id}`, message);
  }

  _requestId(action, problem) {
    return requestId(
      problem.checkId,
      problem.artifactId,
      problem.conditionId,
      action,
    );
  }

  _onAction(card, task, btn) {
    task = this._tasksById?.get(task.taskId) || task;
    const action = btn.getAttribute("data-action");
    if (action === "duplicate") {
      const decorated = projectDuplicateTasks(
        [task],
        this._duplicateLinks,
      ).find((t) => t.taskId === task.taskId);
      if (!decorated?.duplicate) return;
      openDuplicateIssue(decorated, btn, {
        onSeparated: (restored) => {
          this._taskOverrides = readTaskStatusOverrides();
          this._confirmedTasks?.delete(task.taskId);
          if (restored) this._applyTaskResult(restored.taskId, restored);
          this._duplicateLinks.delete(task.taskId);
          if (this.isConnected) void this.connectedCallback();
        },
        onOriginal: (original, trigger) =>
          void this._openTaskUpdate(original, trigger),
      });
    } else if (action === "undo-auto-proof") {
      const siteId = this._siteId;
      const focus = btn.matches(":focus-visible");
      const saved = this._run(
        card,
        () =>
          createTaskUpdate(task.taskId, {
            type: "undo_auto_proof",
            proofUpdateId: task.autoProofUpdateId,
          }),
        { pending: { button: btn } },
      );
      void saved.then(async (result) => {
        if (!result?.task || this._siteId !== siteId) return;
        this._applyTaskResult(task.taskId, result.task);
        await this._refreshAfterAction();
        const next =
          focus &&
          this.querySelector(
            `[data-task-id="${CSS.escape(task.taskId)}"] [data-action="add-proof"]`,
          );
        if (next instanceof HTMLElement) next.focus();
      });
    } else if (action === "add-proof") {
      void this._taskSheets().openUpdates(task, btn, "results");
    } else if (action === "mark-resolved") {
      void this._taskSheets().openUpdates(task, btn, "resolve");
    } else if (action === "update") {
      void this._openTaskUpdate(task, btn);
    } else if (action === "view311") {
      void this._open311Detail(task, btn);
    } else if (action === "done") {
      toggleCardCompletion(this, card, btn, {
        task,
        onSaved: (taskResult) => {
          this._setTaskOverride(
            taskResult.taskId || task.taskId,
            taskResult.status === "in_progress" ? "in_progress" : "resolved",
          );
          this._applyTaskResult(task.taskId, taskResult);
        },
        render: () => this._refreshAfterAction(),
      });
    } else if (action === "file311") {
      // Filing runs inside the request (5–20 s) unless it is queued for the
      // background worker: the button says so at once, and the toast names
      // the card the moment the response lands, before the slide and the
      // reload. A retry after a failed background filing is already in
      // progress, so its card stays put.
      const title = taskCardTitle(task);
      const retry = filing311State(task) === "failed";
      show311FilingToast(task, title);
      void this._run(
        card,
        () =>
          completeCardAction(task.taskId, {
            completionMethod: "311_filed",
          }),
        {
          requireSubmitted311: true,
          animateOnSuccess: !retry,
          pending: { button: btn, label: t("today.action.filing") },
        },
      ).then((result) => {
        if (!result) return;
        this._applyTaskResult(task.taskId, result.task);
        // A retry replaces the failed outcome the watcher held over lists.
        const savedId = result.task.taskId || task.taskId;
        if (this._confirmedTasks?.has(savedId))
          this._confirmedTasks.set(savedId, result.task);
        // Filed → In-progress on the server. The override (which also expires
        // the remaining lists) keeps the card there if a reload's open-list
        // read lands before the worklist index has caught up.
        this._setTaskOverride(savedId, "in_progress");
        void this._refreshAfter311();
      });
    }
  }

  /** Keep confirmed completions through missing or stale status-index reads.
   * @param {Record<string, any>[]} tasks
   * @param {boolean} [acknowledge] authoritative reads can retire older confirmations
   * @param {boolean} [includeOpen] unvalidated optimistic open tasks must not reappear
   */
  _reconcileConfirmedTasks(tasks, acknowledge = false, includeOpen = true) {
    const confirmed = this._confirmedTasks;
    if (!confirmed?.size) return tasks;
    if (acknowledge) {
      for (const [id, task] of confirmed) {
        const matches = tasks.filter((entry) => entry.taskId === id);
        if (
          matches.length &&
          matches.every(
            (entry) =>
              entry.status === "superseded" ||
              (entry.updatedAt && entry.updatedAt >= task.updatedAt),
          )
        )
          confirmed.delete(id);
      }
    }
    const merged = new Map(tasks.map((task) => [task.taskId, task]));
    for (const [id, task] of confirmed) {
      if (!includeOpen && task.status === "open") continue;
      merged.set(id, { ...merged.get(id), ...task });
    }
    return [...merged.values()];
  }

  /**
   * Fold a completion response into the model so the card changes tabs on
   * the next paint instead of after a full reload. The server record is
   * authoritative; it is merged over the list record to keep hydrated
   * fields (thumbnail, 311 status) the response does not carry.
   */
  _applyTaskResult(taskId, task) {
    if (task?.taskId && task.taskId !== taskId) {
      this._taskOverrides = clearTaskStatusOverrides(taskId);
      this._confirmedTasks?.delete(taskId);
    }
    const model = this._homeModel;
    if (!model || !taskId || !task) return;
    // Shared duplicate actions return the original task, not the clicked
    // observation. Never merge its identity or evidence into that observation.
    taskId = task.taskId || taskId;
    // Keep the authoritative action result over cached or lagging list reads.
    // Otherwise a refresh after the exit animation can briefly repaint the
    // pre-action card (or an older queued-filing confirmation can win).
    this._confirmedTasks ??= new Map();
    this._confirmedTasks.set(taskId, task);
    const known = model.tasks.some((entry) => entry.taskId === taskId);
    const tasks = known
      ? model.tasks.map((entry) =>
          entry.taskId === taskId ? { ...entry, ...task } : entry,
        )
      : [...model.tasks, task];
    this._homeModel = { ...model, tasks };
    // Duplicate projections prefer the original cached on their link over
    // the worklist record. Keep every linked observation on the same state.
    this._duplicateLinks = new Map(
      [...this._duplicateLinks].map(([sourceId, link]) => [
        sourceId,
        link.original?.taskId === taskId
          ? { ...link, original: { ...link.original, ...task } }
          : link,
      ]),
    );
  }

  /**
   * Paint the updated model now; the full reload (every list, 311 statuses,
   * duplicates) runs behind it rather than gating the UI. Returns the reload
   * so a caller that places focus afterwards (the checklist) waits for the
   * final paint, which replaces the home subtree again.
   */
  _refreshAfterAction() {
    if (this._homeModel) this._renderHome(this._homeModel);
    return this.connectedCallback();
  }

  /** A filing changes task lists, not the whole home screen. Keep confirmed
   * cards visible while refreshing and leave other tabs stale until opened. */
  _refreshAfter311() {
    for (const status of this._taskListFreshness.keys())
      this._taskListFreshness.set(status, 0);
    if (this._homeModel) this._renderHome(this._homeModel);
    const siteId = this._siteId;
    const generation = this._homeRefreshGeneration;
    const previous = this._filingRefresh;
    if (
      previous &&
      previous.siteId === siteId &&
      previous.generation === generation
    ) {
      previous.dirty = true;
      return previous.promise;
    }
    const entry = { siteId, generation, dirty: true, promise: null };
    this._filingRefresh = entry;
    const current = () =>
      this.isConnected &&
      this._siteId === siteId &&
      this._homeRefreshGeneration === generation;
    const run = async () => {
      while (current() && entry.dirty) {
        let blockers;
        while (
          current() &&
          (blockers = [
            this._homeRefresh,
            this._remainingRefresh,
            this._tabRefreshBatch?.promise,
          ].filter(Boolean)).length
        ) {
          await Promise.allSettled(blockers);
        }
        if (!current()) return;
        // Reads started before filing may have stamped their lists fresh.
        // Invalidate after they settle and coalesce all filings seen so far.
        entry.dirty = false;
        for (const status of this._taskListFreshness.keys())
          this._taskListFreshness.set(status, 0);
        await this._refreshActiveTab();
        // A home load can begin while the lazy refresh module is loading.
        if (this._homeRefresh || this._remainingRefresh) entry.dirty = true;
      }
    };
    entry.promise = run().finally(() => {
      if (this._filingRefresh === entry) this._filingRefresh = null;
    });
    return entry.promise;
  }

  /**
   * @param {Element} card
   * @param {{ action?: string, label?: string }} busy the in-flight action's
   *   button kind and pending label
   */
  _setCardBusy(card, { action, label }) {
    card.querySelectorAll("button").forEach((b) => (b.disabled = true));
    const button = action
      ? card.querySelector(`[data-action="${action}"]`)
      : null;
    if (button && label) {
      // Label as text (it's translated copy), animated dots as trusted
      // presentation markup; restore() resets textContent, dropping the span.
      button.textContent = label;
      button.insertAdjacentHTML("beforeend", animatedEllipsis());
    }
    // Busy goes on the triggering button, not the card: the card-level hook
    // styles the checklist box as a spinner, which is wrong for a filing.
    (button || card).setAttribute("aria-busy", "true");
  }

  /** Re-apply in-flight action state to freshly rendered cards. */
  _applyBusyCards() {
    if (!this._busyCards.size) return;
    this.querySelectorAll(
      ":scope > .home > .home-region--results [data-task-id]",
    ).forEach((card) => {
      const busy = this._busyCards.get(card.getAttribute("data-task-id"));
      if (busy) this._setCardBusy(card, busy);
    });
  }

  _setTaskOverride(taskId, status) {
    const overrides = {
      ...readTaskStatusOverrides(),
      // Only new action results get this marker; never stamp legacy entries.
      [taskId]: { status, updatedAt: new Date().toISOString(), version: 1 },
    };
    writeTaskStatusOverrides(overrides);
    this._taskOverrides = overrides;
    this._expireRemainingLists();
  }

  // Run a task mutation: disable the card's buttons, and on success re-render the
  // whole view so the worklist and the "To do" count stay consistent; on failure
  // re-enable the card. Failures use the standardized app toast. A 200 with a
  // failed app action still counts as a failure and leaves the task available
  // to retry.
  async _run(
    card,
    fn,
    {
      requireSubmitted311 = false,
      animateOnSuccess = false,
      pending = null,
      onSuccess = null,
    } = {},
  ) {
    const err = card.querySelector(".actioncard__error");
    // The card shows it is busy from the first frame. Renders are not held
    // during the request: `_busyCards` lets `_applyBusyCards` re-apply the
    // state to a repainted card, so tabs, remaining lists and hydration keep
    // painting while a 5–20 s filing runs.
    const taskId = card.getAttribute("data-task-id");
    const busy = {
      action: pending?.button?.dataset.action,
      label: pending?.label,
    };
    const pendingLabel = pending?.button?.textContent;
    if (taskId) this._busyCards.set(taskId, busy);
    this._setCardBusy(card, busy);
    const release = () => {
      if (taskId) this._busyCards.delete(taskId);
    };
    const restore = () => {
      release();
      if (!card.isConnected && this._homeModel) {
        // A repaint during the request replaced the card: paint it idle.
        this._renderHome(this._homeModel);
        return;
      }
      card.querySelectorAll("button").forEach((b) => (b.disabled = false));
      if (pending?.button) {
        pending.button.textContent = pendingLabel;
        pending.button.removeAttribute("aria-busy");
      } else card.removeAttribute("aria-busy");
    };
    if (err) {
      err.hidden = true;
      err.textContent = "";
    }
    try {
      const result = await fn();
      const task = result?.task;
      const failure =
        requireSubmitted311 && !isAccepted311Filing(task)
          ? appActionFailureMessage(task, { includeUnsubmitted311: true }) ||
            "We couldn't file this ticket right now. Please try again."
          : appActionFailureMessage(task);
      if (failure) {
        // A worklist read during filing can replace the open task with its
        // temporary `completing` record. Restore the authoritative failure
        // response before repainting, and discard reads from that attempt.
        if (task && taskId) {
          this._applyTaskResult(taskId, task);
          this._expireRemainingLists();
          if (this._remainingStatus === "pending") this._startRemainingLoad();
          if (task.taskId && task.taskId !== taskId && this._homeModel) {
            // Cancel duplicate reads started before the failed shared action.
            invalidateDuplicateIssues(this._siteId);
            this._watchDuplicates(this._homeModel.tasks);
          }
        }
        restore();
        if (requireSubmitted311) show311ErrorToast(card);
        else showActionSaveErrorToast(undefined, card);
        return;
      }
      onSuccess?.(result);
      if (animateOnSuccess && card.isConnected) {
        await slideCompletedCard(card);
      }
      return result || true;
    } catch (e) {
      console.error("task action failed", e);
      restore();
      if (requireSubmitted311) show311ErrorToast(card);
      else showActionSaveErrorToast(undefined, card);
      return false;
    } finally {
      release();
    }
  }

  // Backend unreachable on load. Online-only: surface it with a retry rather than
  // silently degrading (offline is post-MVP; no local read fallback).
  _renderError() {
    if (isDeletingAnalysisCard(this) || isCompletingAnalysisCard(this)) {
      this._deferredDeletionRender = true;
      return;
    }
    const identity = this._siteIdentity();
    this.innerHTML = errorView({ identity });
    this.querySelector("#retry")?.addEventListener("click", () =>
      this.connectedCallback(),
    );
  }
}

customElements.define("today-view", TodayView);
