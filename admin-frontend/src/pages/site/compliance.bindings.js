import {
  activeSiteTerms,
  originalEnd,
  schedulePreview,
  shiftDay,
  todayPacific,
} from "./requirement-schedule.js";
import { wrapPrerequisite } from "../../action-required.js";
// Site compliance handlers, keyed by the control that starts each one.
import { actionFeedback } from "../../action-feedback.js";
import { adminApi } from "../../services/admin-api.js";
import { asForm } from "../../dom.js";
import {
  captureComplianceDraft,
  restoreComplianceDraft,
} from "../../compliance-profile-draft.js";
import { compliancePeriodErrorMessage } from "./save-error-messages.js";
import {
  controlValue,
  compliancePeriodValidationError,
  showFormSaveError,
} from "../../form-state.js";
import { navigate } from "../../router.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";

/**
 * @typedef {import("./site-page.js").SitePageElement} SitePageElement
 * @typedef {import("./record.bindings.js").SiteAction} SiteAction
 */

/** A click on the dialog itself, outside its card, is a click on the backdrop. @param {any} dialog @param {any} event */
function outsideReasonsDialog(dialog, event) {
  if (event.target !== dialog) return false;
  const bounds = dialog.getBoundingClientRect();
  return (
    event.clientX < bounds.left ||
    event.clientX > bounds.right ||
    event.clientY < bounds.top ||
    event.clientY > bounds.bottom
  );
}

/** @param {SitePageElement} page */
function syncPeriodFields(page) {
  const form = page.querySelector("#site-compliance-form");
  const selected = [
    ...page.querySelectorAll("wa-checkbox[name='terms-reason']"),
  ]
    .filter((checkbox) => checkbox.checked)
    .map((checkbox) => checkbox.value);
  const expiry = page.querySelector("[data-expiry-field]");
  const needsExpiry = selected.some((reason) => ["1", "6"].includes(reason));

  expiry?.toggleAttribute("required", needsExpiry);
  if (form instanceof HTMLFormElement) {
    const saveButton = /** @type {HTMLButtonElement | null} */ (
      form.querySelector("[data-save-button]")
    );
    if (saveButton) {
      saveButton.disabled =
        !schedulePreview(form) ||
        !controlValue(form, "terms-site-manager-id") ||
        Boolean(compliancePeriodValidationError(form));
    }
    const error = /** @type {HTMLElement | null} */ (
      form.querySelector("[data-form-save-error]")
    );
    if (error) {
      error.textContent = "";
      error.hidden = true;
    }
  }
}

/** @param {SitePageElement} page @param {any} form @param {Event} event */
async function saveTerms(page, form, event) {
  event.preventDefault();
  const currentForm = asForm(form);
  const validationError = compliancePeriodValidationError(currentForm);
  if (
    validationError ||
    !controlValue(currentForm, "terms-site-manager-id") ||
    !schedulePreview(currentForm)
  ) {
    return;
  }
  const saveButton = /** @type {HTMLButtonElement | null} */ (
    currentForm.querySelector("[data-save-button]")
  );
  if (saveButton) {
    saveButton.disabled = true;
    saveButton.textContent = "Saving…";
  }
  try {
    await page.createSiteTerms(currentForm);
  } catch (err) {
    const errorMessage = showFormSaveError(
      currentForm,
      compliancePeriodErrorMessage(err),
    );
    if (
      err instanceof Error &&
      [
        "generator_department_required",
        "site_manager_required",
        "letter_details_required",
        "site_assignment_required",
        "compliance_manager_profile_required",
      ].includes(err.message)
    ) {
      const id = page.state.site.siteId;
      const site = "/sites/" + encodeURIComponent(id);
      const targets = [];
      if (err.message === "generator_department_required")
        targets.push([
          "department",
          site + "?section=oversight&fix=department",
        ]);
      if (err.message === "site_manager_required")
        targets.push(["reviewManager", site + "?section=details&fix=manager"]);
      if (err.message === "letter_details_required") {
        // The Site may have changed since the form was opened.
        const latest = await adminApi
          .getSite(id, false, "settings")
          .catch(() => null);
        if (!currentForm.isConnected) return;
        const record = latest?.items?.find(
          (/** @type {any} */ row) => row.sk === "#META",
        );
        if (record && latest?.permissions?.canEdit !== false) {
          if (!record.name?.trim())
            targets.push(["name", site + "?section=details&fix=name"]);
          if (!record.address?.trim())
            targets.push(["address", site + "?section=details&fix=address"]);
          if (!record.oversight?.managingCityDepartment?.trim())
            targets.push([
              "department",
              site + "?section=oversight&fix=department",
            ]);
        }
      }
      if (!targets.length) errorMessage.append(" ", t("admin.fix.supervisor"));
      const links = [];
      for (const [key, path] of targets) {
        const a = document.createElement("a");
        a.href = path;
        a.textContent = t("admin.fix." + key);
        a.dataset.correction = "";
        a.dataset.route = "";
        a.addEventListener("click", (e) => {
          if (
            e.button !== 0 ||
            e.ctrlKey ||
            e.metaKey ||
            e.altKey ||
            e.shiftKey
          )
            return;
          page.session.complianceDraft = {
            ...captureComplianceDraft(currentForm, id),
            phase: "correction",
            correction: path,
          };
          currentForm.dataset.isDirty = "false";
        });
        links.push(a);
      }
      wrapPrerequisite(errorMessage, links);
    }
    if (err instanceof Error && err.message === "generator_contact_required") {
      const [before, after] = t("admin.compliance.generatorContactRequired", {
        profile: "{profile}",
      }).split("{profile}");
      const profileLink = document.createElement("a");
      profileLink.href = "/profile";
      profileLink.textContent = t("admin.profile.title");
      profileLink.addEventListener("click", (event) => {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        page.session.complianceDraft = captureComplianceDraft(
          currentForm,
          page.state.site.siteId,
        );
        navigate("/profile");
      });
      errorMessage.replaceChildren(before, profileLink, after || "");
      wrapPrerequisite(errorMessage);
    }
    if (saveButton) {
      saveButton.disabled = false;
      saveButton.textContent = t(
        currentForm.dataset.replace
          ? "admin.compliance.confirm"
          : "admin.letters.saveSend",
      );
    }
  }
}

/** @param {SitePageElement} page @param {string} [reuse] */
function openPeriod(page, reuse) {
  const dialog = page.querySelector("#new-checks-period-dialog");
  const blocked = page.querySelector("#perimeter-checks-prerequisite-error");
  if (blocked) {
    blocked.scrollIntoView?.({ block: "center" });
    blocked.querySelector("a")?.focus();
    return;
  }
  const active = activeSiteTerms(page.state.siteTerms);
  const source = reuse
    ? page.state.siteTerms.find(
        (term) =>
          (term.termsVersionId || term.sk || term.effectiveStart) === reuse,
      )
    : active;
  const field = (name) => dialog.querySelector('[name="' + name + '"]');
  dialog.querySelector("[data-reuse-note]").hidden = !reuse;
  const tomorrow = shiftDay(todayPacific(), 1);
  if (field("terms-start")) field("terms-start").value = tomorrow;
  if (field("terms-return")) field("terms-return").checked = false;
  const end = active && !reuse ? originalEnd(active) : "";
  field("terms-expiry").value = end && end >= tomorrow ? end : "";
  field("terms-checks-per-day").value = String(
    source?.requiredChecksPerDay ?? 3,
  );
  for (const check of dialog.querySelectorAll('[name="terms-reason"]')) {
    check.checked = source
      ? (source.reasons ?? []).map(String).includes(check.value) ||
        (check.value === "6" && source.underEnhancedMonitoring === true)
      : check.hasAttribute("checked");
  }
  const manager = field("terms-site-manager-id");
  const recipient = source?.letterInputs?.siteManagerId;
  const options = Array.from(manager.querySelectorAll("wa-option"));
  manager.value = options.some((o) => o.value === recipient)
    ? recipient
    : options.length === 1
      ? options[0].value
      : "";
  syncPeriodFields(page);
  dialog.showModal();
  dialog.querySelector("wa-checkbox")?.focus();
}

/** @type {Record<string, Record<string, SiteAction>>} */
export const siteComplianceEvents = {
  click: {
    "[data-compliance-reason]": (page) =>
      page.querySelector("#compliance-reasons-dialog")?.showModal(),
    "#compliance-reasons-dialog": (page, dialog, event) => {
      if (page.reasonsBackdropPressed && outsideReasonsDialog(dialog, event))
        dialog.close();
      page.reasonsBackdropPressed = false;
    },
    "[data-require-checks]": (page) => openPeriod(page),
    "[data-change-checks]": (page) => openPeriod(page),
    "[data-reuse-terms]": (page, button) =>
      openPeriod(page, button.dataset.reuseTerms),
    "[data-cancel-pending-change]": (page, button) => {
      const dialog = page.querySelector("#cancel-change-dialog");
      dialog.dataset.version = button.dataset.cancelPendingChange;
      dialog.returnValue = "";
      dialog.showModal();
      dialog.querySelector('[value="cancel"]')?.focus();
    },
    "[data-end-checks]": (page) => {
      const dialog = page.querySelector("#end-checks-period-dialog");
      dialog.returnValue = "";
      dialog.showModal();
      dialog.querySelector('[value="cancel"]')?.focus();
    },
    "[data-cancel-checks-period]": (page) =>
      page.querySelector("#new-checks-period-dialog")?.close(),
    "[data-resend-letter]": async (page, button) => {
      button.disabled = true;
      const siteId = page.state.site.siteId;
      page.letterResendPending = siteId;
      const requestId = button.dataset.requestId || crypto.randomUUID();
      button.dataset.requestId = requestId;
      const feedback = actionFeedback("admin.toast.letterResendQueued");
      try {
        const queued = await adminApi.resendSiteLetter(
          siteId,
          requestId,
          button.dataset.letterVersion,
        );
        feedback.success("admin.toast.letterResendQueued", "info");
        page.pendingDeliveryJob = queued.jobId;
        page.state.siteSaveMessage = t("admin.letters.resendQueued");
        page.letterResendPending = null;
        page.renderLetterStatus();
        void page.refreshLetterEmails(siteId, queued.jobId, feedback);
      } catch (error) {
        page.letterResendPending = null;
        feedback.failure(error);
        button.disabled = false;
        showFormSaveError(
          button.closest("section"),
          t("admin.letters.resendError"),
        );
      }
    },
    "#more-letter-history": (page) =>
      page.loadSiteLetters(page.state.site.siteId, true),
  },
  pointerdown: {
    "#compliance-reasons-dialog": (page, dialog, event) => {
      page.reasonsBackdropPressed = outsideReasonsDialog(dialog, event);
    },
  },
  toggle: {
    "[data-site-terms]": (page, details) => {
      if (!details.isConnected) return;
      page.state.expandedTermsSiteId = details.open
        ? page.state.site.siteId
        : null;
    },
    "[data-site-letters]": (page, details) => {
      if (!details.isConnected) return;
      const wasOpen =
        page.state.expandedLettersSiteId === page.state.site.siteId;
      page.state.expandedLettersSiteId = details.open
        ? page.state.site.siteId
        : null;
      if (details.open && !wasOpen)
        void page.loadSiteLetters(page.state.site.siteId);
    },
  },
  submit: {
    "#site-terms-form": saveTerms,
    "#site-compliance-form": saveTerms,
  },
  change: {
    "wa-checkbox[name='terms-reason']": syncPeriodFields,
    "#site-compliance-form": syncPeriodFields,
  },
  input: { "#site-compliance-form": syncPeriodFields },
  close: {
    "#cancel-change-dialog": (page, dialog) => {
      if (dialog.returnValue === "confirm")
        page
          .cancelPendingSiteChange(dialog.dataset.version)
          .catch((error) => page.reportError(error));
    },
    "#end-checks-period-dialog": (page, dialog) => {
      if (dialog.returnValue === "confirm") {
        page.endSiteTerms().catch((error) => page.reportError(error));
      }
    },
  },
};

/**
 * Fill defaults, then reopen a period form the user left to edit their profile.
 * @param {SitePageElement} page
 */
export function prepareSiteCompliance(page) {
  const newPeriodDialog = page.querySelector("#new-checks-period-dialog");
  const requiredChecks = /** @type {{ value?: string } | null} */ (
    page.querySelector("wa-number-input[name='terms-checks-per-day']")
  );
  if (requiredChecks && !requiredChecks.value) requiredChecks.value = "3";
  syncPeriodFields(page);
  const session = page.session;
  const draft = session.complianceDraft;
  if (
    newPeriodDialog &&
    !draft &&
    new URLSearchParams(location.search).get("change") === "1"
  ) {
    const change = page.querySelector("[data-change-checks]");
    if (change && !change.disabled)
      requestAnimationFrame(() => {
        if (change.isConnected && !change.disabled && !newPeriodDialog.open)
          change.click();
      });
  }
  if (
    draft?.phase === "returning" &&
    page.state.site?.siteId === draft.siteId &&
    new URLSearchParams(window.location.search).get("section") === "compliance"
  ) {
    const remaining = page.querySelector(
      "#perimeter-checks-prerequisite-error",
    );
    if (remaining) {
      for (const link of remaining.querySelectorAll("a[data-correction]")) {
        link.addEventListener("click", (event) => {
          if (
            event.button ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          draft.phase = "correction";
          draft.correction = link.getAttribute("href") || "";
        });
      }
      return;
    }
    const form = page.querySelector("#site-compliance-form");
    if (form instanceof HTMLFormElement && newPeriodDialog) {
      if (
        form.dataset.replace !== draft.replaceVersionId ||
        form.dataset.latest !== draft.latestVersionId
      ) {
        session.complianceDraft = null;
        queueMicrotask(() => page.reportDraftRecovery());
        return;
      }
      restoreComplianceDraft(form, draft);
      // Web Awesome controls finish their internal render asynchronously.
      requestAnimationFrame(() => {
        if (!newPeriodDialog.isConnected || session.complianceDraft !== draft)
          return;
        try {
          newPeriodDialog.showModal();
          newPeriodDialog.querySelector("wa-checkbox")?.focus();
          session.complianceDraft = null;
        } catch {
          draft.phase = "recovery";
          page.reportDraftRecovery();
        }
      });
    } else {
      draft.phase = "recovery";
      queueMicrotask(() => page.reportDraftRecovery());
    }
  }
}
