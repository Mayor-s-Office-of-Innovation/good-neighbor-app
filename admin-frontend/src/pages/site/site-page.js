// The Site page: a Site record and its tabs. It owns the Site and its tab
// data, so its tests fake only the Site's calls.
import { START_UP_LISTS } from "../../admin-catalog.js";
import { mixActions } from "../../mix-actions.js";
import { escapeHtml, formatTimestamp } from "../../dom.js";
import {
  controlValue,
  hasDirtyForm,
  syncSiteDetailsForm,
} from "../../form-state.js";
import {
  bindEnrollmentCodeExpiry,
  clearEnrollmentCodeView,
} from "../../enrollment-code-view.js";
import { syncEnrollmentRequests } from "../../enrollment-request.js";
import {
  confirmDiscardChanges,
  discardChangesDialog,
  entityBreadcrumb,
} from "../shared.templates.js";
import { siteSectionNav, siteSectionView } from "./record.templates.js";
import { bindAddressLookup } from "./address-lookup.js";
import { bindManagerAssignmentSearch } from "./manager-assignment-search.js";
import { applySiteCapabilities } from "./site-capabilities.js";
import { listenForControls, pageState } from "../page-events.js";
import { mergeEvents, pageMessages } from "./page-support.js";
import {
  prepareSiteRecord,
  prepareTrackedForms,
  siteRecordEvents,
} from "./record.bindings.js";
import {
  prepareSiteOversight,
  siteOversightEvents,
} from "./oversight.bindings.js";
import {
  prepareSiteCompliance,
  siteComplianceEvents,
} from "./compliance.bindings.js";
import { prepareSiteAccess, siteAccessEvents } from "./access.bindings.js";
import { siteManagerAccessEvents } from "./manager.bindings.js";
import { insightsOn } from "../insights/insights-page.js";
import { routeMode, safeReturnPath } from "../insights/insights-routes.js";
import { insightsReturnLink } from "../insights/shell.templates.js";
import { currentSiteSection, siteRecordActions } from "./record.actions.js";
import { siteOversightActions } from "./oversight.actions.js";
import { siteComplianceActions } from "./compliance.actions.js";
import { siteAccessActions } from "./access.actions.js";
import { siteManagerAccessActions } from "./manager.actions.js";
import { enrollmentCodeActions } from "../enrollment-code.actions.js";

/**
 * @typedef {{ name: string, id?: string }} Route
 * @typedef {import("../../admin-catalog.js").AdminCatalog} AdminCatalog
 * @typedef {import("../../admin-session.js").AdminSession} AdminSession
 * @typedef {AdminSitePage & typeof pageMessages & typeof siteRecordActions & typeof siteOversightActions & typeof siteComplianceActions & typeof siteAccessActions & typeof siteManagerAccessActions & typeof enrollmentCodeActions} SitePageElement
 */

const siteEvents = mergeEvents(
  siteRecordEvents,
  siteOversightEvents,
  siteComplianceEvents,
  siteAccessEvents,
  siteManagerAccessEvents,
);

export class AdminSitePage extends HTMLElement {
  constructor() {
    super();
    this.state = pageState(this, {
      site: null,
      assignedUsers: [],
      assignedComplianceManagers: [],
      availableSiteUsers: [],
      providerManagerAssignments: [],
      siteTerms: [],
      letterEmailHistory: [],
      letterEmailUncertain: false,
      managerMemberships: [],
      managerGrants: [],
      devices: [],
      issuedCode: null,
      siteSaveMessage: "",
      siteSaveError: "",
      siteSaving: false,
      perimeterSaving: false,
      perimeterMessage: "",
      perimeterError: "",
      revocationMessage: "",
      managerMembershipRemovalTarget: null,
    });
    // Bumped by open() and leave(), so a read or save from an earlier visit stops there.
    this.visit = 0;
    // render() draws this route, not the URL, so a late redraw shows the right Site.
    /** @type {Route | null} */
    this.route = null;
    // Set before open() by <admin-app>'s createPage() or a test's mountPage().
    /** @type {AdminCatalog} */
    this.catalog = /** @type {any} */ (null);
    /** @type {AdminSession} */
    this.session = /** @type {any} */ (null);
    /** @type {{ siteId: string, path: string } | null} */
    this.insightsReturn = null;
  }

  connectedCallback() {
    // Captured, so events that don't bubble still reach their control; Site controls nest, so every match runs.
    this.stopListening = listenForControls(
      this,
      siteEvents,
      Object.keys(siteEvents),
      true,
    );
    window.addEventListener("pagehide", this.clearDisplayedEnrollmentCodes);
    document.addEventListener("visibilitychange", this.reconcileLetters);
    // A shell redraw reattaches this page on the same visit; redrawing would lose unsaved edits.
    if (this.renderedVisit !== this.visit) this.render();
  }

  disconnectedCallback() {
    this.stopListening?.();
    window.removeEventListener("pagehide", this.clearDisplayedEnrollmentCodes);
    document.removeEventListener("visibilitychange", this.reconcileLetters);
    // A shell redraw reattaches this page at once; only a real removal stops its work.
    queueMicrotask(() => {
      if (this.isConnected) return;
      this.deviceRevocationController?.abort();
      this.managerSearchCleanup?.();
      clearEnrollmentCodeView(this.state);
    });
  }

  // A background tab may have exhausted its polling window. Re-read the
  // signed document and delivery history without resubmitting either job.
  reconcileLetters = () => {
    const siteId = this.state.site?.siteId;
    if (
      document.hidden ||
      !siteId ||
      !this.querySelector("[data-site-letters]")
    )
      return;
    if (
      this.pendingLetterReview?.visit === this.visit ||
      this.pendingDeliveryJob ||
      this.state.site.letterState === "draft_pending"
    ) {
      this.letterStatusReads?.delete(siteId);
      void this.loadSiteLetters(siteId);
    }
  };

  /** Codes on screen are secrets, so they go when the browser hides the page. */
  clearDisplayedEnrollmentCodes = () => {
    clearEnrollmentCodeView(this.state);
    this.querySelectorAll("[data-enrollment-code]").forEach((node) =>
      node.remove(),
    );
  };

  /** Stop the last visit's reads, device revocation prompt and manager search. */
  endVisit() {
    this.visit++;
    this.siteReadController?.abort();
    this.deviceRevocationController?.abort();
    this.managerSearchCleanup?.();
    clearEnrollmentCodeView(this.state);
  }

  /** Drops the open Site unless the move is to Insights, so the Manage tab reopens it without a reread. @param {Route} [next] */
  leave(next) {
    this.endVisit();
    this.insightsReturn = null;
    // <admin-app> also leaves this page on the way back from Insights, with this Site as `next`.
    const back = next?.name === "site" && next.id === this.state.site?.siteId;
    if (routeMode(next?.name || "") !== "insights" && !back)
      this.state.site = null;
    this.route = null;
  }

  /** <admin-app> asks this before any route change, to warn before edits are lost. */
  hasUnsavedChanges() {
    const details = this.querySelector("#site-details-form");
    // syncSiteDetailsForm() sets data-is-dirty from the edited sections, so read it fresh.
    if (details instanceof HTMLFormElement) syncSiteDetailsForm(details);
    return hasDirtyForm(this);
  }

  /** Ask in this page's own dialog whether to drop its edits; true when the user discards. */
  confirmLeave() {
    return confirmDiscardChanges(this);
  }

  /**
   * Load what the route shows; false when a newer open() or leave() came first.
   * @param {Route} route
   * @returns {Promise<boolean>}
   */
  async open(route) {
    this.noteInsightsReturn(route.id || "");

    this.endVisit();
    this.route = route;
    const visit = this.visit;
    // The Site's breadcrumb, Provider and Program pickers and oversight lists need START_UP_LISTS.
    await this.catalog.ensure(START_UP_LISTS);
    if (visit !== this.visit) return false;
    const page = /** @type {SitePageElement} */ (this);
    const refresh =
      history.state?.returnScroll !== undefined ||
      new URLSearchParams(location.search).has("fix");
    return (
      (await page.openSite(route.id || "", false, refresh, false)) === true
    );
  }

  /** Kept per Site, since saves and section links drop the return query. @param {string} siteId */
  noteInsightsReturn(siteId) {
    const path = safeReturnPath(
      new URLSearchParams(location.search).get("return"),
    );
    if (path) this.insightsReturn = { siteId, path };
    else if (this.insightsReturn?.siteId !== siteId) this.insightsReturn = null;
  }

  /** @param {string} siteId @returns {string} */
  insightsReturnPath(siteId) {
    return insightsOn(this.session) && this.insightsReturn?.siteId === siteId
      ? this.insightsReturn.path
      : "";
  }

  /** @param {Route} route */
  shows(route) {
    return route.name === "site" && this.state.site?.siteId === route.id;
  }

  focusOnOpen() {
    /** @type {SitePageElement} */ (this).revealSite(
      currentSiteSection(this.session),
      true,
    );
  }

  /** @param {string} [savedDetailsSection] */
  render(savedDetailsSection) {
    const restoreDetails =
      this.renderedVisit === this.visit
        ? retainSiteDetails(
            this.querySelector("#site-details-form"),
            savedDetailsSection,
          )
        : null;
    this.renderedVisit = this.visit;
    this.managerSearchCleanup?.();
    const site = this.route && this.shows(this.route) ? this.state.site : null;
    if (!site) {
      this.innerHTML = "";
      return;
    }
    const activeSiteSection = currentSiteSection(this.session);
    const siteSubview =
      new URLSearchParams(window.location.search).get("view") || "";
    this.innerHTML = `
      <section class="site-page site-record">
        ${insightsReturnLink(this.insightsReturnPath(site.siteId))}
        ${entityBreadcrumb("site", site, this.state.programs, this.state.providers)}
        <div class="panel__head">
          <div class="site-title">
            <h1 tabindex="-1">${escapeHtml(site.name)}</h1>
            <p class="muted site-title__updated">
              Last updated ${escapeHtml(formatTimestamp(site.updatedAt))}
            </p>
          </div>
        </div>
        ${siteSectionNav(site.siteId, activeSiteSection, this.state.capabilities.createEntities === true)}
        ${siteSectionView(this.state, activeSiteSection, siteSubview)}
        ${discardChangesDialog()}
      </section>
    `;
    bindEnrollmentCodeExpiry(this, this.state);
    bindAddressLookup(this);
    this.managerSearchCleanup = bindManagerAssignmentSearch(
      this.querySelector("#manager-membership-form"),
    );
    const page = /** @type {SitePageElement} */ (this);
    prepareSiteRecord(page);
    restoreDetails?.(this.querySelector("#site-details-form"));
    prepareSiteOversight(page);
    prepareTrackedForms(page);
    prepareSiteCompliance(page);
    prepareSiteAccess(page);
    this.applyCapabilities();
    syncEnrollmentRequests(this);
    page.reportPath(location.pathname + location.search);
  }

  applyCapabilities() {
    applySiteCapabilities(this, this.state);
  }
}

/** Restore the other edited sections after a same-visit update. */
function retainSiteDetails(form, savedSection) {
  if (!form || savedSection === "all") return null;
  const baseline = JSON.parse(form.dataset.sectionInitialValues || "{}");
  const edited = JSON.parse(form.dataset.editedSections || "[]").filter(
    (section) => {
      if (section === savedSection || !baseline[section]) return false;
      const changes = JSON.parse(baseline[section]).some(
        ([name, value]) => controlValue(form, name) !== value,
      );
      const query = form.querySelector("[data-address-query]");
      return (
        changes ||
        (section === "address" &&
          query &&
          query.value !== query.getAttribute("value"))
      );
    },
  );
  if (!edited.length) return null;
  const sections = edited.map((section) => {
    const selector = `[data-site-draft-section="${section}"]`;
    const fieldset = form.querySelector(selector);
    const values = [...(fieldset?.querySelectorAll("[name]") || [])].map(
      (control) => [control.name, control.value],
    );
    return { section, selector, fieldset, values };
  });
  return (next) => {
    if (!next) return;
    const initial = JSON.parse(next.dataset.sectionInitialValues || "{}");
    for (const { section, selector, fieldset, values } of sections) {
      // Keep the live address editor, including manual-entry state and listeners.
      if (section === "address" && fieldset)
        next.querySelector(selector)?.replaceWith(fieldset);
      else {
        for (const [name, value] of values) {
          const control = next.querySelector(`[name="${name}"]`);
          if (!control) continue;
          control.value = value;
          if (name === "lead-program-id")
            control.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
      initial[section] = baseline[section];
    }
    next.dataset.sectionInitialValues = JSON.stringify(initial);
    next.dataset.editedSections = JSON.stringify(edited);
    syncSiteDetailsForm(next);
  };
}

mixActions(
  AdminSitePage,
  pageMessages,
  siteRecordActions,
  siteOversightActions,
  siteComplianceActions,
  siteAccessActions,
  siteManagerAccessActions,
  enrollmentCodeActions,
);

customElements.define("admin-site-page", AdminSitePage);
