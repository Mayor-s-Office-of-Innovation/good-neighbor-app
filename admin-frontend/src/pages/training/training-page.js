import { actionRequired } from "../../action-required.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import {
  formatDateTime,
  formatNumericDate,
} from "../../../../frontend/src/i18n/dates.js";
import {
  findTrainingSite,
  matchesTrainingPerson,
  trainingAssignmentChanged,
  normalizeTrainingValue,
  trainingFields,
  trainingRoles,
  trainingCheckInRoles,
  isTrainingEmailValid,
  requiresTrainingSite,
} from "../../../../backend/src/lib/training-details.js";
import { isUsPhoneValid } from "../../../../backend/src/lib/us-phone.js";
import { escapeHtml as h } from "../../dom.js";
import { navigate } from "../../router.js";
import { adminErrorMessage } from "../../admin-error-messages.js";
import { adminApi } from "../../services/admin-api.js";
import { cleanImportRoster, eventbriteAttendees } from "./roster.js";
import {
  confirmDiscardChanges,
  discardChangesDialog,
} from "../shared.templates.js";
import { attendeeSearch, possibleAttendeeMatches } from "./attendee-search.js";
import { bindWalkInRecords, walkInFields } from "./walk-in-records.js";
import {
  bindTrainingProgress,
  trainingProgressView,
} from "./training-progress.js";
import "./training.css";

const tr = (key, values) => h(t(`training.${key}`, values));
const name = ({ firstName, lastName }) => `${firstName} ${lastName}`.trim();
const attendeeContactKey = (details) =>
  details.email?.trim()
    ? JSON.stringify([
        normalizeTrainingValue(name(details)),
        details.email.trim().toLowerCase(),
      ])
    : "";
const action = (label, value, attrs = "") =>
  `<button type="button" class="btn-secondary" data-action="${value}" ${attrs}>${tr(label)}</button>`;
const submit = (label, disabled = false) =>
  `<button class="btn-primary" type="submit" ${disabled ? "disabled" : ""}>${tr(label)}</button>`;
const input = (field, value = "", attributes = "") =>
  `<wa-input name="${field}" label="${tr(field)}" value="${h(value)}" ${attributes}></wa-input>`;
const option = (value, label, selected = false) =>
  `<wa-option value="${h(value)}" ${selected ? "selected" : ""}>${h(label)}</wa-option>`;
const select = (field, options, value = "") =>
  `<wa-select name="${field}" label="${tr(field)}" ${value ? `value="${h(value)}"` : ""} required>${options}</wa-select>`;
const errorKeys = {
  training_missing_sheet: "missingSheet",
  training_conflict: "conflict",
  training_not_found: "notFound",
  training_closed: "closedError",
  training_already_checked_in: "alreadyCheckedIn",
  training_groups_full: "groupsFull",
  training_use_roster: "useRoster",
  training_invalid_session: "invalidSession",
  training_roster_limit: "rosterLimit",
  training_invalid_details: "invalidDetails",
  training_manager_search_unavailable: "managerSearchUnavailable",
  training_eventbrite_invalid_details: "eventbriteInvalidDetails",
  training_eventbrite_missing_sheet: "eventbriteMissingSheet",
  training_invalid_note: "invalidNote",
  training_person_mismatch: "personMismatch",
  training_assignment_unsupported: "assignmentUnsupported",
  training_site_required: "siteRequired",
  training_affiliations_invalid: "affiliationsInvalid",
  training_invite_pending: "invitePending",
  training_invite_screen_pending: "inviteScreenPending",
  invitation_creation_conflict: "inviteConflict",
  manager_identity_review_required: "inviteConflict",
  person_email_in_use: "inviteConflict",
  training_choose_site: "chooseSite",
  training_invite_conflict: "conflict",
  training_manual_role: "manualRole",
  training_invite_expired: "inviteExpired",
  training_ambiguous_membership: "ambiguousMembership",
  person_update_conflict: "personConflict",
  supervisor_required: "supervisorRequired",
  site_assignment_required: "sitePermission",
  operation_not_found: "operationNotFound",
  delivery_failed: "deliveryFailed",
  delivery_unknown: "deliveryUnknown",
  request_too_large: "rosterLimit",
};
const views = ["checkIn", "attendance", "groups", "invitations", "notes"];
const statusKeys = {
  accepted: "mailAccepted",
  existing: "existingMembership",
  manual: "manualSent",
  pending: "pending",
  sending: "sendingInvitation",
  ready: "invitationReady",
  membership: "invitationReady",
  not_submitted: "invitationReady",
  unsent: "invitationUnsent",
  unconfirmed: "invitationUnconfirmed",
  delivery_unknown: "deliveryUnknown",
  delivery_failed: "deliveryFailed",
};
const finishedDelivery = new Set(["accepted", "manual", "existing"]);
const invitationDate = (record) =>
  record.invitedAt
    ? formatDateTime(record.invitedAt, {
        dateStyle: "short",
        timeStyle: "short",
      })
    : t("training.inviteNoDate");
const inviteStatus = (attendee) => {
  const state = Object.hasOwn(statusKeys, attendee.invitationStatus)
    ? attendee.invitationStatus
    : attendee.invitation
      ? "unconfirmed"
      : "unsent";
  return `<span class="training-invitation-status" data-invitation-status="${state}">${tr(statusKeys[state])}</span>`;
};

class TrainingPage extends HTMLElement {
  connectedCallback() {
    if (this.renderedVisit !== this.visit) this.render();
    if (this.bound) return;
    this.bound = true;
    this.addEventListener("submit", (event) => {
      const form = event.target.closest("form[data-form]");
      if (!form) return;
      event.preventDefault();
      if (this.busy) return;
      if (
        form.dataset.form === "checkIn" &&
        this.data?.session.status !== "open"
      ) {
        this.feedback("closedError");
        return;
      }
      if (this.loading) return;
      if (form.dataset.form === "checkIn" && !this.syncCheckInValidation(form))
        return;
      if (form.dataset.form === "checkIn" && this.readWalkInRecords) {
        this.walkInValues = this.readWalkInRecords();
        if (!this.walkInValues) {
          this.feedback("selectRecord");
          return;
        }
      }
      if (form.dataset.form === "search") return;
      this.run(() => this.submitForm(form));
    });
    this.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-action]");
      if (button) this.handleAction(button.dataset);
    });
    this.addEventListener("change", (event) => {
      const fileInput = event.target;
      if (!fileInput.matches?.("#training-roster-file")) return;
      const hasRoster = Boolean(fileInput.files.length);
      const form = fileInput.form;
      const optional = form.querySelector("[data-training-eventbrite-upload]");
      optional.hidden = !hasRoster;
      const eventbrite = optional.querySelector("input");
      eventbrite.disabled = !hasRoster;
      if (!hasRoster) eventbrite.value = "";
      form.querySelector('button[type="submit"]').disabled = !hasRoster;
    });
    const onCheckInEdit = (event) => {
      const form = event.target.closest?.('form[data-form="checkIn"]');
      if (form) {
        if (!this.busy) this.feedback("");
        this.syncCheckInValidation(form);
      }
    };
    this.addEventListener("input", onCheckInEdit);
    this.addEventListener("input", (event) => {
      if (!event.target.matches?.('[name="invitePhone"]')) return;
      event.target.removeAttribute("data-training-invalid");
      event.target.removeAttribute("aria-invalid");
    });
    this.addEventListener("change", onCheckInEdit);
    this.addEventListener("input", (event) => {
      if (event.target.name === "search" && this.data) {
        this.query = event.target.value;
        this.renderMatches();
        if (this.query.trim()) {
          const visit = this.visit;
          void this.loadManagers()
            .then(() => {
              if (visit === this.visit && !this.selection) this.renderMatches();
            })
            .catch(() => {});
        }
      }
    });
  }

  shows(route) {
    return this.route?.name === route.name && this.route.id === route.id;
  }

  async open(route) {
    const sameSession = route.id && this.route?.id === route.id;
    const cached = sameSession ? this.data : null;
    const previousQuery = this.query;
    this.leave();
    this.route = route;
    const params = new URLSearchParams(location.search);
    this.showProgress = !route.id && params.get("view") === "progress";
    this.progressProvider = params.get("provider");
    this.view = params.get("view");
    if (!views.includes(this.view)) this.view = "checkIn";
    this.selection = null;
    this.editNote = null;
    this.query = sameSession ? (previousQuery ?? "") : "";
    this.managerRead = null;
    this.managers = sameSession ? this.managers : [];
    this.managerSearchFailed = false;
    this.data = cached;
    this.loading = true;
    if (!cached) this.replaceChildren();
    this.setAttribute("aria-busy", "true");
    const visit = this.visit;
    try {
      if (route.id) {
        const [data, baseline] = await Promise.all([
          adminApi.trainingSession(route.id),
          cached?.roster
            ? { roster: cached.roster }
            : adminApi.trainingRoster(route.id),
        ]);
        if (visit !== this.visit) return false;
        this.data = { ...data, ...baseline };
        const inviteId = this.view === "invitations" && params.get("invite");
        const record =
          inviteId &&
          data.attendees.find(
            (person) => person.id === inviteId && person.needsInvite,
          );
        if (
          record &&
          !["accepted", "manual", "existing"].includes(record.invitationStatus)
        ) {
          await this.openInvitation(record).catch(() => {
            if (visit === this.visit) this.inviteLoadFailed = true;
          });
          if (visit !== this.visit) return false;
        }
      } else if (this.showProgress) {
        const progress = await adminApi.trainingProgress(this.progressProvider);
        if (visit !== this.visit) return false;
        this.progress = progress;
      } else {
        const { sessions } = await adminApi.trainingSessions();
        if (visit !== this.visit) return false;
        this.sessions = sessions;
      }
      if (route.id) this.timer = setInterval(() => this.refresh(), 3000);
      return true;
    } catch (error) {
      if (visit !== this.visit) return false;
      this.loadError = errorKeys[error.message] ?? "loadError";
      return true;
    } finally {
      if (visit === this.visit) {
        this.loading = false;
        this.removeAttribute("aria-busy");
      }
    }
  }

  leave() {
    clearInterval(this.timer);
    this.visit = Symbol();
    this.loadError = null;
    this.inviteLoadFailed = false;
    this.createDraft = null;
    this.rosterError = null;
    this.busy = false;
    this.removeAttribute("aria-busy");
    this.refreshing = null;
  }

  disconnectedCallback() {
    queueMicrotask(() => {
      if (!this.isConnected) this.leave();
    });
  }

  focusOnOpen() {
    const review = this.querySelector('[data-form="invite"] h2');
    (review ?? this.querySelector("h1"))?.focus();
    if (this.inviteLoadFailed) this.feedback("loadError");
  }

  async refresh(force = false) {
    if (!this.data || (this.refreshing && !force) || (this.busy && !force))
      return;
    const visit = this.visit;
    // Provisioning checkpoints can advance without updating the session revision.
    const watchInvitations =
      !force && this.view === "invitations"
        ? this.data.attendees
            .filter(
              (record) =>
                record.invitation &&
                !finishedDelivery.has(record.invitationStatus),
            )
            .map((record) => record.id)
        : [];
    const request = adminApi.trainingSession(
      this.route.id,
      force ? undefined : this.data.session.revision,
      watchInvitations,
    );
    this.refreshing = request;
    try {
      const data = await request;
      if (visit !== this.visit || request !== this.refreshing) return;
      const previousStatus = this.data.session.status;
      const previousAttendees = this.data.attendees;
      if (data.unchanged) {
        if (!data.deliveryUpdates?.length) return;
        const updates = new Map(
          data.deliveryUpdates.map((update) => [update.id, update]),
        );
        this.data.attendees = previousAttendees.map((record) =>
          updates.has(record.id)
            ? { ...record, ...updates.get(record.id) }
            : record,
        );
      } else this.data = { ...this.data, ...data };
      if (
        !force &&
        this.view === "invitations" &&
        this.refreshInvitationProgress(previousAttendees)
      )
        return;
      if (data.unchanged) return;
      if (
        this.view === "checkIn" &&
        previousStatus !== this.data.session.status
      ) {
        if (this.hasUnsavedChanges()) {
          this.renderLive();
          this.syncCheckInValidation(
            this.querySelector('form[data-form="checkIn"]'),
          );
        } else {
          this.selection = null;
          this.render();
        }
      } else if (!force && !this.selection && !this.editNote) this.renderLive();
    } catch (error) {
      if (force) throw error;
    } finally {
      if (this.refreshing === request) this.refreshing = null;
    }
  }

  refreshInvitationProgress(previousAttendees) {
    const previous = new Map(
      previousAttendees.map((record) => [record.id, record]),
    );
    const changed = this.data.attendees.filter((record) => {
      const prior = previous.get(record.id);
      return (
        prior &&
        (prior.invitationStatus !== record.invitationStatus ||
          prior.invitedAt !== record.invitedAt)
      );
    });
    if (!changed.length) return false;

    const active =
      this.selection?.kind === "invite" ? this.selection.record : null;
    const updatedSelection = changed.find((record) => record.id === active?.id);
    const focused = document.activeElement;
    if (!active || updatedSelection) {
      const focusWasInList = this.querySelector(
        "[data-training-live]",
      )?.contains(focused);
      const reviewId = focused?.dataset?.id ?? active?.id;
      const phone = this.querySelector(
        '[data-form="invite"] [name="invitePhone"]',
      );
      const phoneValue = phone?.value;
      if (updatedSelection) {
        if (finishedDelivery.has(updatedSelection.invitationStatus))
          this.selection = null;
        else this.selection.record = updatedSelection;
      }
      this.render();
      const nextPhone = this.querySelector(
        '[data-form="invite"] [name="invitePhone"]',
      );
      if (nextPhone && phoneValue !== undefined) nextPhone.value = phoneValue;
      if (focusWasInList) {
        const replacement =
          focused === phone && nextPhone
            ? nextPhone
            : reviewId &&
              this.querySelector(
                `[data-action="invite"][data-id="${CSS.escape(reviewId)}"]`,
              );
        (
          replacement ||
          this.querySelector('[data-form="invite"] h2') ||
          this.querySelector("h1")
        )?.focus();
      }
    } else {
      for (const record of changed) {
        const row = this.querySelector(
          `[data-invitation-row="${CSS.escape(record.id)}"]`,
        );
        if (!row) continue;
        row.querySelector("[data-invitation-date]").textContent =
          invitationDate(record);
        row.querySelector("[data-invitation-status]").outerHTML =
          inviteStatus(record);
        if (finishedDelivery.has(record.invitationStatus))
          row.querySelector('[data-action="invite"]')?.remove();
      }
    }
    return true;
  }

  render() {
    this.renderedVisit = this.visit;
    this.innerHTML = `<section class="training-page">
      ${this.data ? `<a class="site-back-link" href="/training" data-route><wa-icon name="chevron-left" aria-hidden="true"></wa-icon> ${tr("allSessions")}</a>` : ""}
      <div class="training-title-row">
        <h1 tabindex="-1">${this.data ? h(this.data.session.name) : tr("title")}</h1>
        ${this.data ? `<span data-training-toggle>${this.statusToggle(this.data.session)}</span>` : ""}
      </div>
      ${
        !this.route?.id
          ? `<nav class="entity-tabs" aria-label="${h(tr("title"))}">
        <a href="/training" data-route ${this.showProgress ? "" : 'aria-current="page"'}>${tr("allSessions")}</a>
        <a href="/training?view=progress" data-route ${this.showProgress ? 'aria-current="page"' : ""}>${tr("progress")}</a>
      </nav>`
          : ""
      }
      <p data-training-status role="status"></p>
      ${
        this.loadError
          ? `<p role="alert">${tr(this.loadError)}</p>`
          : this.data
            ? this.sessionView()
            : this.showProgress
              ? trainingProgressView(this.progress, this.progressProvider)
              : this.sessionList()
      }
      ${this.selection?.kind === "checkIn" ? discardChangesDialog() : ""}
    </section>`;
    if (this.showProgress) bindTrainingProgress(this);
    for (const dialog of this.querySelectorAll(
      "[data-training-create-dialog]",
    )) {
      dialog.addEventListener("cancel", (event) => {
        if (this.busy) event.preventDefault();
      });
    }
    if (this.data && this.view === "checkIn" && !this.selection)
      this.renderMatches();
    const form = this.querySelector('form[data-form="checkIn"]');
    const walkIn = form && this.selection?.directory;
    this.readWalkInRecords = null;
    this.readWalkInRecords = walkIn
      ? bindWalkInRecords(
          this,
          form,
          walkIn,
          this.selection.records,
          () => {
            if (!this.busy) this.feedback("");
            this.syncCheckInValidation(form);
          },
          this.selection.rostered && !this.selection.eventbrite
            ? this.selection.details[0]
            : {},
        )
      : null;
    if (form) {
      this.checkInBaseline = this.checkInDraftSnapshot(form);
      this.syncCheckInValidation(form);
      void Promise.all(
        [...form.querySelectorAll("wa-input, wa-select")].map(
          (control) => control.updateComplete,
        ),
      ).then(() => {
        if (form.isConnected) this.syncCheckInValidation(form);
      });
    }
  }

  checkInDraftSnapshot(form) {
    const values = new FormData(form);
    // The read-only address can arrive after the form is ready.
    values.delete("site");
    return JSON.stringify([
      ...values,
      ...[...form.querySelectorAll("[data-record-search]")].map(
        (control) => control.value ?? "",
      ),
      ...Object.values(this.selection?.records ?? {}).map(
        (record) =>
          record?.siteId || record?.providerId || record?.programId || "",
      ),
    ]);
  }

  hasUnsavedChanges() {
    const form = this.querySelector('form[data-form="checkIn"]');
    return Boolean(
      form &&
        this.selection?.kind === "checkIn" &&
        this.checkInDraftSnapshot(form) !== this.checkInBaseline,
    );
  }

  confirmLeave() {
    return confirmDiscardChanges(this);
  }

  syncCheckInValidation(form) {
    if (!form.isConnected) return false;
    const value = (field) =>
      String(form.querySelector(`[name="${field}"]`)?.value ?? "").trim();
    const email = value("email");
    const phone = value("phone");
    const emailValid = isTrainingEmailValid(email);
    const phoneValid = isUsPhoneValid(phone);
    for (const [field, invalid] of [
      ["email", Boolean(email) && !emailValid],
      ["phone", !phoneValid],
    ]) {
      const control = form.querySelector(`[name="${field}"]`);
      control.toggleAttribute("data-training-invalid", invalid);
      control.setAttribute("aria-invalid", String(invalid));
      if (invalid)
        control.setAttribute(
          "hint",
          t(
            field === "phone"
              ? "common.invalidUsPhone"
              : "training.invalidEmail",
          ),
        );
      else control.removeAttribute("hint");
    }
    const affiliations = this.readWalkInRecords
      ? this.readWalkInRecords({ focus: false })
      : true;
    const ready = Boolean(
      !this.busy &&
        this.data?.session.status === "open" &&
        value("firstName") &&
        value("lastName") &&
        emailValid &&
        phoneValid &&
        trainingCheckInRoles.includes(value("role")) &&
        affiliations,
    );
    form.querySelector('button[type="submit"]').disabled = !ready;
    return ready;
  }

  sessionList() {
    return `<ul class="training-list">${this.sessions
      .map(
        (
          session,
        ) => `<li><a data-route href="/training/${h(session.id)}">${h(session.name)}</a>
      <span aria-hidden="true">·</span>
      <span>${h(formatNumericDate(`${session.date}T12:00:00Z`))}</span>
      ${session.status === "open" ? `<a class="btn-outline training-resume" data-route href="/training/${h(session.id)}?view=checkIn">${tr("resumeCheckIn")}</a>` : ""}
      ${this.statusToggle(session, true)}</li>`,
      )
      .join("")}</ul>
      <div class="training-actions">
        <button type="button" class="btn-primary" data-action="newSession" aria-haspopup="dialog">${tr("newSession")}</button>
      </div>
      <dialog class="places-modal" data-training-create-dialog aria-labelledby="training-create-title">
      <form class="places-modal__card training-form" data-form="create">
        <h2 id="training-create-title">${tr("newSession")}</h2>
        <p data-training-create-status role="status"></p>
        ${input("sessionName", "", 'maxlength="160" required')}
        ${input("date", "", 'type="date" required')}
        ${input("groupCount", "8", 'type="number" min="1" max="32" required')}
        ${input("capacity", "5", 'type="number" min="1" max="500" required')}
        <div class="training-roster-upload">
          <div class="training-actions">
            <label for="training-roster-file">${tr("roster")}&#8288;<span aria-hidden="true">*</span></label>
            <button type="button" class="btn-secondary training-icon-action" data-action="rosterHelp"
              aria-label="${tr("rosterFormatTitle")}" aria-haspopup="dialog">
              <wa-icon name="circle-info" aria-hidden="true"></wa-icon>
            </button>
          </div>
          <input id="training-roster-file" type="file" name="roster" accept=".xlsx,.csv" required>
        </div>
        <div class="training-roster-upload" data-training-eventbrite-upload hidden>
          <label for="training-eventbrite-file">${tr("eventbriteOptional")}</label>
          <input id="training-eventbrite-file" type="file" name="eventbriteFile" accept=".xlsx,.csv" disabled>
        </div>
        <div class="places-modal__actions">
          ${submit("create", true)}
          <button type="button" class="btn-secondary" data-action="cancelCreate">${h(t("common.cancel"))}</button>
        </div>
      </form></dialog>`;
  }

  sessionView() {
    return `<div class="training-actions training-session-header"><span data-training-summary>${this.summary()}</span>
      <span data-training-controls>${this.controls()}</span></div>
      <nav class="entity-tabs" aria-label="${tr("sessionViews")}">${views
        .map(
          (view) =>
            `<a data-route href="/training/${h(this.route.id)}?view=${view}" ${this.view === view ? 'aria-current="page"' : ""}>${tr(view)}</a>`,
        )
        .join("")}</nav>
      <div data-training-live>${this.viewContent()}</div>`;
  }

  summary() {
    const { attendees, roster } = this.data;
    const expected = new Set(roster.map(({ id }) => id));
    const checkedIn = new Set(
      attendees.filter(({ id }) => expected.has(id)).map(({ id }) => id),
    );
    const percent = expected.size
      ? Math.round((checkedIn.size / expected.size) * 100)
      : 0;
    return [
      tr("inviteesCheckedIn", { count: checkedIn.size }),
      tr("walkInsCheckedIn", { count: attendees.length - checkedIn.size }),
      tr("attendancePercent", { percent }),
    ]
      .map((stat) => `<span>${stat}</span>`)
      .join('<span aria-hidden="true">·</span>');
  }

  statusToggle(session, list = false) {
    const open = session.status === "open";
    const label = tr(open ? "close" : "reopen");
    return `<button type="button" class="btn-secondary training-session-status"
      role="switch" aria-checked="${open}" aria-label="${list ? h(`${session.name} · ${tr("openForCheckIn")}`) : tr("openForCheckIn")}" title="${label}"
      data-session-status="${open ? "open" : "closed"}" data-action="status" data-id="${h(session.id)}">
      ${tr(open ? "openForCheckIn" : "closed")}
    </button>`;
  }

  controls() {
    return this.data.session.status === "closed"
      ? action("export", "export")
      : "";
  }

  showRosterHelp() {
    const template = document.createElement("template");
    template.innerHTML = `<dialog class="places-modal" data-training-roster-help aria-labelledby="training-roster-help-title">
      <form method="dialog" class="places-modal__card">
        <h2 class="places-modal__title" id="training-roster-help-title">${tr("rosterFormatTitle")}</h2>
        <div class="training-roster-help-copy">
          <p>${tr("rosterHelp")}</p>
          <p>${tr("rosterFormatColumns")}</p>
          <p>${tr("rosterFormatContacts")}</p>
        </div>
        <div class="places-modal__actions">
          <button type="submit" class="btn-secondary">${h(t("common.close"))}</button>
        </div>
      </form>
    </dialog>`;
    const dialog = template.content.firstElementChild;
    dialog.addEventListener(
      "close",
      () => {
        dialog.remove();
        this.querySelector('[data-action="rosterHelp"]')?.focus();
      },
      { once: true },
    );
    this.append(dialog);
    dialog.showModal();
  }

  confirmClose(session) {
    const template = document.createElement("template");
    template.innerHTML = `<dialog class="places-modal" data-training-close-dialog
      aria-labelledby="training-close-title" aria-describedby="training-close-description">
      <form method="dialog" class="places-modal__card">
        <div class="places-modal__copy">
          <h2 class="places-modal__title" id="training-close-title">${tr("confirmCloseTitle")}</h2>
          <p class="places-modal__text" id="training-close-description">${tr("confirmCloseBody")}</p>
        </div>
        <div class="places-modal__actions">
          <button type="submit" class="btn-danger" value="closed">${tr("close")}</button>
          <button type="submit" class="btn-secondary" value="keep" autofocus>${tr("keepOpen")}</button>
        </div>
      </form>
    </dialog>`;
    const dialog = template.content.firstElementChild;
    const visit = this.visit;
    dialog.addEventListener(
      "close",
      async () => {
        dialog.remove();
        if (visit !== this.visit || !this.isConnected) return;
        this.focusStatusToggle(session.id);
        if (dialog.returnValue !== "closed") return;
        if (this.hasUnsavedChanges() && !(await this.confirmLeave())) return;
        if (visit === this.visit && this.isConnected)
          this.setSessionStatus(session, "closed");
      },
      { once: true },
    );
    this.append(dialog);
    dialog.showModal();
  }

  focusStatusToggle(id) {
    this.querySelector(
      `[data-action="status"][data-id="${CSS.escape(id)}"]`,
    )?.focus();
  }

  setSessionStatus(session, status) {
    this.run(async () => {
      if (!this.data) {
        const visit = this.visit;
        // The list revision can lag behind check-ins and notes in the session.
        let { session: current } = await adminApi.trainingSession(session.id);
        if (visit !== this.visit) return;
        if (current.status !== status) {
          try {
            ({ session: current } = await adminApi.saveTraining(session.id, {
              action: "status",
              revision: current.revision,
              expectedStatus: current.status,
              status,
            }));
          } catch (error) {
            if (error.message === "training_conflict") {
              const { sessions } = await adminApi.trainingSessions();
              if (visit === this.visit) {
                this.sessions = sessions;
                this.render();
                this.focusStatusToggle(session.id);
              }
            }
            throw error;
          }
        }
        if (visit !== this.visit) return;
        this.sessions = this.sessions.map((item) =>
          item.id === current.id ? current : item,
        );
        this.render();
        this.focusStatusToggle(session.id);
        return;
      }
      session = this.data.session;
      if (session.status === status) return;
      if (
        !(await this.save({
          action: "status",
          revision: session.revision,
          expectedStatus: session.status,
          status,
        }))
      )
        return;
      if (this.view === "checkIn") {
        if (status === "closed") this.selection = null;
        if (status === "open" && this.hasUnsavedChanges()) {
          this.renderLive();
          this.syncCheckInValidation(
            this.querySelector('form[data-form="checkIn"]'),
          );
        } else {
          this.render();
        }
      } else {
        this.renderLive(Boolean(this.selection));
      }
      this.focusStatusToggle(session.id);
    });
  }

  renderLive(keepEditor = false) {
    this.querySelector("[data-training-summary]").innerHTML = this.summary();
    const toggle = this.querySelector("[data-training-toggle]");
    const button = toggle.querySelector("button");
    if (button.dataset.sessionStatus !== this.data.session.status) {
      const hadFocus = toggle.contains(document.activeElement);
      toggle.innerHTML = this.statusToggle(this.data.session);
      if (hadFocus) toggle.querySelector("button").focus();
    }
    const controls = this.querySelector("[data-training-controls]");
    if (
      controls.innerHTML !== this.controls() &&
      !controls.contains(document.activeElement)
    )
      controls.innerHTML = this.controls();
    const live = this.querySelector("[data-training-live]");
    if (!live || keepEditor) return;
    if (this.view === "checkIn") this.renderMatches();
    else if (this.view === "notes") {
      const list = live.querySelector("[data-training-note-list]");
      if (list && !list.contains(document.activeElement))
        list.innerHTML = this.noteList();
    } else if (!live.contains(document.activeElement))
      live.innerHTML = this.viewContent();
  }

  viewContent() {
    if (["correct", "linkAttendance"].includes(this.selection?.kind))
      return this.correctionForm();

    if (this.view === "checkIn" && this.data.session.status !== "open")
      return `<p>${tr("closedError")}</p>`;
    if (this.view === "checkIn")
      return this.selection
        ? this.checkInForm()
        : `<div class="training-attendee-search">
          <form data-form="search">${input("search", this.query, 'type="search"')}</form>
          <div data-matches></div>
          ${
            this.data.session.status === "open"
              ? `<div class="training-walk-in-callout" data-walk-in-callout hidden>
            <p>${tr("walkInPrompt")}</p>${action("walkIn", "walkIn")}
          </div>`
              : ""
          }
        </div>`;
    if (this.view === "attendance")
      return this.attendeeList(this.data.attendees);
    if (this.view === "groups")
      return Array.from(
        { length: this.data.session.groupCount },
        (_, index) =>
          `<section><h2>${tr("group", { number: index + 1 })}</h2>
        ${this.attendeeList(
          this.data.attendees.filter((person) => person.group === index + 1),
          false,
        )}</section>`,
      ).join("");
    if (this.view === "invitations") {
      const attendees = this.data.attendees.filter(
        (person) => person.needsInvite,
      );
      return this.invitationList(attendees);
    }
    return this.notesView();
  }

  loadManagers() {
    if (this.managerRead) return this.managerRead;
    const visit = this.visit;
    this.managerRead = adminApi
      .trainingManagers(this.route.id)
      .then(({ managers = [] }) => {
        if (visit === this.visit) {
          this.managers = managers;
          this.managerSearchFailed = false;
        }
      })
      .catch((error) => {
        if (visit === this.visit) {
          this.managerSearchFailed = true;
          this.managerRead = null;
        }
        throw error;
      });
    return this.managerRead;
  }

  searchRecords() {
    const rosterIds = new Set(this.data.roster.map(({ id }) => id));
    const byId = new Map(
      this.data.attendees.map((record) => [record.id, record]),
    );
    const roster = this.data.roster.map((record) => ({
      ...record,
      details: [...record.details, ...(byId.get(record.id)?.details ?? [])],
    }));
    const checkedIn = this.data.attendees.filter(
      (record) => !rosterIds.has(record.id),
    );
    const existing = [...roster, ...checkedIn];
    const contactKeys = new Set(
      existing.flatMap((record) =>
        record.details.map(attendeeContactKey).filter(Boolean),
      ),
    );
    const linkedPeople = new Set(checkedIn.map((record) => record.personId));
    return [
      ...existing,
      ...this.managers
        .filter(
          (record) =>
            !linkedPeople.has(record.id) &&
            !record.details.some((details) =>
              contactKeys.has(attendeeContactKey(details)),
            ),
        )
        .map((record) => ({ ...record, manager: true })),
    ];
  }

  renderMatches() {
    const target = this.querySelector("[data-matches]");
    if (!target || target.contains(document.activeElement)) return;
    const query = normalizeTrainingValue(this.query);
    this.querySelector("[data-walk-in-callout]")?.toggleAttribute(
      "hidden",
      !query,
    );
    if (!query) {
      target.replaceChildren();
      return;
    }
    const byId = new Map(
      this.data.attendees.map((person) => [person.id, person]),
    );
    const results = attendeeSearch(this.searchRecords(), query);
    target.innerHTML = results.length
      ? `<ul class="training-list">${results
          .slice(0, 12)
          .map((record) => {
            const details = record.details[0];
            const attrs = `data-id="${h(record.id)}"`;
            return `<li><strong>${h(name(details))}</strong> <span>${h([details.email, details.siteName, details.provider].filter(Boolean).join(" · "))}</span>
        ${
          byId.has(record.id)
            ? `<span class="training-check-in-result"><span aria-hidden="true">·</span><span class="training-checked-in">${tr("checkedIn")}</span></span>`
            : this.data.session.status === "open"
              ? action(
                  "review",
                  record.manager ? "reviewManager" : "review",
                  attrs,
                )
              : ""
        }</li>`;
          })
          .join(
            "",
          )}</ul>${results.length > 12 ? `<p>${tr("refineSearch")}</p>` : ""}`
      : `<p>${tr(this.managerSearchFailed ? "managerSearchUnavailable" : "noResults")}</p>`;
  }

  checkInForm() {
    const [current] = this.selection.details;
    const showSiteAddress =
      (this.selection.rostered && !this.selection.eventbrite) ||
      this.selection.personId;
    return `<form class="training-form" data-form="checkIn">
      <h2>${tr("confirmDetails")}</h2>
      ${trainingFields
        .filter(
          (field) =>
            !["role", "provider", "program", "siteName", "site"].includes(
              field,
            ),
        )
        .map((field) => {
          const markup = input(
            field,
            current[field],
            field === "email"
              ? 'type="email" required maxlength="320"'
              : field === "phone"
                ? 'type="tel" autocomplete="tel" maxlength="40"'
                : ["firstName", "lastName"].includes(field)
                  ? 'required maxlength="100"'
                  : 'maxlength="320"',
          );
          return field === "phoneExtension"
            ? markup +
                select(
                  "role",
                  trainingCheckInRoles
                    .map((role) =>
                      option(
                        role,
                        t(`training.role${trainingRoles.indexOf(role)}`),
                        role === current.role,
                      ),
                    )
                    .join(""),
                  current.role,
                )
            : markup;
        })
        .join("")}
      ${walkInFields()}
      ${showSiteAddress ? input("site", current.site, "readonly") : ""}
      <div class="training-check-in-footer">
        ${!this.selection.rostered && !this.selection.personId ? `<p>${tr("checkInInvitationGuidance")}</p>` : ""}
        <p data-check-in-status role="status"></p>
        <div class="training-actions">${submit("saveCheckIn", true)}${action("cancel", "cancel")}</div>
      </div>
    </form>`;
  }

  attendeeList(attendees, corrections = true) {
    if (!attendees.length) return `<p>${tr("empty")}</p>`;
    return `<ul class="training-list">${attendees
      .map((record) => {
        const details = record.details[0];
        return `<li><strong>${h(name(details))}</strong><span aria-hidden="true">·</span>
        <span>${details.provider ? `${h(details.provider)} · ` : ""}${tr("group", { number: record.group })}</span>
        ${corrections ? record.originals.map((original, index) => this.correctionAction(record, original, index)).join("") : ""}
        ${
          corrections && !record.personId
            ? record.details
                .map((detail, index) =>
                  record.corrections?.[index]?.personId
                    ? ""
                    : action(
                        "linkAttendance",
                        "linkAttendance",
                        `data-id="${h(record.id)}" data-index="${index}" aria-label="${h(tr("linkAttendanceFor", { name: name(detail) }))}"`,
                      ),
                )
                .join("")
            : ""
        }
</li>`;
      })
      .join("")}</ul>`;
  }

  invitationList(attendees) {
    if (!attendees.length) return `<p>${tr("empty")}</p>`;
    return `<ul class="training-invitations">${attendees
      .map((record) => {
        const details = record.details[0];
        const active =
          this.selection?.kind === "invite" &&
          this.selection.record.id === record.id;
        const finished = ["accepted", "manual", "existing"].includes(
          record.invitationStatus,
        );
        return `<li><div class="training-invitation-row" data-invitation-row="${h(record.id)}">
        <span data-invitation-date>${h(invitationDate(record))}</span>
        <span class="training-invitation-field"><span aria-hidden="true">·</span><strong>${h(name(details))}</strong></span>
        <span class="training-invitation-field"><span aria-hidden="true">·</span><span>${h(details.email)}</span></span>
        <span class="training-invitation-field"><span aria-hidden="true">·</span><span>${tr(`role${trainingRoles.indexOf(details.role)}`)}</span></span>
        <span class="training-invitation-field"><span aria-hidden="true">·</span>${inviteStatus(record)}</span>
        ${finished ? "" : action("reviewInvitation", "invite", `data-id="${h(record.id)}" aria-expanded="${active}"`)}
      </div>${active && !finished ? this.inviteForm() : ""}</li>`;
      })
      .join("")}</ul>`;
  }

  correctionAction(record, original, index) {
    const details = record.details[index];
    const changed =
      trainingFields.some(
        (field) =>
          !["provider", "program", "siteName", "site", "role"].includes(
            field,
          ) && original[field] !== details[field],
      ) ||
      trainingAssignmentChanged(original, details, Boolean(record.personId));
    if (!changed) return "";
    if (record.corrections?.[index]?.status === "saved")
      return `<span>${tr("coreSaved")}</span>`;
    return action(
      "saveCorrection",
      "correct",
      `data-id="${h(record.id)}" data-index="${index}"`,
    );
  }

  siteOptions(sites, match) {
    return sites
      .map((site) =>
        option(
          site.siteId,
          [site.name, site.providerName].filter(Boolean).join(" · "),
          match === site.siteId,
        ),
      )
      .join("");
  }

  correctionForm() {
    const { record, index, people, sites } = this.selection;
    const linkOnly = this.selection.kind === "linkAttendance";
    const original = record.originals[index];
    const details = record.details[index];
    const label = linkOnly ? "linkAttendance" : "saveCorrection";
    const assignmentChanged =
      !linkOnly &&
      trainingAssignmentChanged(original, details, Boolean(record.personId));
    return `<form class="training-form" data-form="correct">
      <h2>${tr(label)}</h2>
      <p>${h(name(details))} · ${h(details.siteName || details.site)}</p>
      ${
        people.length
          ? select(
              "person",
              people
                .map((person) =>
                  option(
                    person.personId,
                    [
                      name(person),
                      person.email,
                      ...person.sources.map((source) =>
                        source.pk.replace(/^[^#]+#/, ""),
                      ),
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  ),
                )
                .join(""),
              record.personId ?? record.corrections?.[index]?.personId ?? "",
            )
          : `<p>${tr("noPerson")}</p>`
      }
      ${assignmentChanged ? select("originalSiteId", this.siteOptions(sites, original.siteId), original.siteId) + select("siteId", this.siteOptions(sites, details.siteId), details.siteId) : ""}
      <div class="training-actions">${people.length ? submit(label) : ""}${action("cancel", "cancel")}</div>
    </form>`;
  }

  inviteForm() {
    const { record, directory } = this.selection;
    const details = record.details[0];
    const provider = details.role === "Provider manager";
    const manual = details.role === "Program manager";
    const finished = ["accepted", "manual", "existing"].includes(
      record.invitationStatus,
    );
    const savedSite =
      this.selection.screenInviteTarget ??
      findTrainingSite(directory.sites, details)?.siteId ??
      "";
    const canSend =
      !record.invitation ||
      ["delivery_failed", "not_submitted", "ready", "membership"].includes(
        record.invitationStatus,
      );
    const unresolvedSite =
      !provider && !manual && !finished && !record.invitation && !savedSite;
    const rosterSite = details.site || details.siteName;
    const matchingProviders = directory.providers.filter((item) =>
      details.providerId
        ? item.providerId === details.providerId
        : normalizeTrainingValue(item.name) ===
          normalizeTrainingValue(details.provider),
    );
    const savedProvider =
      matchingProviders.length === 1 ? matchingProviders[0].providerId : "";
    const targets = provider
      ? directory.providers
          .map((item) =>
            option(
              item.providerId,
              item.name,
              item.providerId === savedProvider,
            ),
          )
          .join("")
      : this.siteOptions(directory.sites, savedSite);
    return `<form class="training-form" data-form="invite">
      <h2 tabindex="-1">${tr("reviewInvitation")}</h2>
      ${manual && !finished ? `<p>${tr("manualRole")}</p>` : ""}
      ${
        provider &&
        !finished &&
        (!record.invitation || record.invitationNeedsPhone)
          ? `<wa-input name="invitePhone" type="tel" required maxlength="40" label="${tr("phone")}" value="${h(details.phone)}" hint="${h(t("common.invalidUsPhone"))}"></wa-input>`
          : ""
      }
      ${unresolvedSite && rosterSite ? actionRequired(t("training.inviteSiteUnresolved", { site: rosterSite })) : ""}
      ${!manual && !finished && !record.invitation ? select(provider ? "providerTarget" : "siteTarget", targets, provider ? savedProvider : savedSite) : ""}
      ${
        this.selection.screenInviteTarget && !record.invitation
          ? `<p>${tr("replaceScreenInviteConfirm")}</p>`
          : ""
      }
      <div class="training-actions">
        ${manual && !finished ? action("markSent", "manualInvite") : ""}
        ${!manual && !finished && canSend && (targets || record.invitation) ? submit(record.invitation ? "retryInvitation" : this.selection.screenInviteTarget ? "replaceScreenInvite" : "sendInvitation") : ""}
        ${record.invitation && !finished ? action("checkStatus", "inviteStatus") : ""}
      </div>
    </form>`;
  }

  notesView() {
    return `<form class="training-form" data-form="note">
      <wa-textarea name="text" label="${tr("addGeneralNote")}" value="${h(this.editNote?.text ?? "")}" maxlength="10000" required></wa-textarea>
      <div class="training-actions">${submit("saveNote")}${this.editNote ? action("cancel", "cancel") : ""}</div>
    </form><ul class="training-list" data-training-note-list>${this.noteList()}</ul>`;
  }

  noteList() {
    return this.data.notes
      .map(
        (note) => `<li>
      <p class="training-note">${h(note.text)}</p>${action("editNote", "editNote", `data-id="${h(note.id)}"`)}</li>`,
      )
      .join("");
  }

  async submitForm(form) {
    const values = new FormData(form);
    switch (form.dataset.form) {
      case "create": {
        const visit = this.visit;
        this.rosterError = null;
        const { readWorkbook } = await import("./workbook.js");
        const file = form.querySelector('input[type="file"]').files[0];
        if (!file || !/\.(xlsx|csv)$/i.test(file.name))
          throw new Error("training_invalid_workbook");
        if (file.size > 20 * 1024 * 1024)
          throw new Error("training_roster_limit");
        const options = {
          name: values.get("sessionName"),
          date: values.get("date"),
          groupCount: values.get("groupCount"),
          capacity: values.get("capacity"),
        };
        const eventbriteFile = form.querySelector("[name=eventbriteFile]")
          .files[0];
        const key = JSON.stringify(options);
        if (
          this.createDraft?.file !== file ||
          this.createDraft?.key !== key ||
          this.createDraft?.eventbriteFile !== eventbriteFile
        ) {
          let workbook;
          try {
            workbook = await readWorkbook(file);
          } catch (error) {
            if (error.message === "training_missing_sheet") throw error;
            throw new Error("training_invalid_workbook");
          }
          const parsed = cleanImportRoster(workbook.rows);
          if (parsed.error) {
            this.rosterError = parsed.fields;
            throw new Error(parsed.error);
          }
          let eventbrite;
          if (eventbriteFile) {
            if (
              !/\.(xlsx|csv)$/i.test(eventbriteFile.name) ||
              eventbriteFile.size > 20 * 1024 * 1024
            )
              throw new Error("training_invalid_workbook");
            let secondary;
            try {
              secondary = await readWorkbook(eventbriteFile, "Attendees");
            } catch (error) {
              throw new Error(
                error.message === "training_missing_sheet"
                  ? "training_eventbrite_missing_sheet"
                  : "training_invalid_workbook",
              );
            }
            const imported = eventbriteAttendees(secondary.rows);
            if (imported.error) {
              this.rosterError = imported.fields;
              throw new Error(imported.error);
            }
            eventbrite = imported.attendees;
          }
          if (visit !== this.visit) return;
          this.createDraft = {
            file,
            eventbriteFile,
            key,
            payload: {
              ...options,
              id: crypto.randomUUID(),
              roster: parsed.roster,
              ...(eventbrite ? { eventbrite } : {}),
            },
          };
        }
        const next = await adminApi.createTraining(this.createDraft.payload);
        if (visit === this.visit && this.isConnected)
          navigate(`/training/${next.session.id}`);
        return;
      }
      case "checkIn": {
        const confirmed = Object.fromEntries(
          trainingFields.map((field) => [
            field,
            String(values.get(field) ?? ""),
          ]),
        );
        if (this.readWalkInRecords) Object.assign(confirmed, this.walkInValues);
        const selection = { ...this.selection, details: [confirmed] };
        if (selection.rostered || selection.personId)
          return this.finishCheckIn(selection);
        const visit = this.visit;
        await this.loadManagers().catch(() => {
          throw new Error("training_manager_search_unavailable");
        });
        if (visit !== this.visit) return;
        const candidates = possibleAttendeeMatches(
          this.searchRecords(),
          selection.details[0],
        );
        if (!candidates.length) return this.finishCheckIn(selection);
        const decision = await this.confirmAttendee(candidates);
        if (visit !== this.visit || !decision) return;
        if (decision === "different") return this.finishCheckIn(selection);
        const candidate = candidates.find((record) => record.id === decision);
        if (!candidate) return;
        if (this.data.attendees.some((record) => record.id === candidate.id))
          throw new Error("training_already_checked_in");
        if (candidate.manager) {
          const [{ firstName, lastName, email }] = candidate.details;
          return this.finishCheckIn({
            ...selection,
            personId: candidate.id,
            details: [
              {
                ...selection.details[0],
                firstName,
                lastName,
                email: email || selection.details[0].email,
              },
            ],
          });
        }
        const baseline = this.data.roster.find(
          (record) => record.id === candidate.id,
        );
        if (!baseline) return;
        const [original] = baseline.details;
        if (baseline.eventbrite) {
          return this.finishCheckIn({
            id: baseline.id,
            details: [
              {
                ...confirmed,
                firstName: original.firstName || confirmed.firstName,
                lastName: original.lastName || confirmed.lastName,
                email: original.email || confirmed.email,
              },
            ],
          });
        }
        const details = {
          ...original,
          firstName: original.firstName || confirmed.firstName,
          lastName: original.lastName || confirmed.lastName,
          email: original.email || confirmed.email,
        };
        const records = this.checkInRecords(details, selection.directory);
        if (
          details.role === confirmed.role &&
          records.provider &&
          records.provider.providerId === confirmed.providerId &&
          (!requiresTrainingSite(details.role) ||
            (records.program &&
              records.siteName &&
              records.program.programId === confirmed.programId &&
              records.siteName.siteId === confirmed.siteId))
        ) {
          return this.finishCheckIn({
            id: baseline.id,
            details: [
              {
                ...details,
                provider: records.provider.name,
                providerId: confirmed.providerId,
                program: records.program?.name ?? "",
                programId: confirmed.programId,
                siteName: records.siteName?.name ?? "",
                siteId: confirmed.siteId,
              },
            ],
          });
        }
        this.selection = {
          ...selection,
          id: baseline.id,
          rostered: true,
          details: [details],
          records,
        };
        this.render();
        this.querySelector('form[data-form="checkIn"] wa-input')?.focus();
        return;
      }
      case "note":
        if (
          !(await this.save({
            action: "saveNote",
            noteId: this.editNote?.id ?? crypto.randomUUID(),
            noteRevision: this.editNote?.revision,
            text: values.get("text"),
          }))
        )
          return;
        this.editNote = null;
        this.render();
        return;
      case "correct": {
        const { record, index, people, kind } = this.selection;
        const person = people.find(
          (item) => item.personId === values.get("person"),
        );
        if (!person) return;
        if (
          !(await this.save({
            action: kind,
            attendeeId: record.id,
            detailIndex: index,
            personId: person.personId,
            personRevision: person.revision,
            attendeeRevision: record.revision,
            originalSiteId: values.get("originalSiteId"),
            siteId: values.get("siteId"),
          }))
        )
          return;
        this.selection = null;
        this.render();
        this.feedback(
          kind === "linkAttendance" ? "attendanceLinked" : "coreSaved",
        );
        return;
      }
      case "invite": {
        const phone = form.querySelector('[name="invitePhone"]');
        const value = phone?.value.trim();
        if (phone && (!value || !isUsPhoneValid(value))) {
          phone.toggleAttribute("data-training-invalid", true);
          phone.setAttribute("aria-invalid", "true");
          phone.focus();
          return;
        }
        return this.saveInvitation(
          "invite",
          values.get("providerTarget") || values.get("siteTarget"),
          value,
        );
      }
    }
  }

  async finishCheckIn({ id, details, personId }) {
    if (this.data.session.status !== "open") throw new Error("training_closed");
    const visit = this.visit;
    const values = { action: "checkIn", attendeeId: id, details, personId };
    let result;
    try {
      result = await adminApi.saveTraining(this.route.id, values);
    } catch (error) {
      if (
        error.message !== "training_roster_person_ambiguous" ||
        !error.candidates?.length
      )
        throw error;
      if (visit !== this.visit) return;
      const directory = this.selection?.directory;
      const choice = await this.confirmAttendee(
        error.candidates.map((person) => ({
          id: person.personId,
          details: [
            {
              ...person,
              provider: directory?.providers.find(
                (row) => row.providerId === person.primaryProviderId,
              )?.name,
              program: directory?.programs.find(
                (row) => row.programId === person.primaryProgramId,
              )?.name,
            },
          ],
        })),
        { roster: true },
      );
      if (!choice || visit !== this.visit) return;
      result = await adminApi.saveTraining(this.route.id, {
        ...values,
        personId: choice,
      });
    }
    const { attendee } = result;
    if (visit !== this.visit) return;
    this.selection = null;
    if (attendee.needsInvite) {
      this.switchView("invitations", attendee.id);
    } else this.switchView("attendance");
  }

  confirmAttendee(candidates, { roster = false } = {}) {
    const singleMatch = candidates.length === 1 ? candidates[0] : null;
    const template = document.createElement("template");
    template.innerHTML = `<dialog class="places-modal" data-training-match-dialog aria-labelledby="training-match-title">
      <form class="places-modal__card" method="dialog">
        <h2 id="training-match-title">${tr("didYouMean")}</h2>
        <div class="training-match-options">${candidates
          .map((record) => {
            const details = record.details[0];
            const contact = `<span><strong>${h(name(details))}</strong> ${h([details.email, details.provider, details.program].filter(Boolean).join(" · "))}</span>`;
            return singleMatch
              ? contact
              : `<label><input type="radio" name="candidate" value="${h(record.id)}">${contact}</label>`;
          })
          .join("")}</div>
        <div class="places-modal__actions">
          <button type="submit" class="btn-primary" value="existing" ${singleMatch ? "" : "disabled"}>${tr("checkInMatch")}</button>
          <button type="submit" class="btn-secondary" value="${roster ? "cancel" : "different"}">${tr(roster ? "cancel" : "differentPerson")}</button>
        </div>
      </form>
    </dialog>`;
    const dialog = template.content.firstElementChild;
    this.append(dialog);
    dialog.addEventListener("change", () => {
      dialog.querySelector('button[value="existing"]').disabled = false;
    });
    return new Promise((resolve) => {
      dialog.addEventListener(
        "close",
        () => {
          const choice =
            dialog.returnValue === "existing"
              ? (singleMatch?.id ??
                new FormData(dialog.querySelector("form")).get("candidate"))
              : dialog.returnValue === "different"
                ? "different"
                : null;
          dialog.remove();
          resolve(choice);
        },
        { once: true },
      );
      dialog.showModal();
    });
  }

  checkInRecords(details, directory) {
    const unique = (matches) => (matches.length === 1 ? matches[0] : undefined);
    const byIdOrName = (records, idField, nameField) =>
      unique(
        records.filter((record) =>
          details[idField]
            ? record[idField] === details[idField]
            : normalizeTrainingValue(record.name) ===
              normalizeTrainingValue(details[nameField]),
        ),
      );
    const siteName = requiresTrainingSite(details.role)
      ? findTrainingSite(directory.sites, details)
      : undefined;
    const provider = siteName?.providerId
      ? directory.providers.find(
          (record) => record.providerId === siteName.providerId,
        )
      : byIdOrName(directory.providers, "providerId", "provider");
    const program = siteName?.leadProgramId
      ? directory.programs.find(
          (record) => record.programId === siteName.leadProgramId,
        )
      : byIdOrName(
          directory.programs.filter(
            (record) => !provider || record.providerId === provider.providerId,
          ),
          "programId",
          "program",
        );
    return { provider, program, siteName };
  }

  handleAction({ action: kind, id, index }) {
    if (this.busy || this.loading) return;
    if (kind === "newSession" || kind === "cancelCreate") {
      const dialog = this.querySelector("[data-training-create-dialog]");
      if (kind === "newSession") dialog.showModal();
      else dialog.close();
      return;
    }
    if (kind === "rosterHelp") {
      this.showRosterHelp();
      return;
    }
    if (
      ["walkIn", "review", "reviewManager"].includes(kind) &&
      this.data?.session.status !== "open"
    )
      return;
    if (kind === "cancel") {
      const discard = () => {
        this.selection = null;
        this.editNote = null;
        this.render();
        this.querySelector('wa-input[name="search"]')?.focus();
      };
      if (this.hasUnsavedChanges()) {
        const selection = this.selection;
        void this.confirmLeave().then((confirmed) => {
          if (confirmed && this.selection === selection) discard();
        });
      } else discard();
      return;
    }
    const baseline =
      kind === "review"
        ? this.data.roster.find((person) => person.id === id)
        : null;
    if (kind === "walkIn" || kind === "reviewManager" || baseline) {
      this.run(async () => {
        const visit = this.visit;
        const [targets, { programs }] = await Promise.all([
          adminApi.trainingTargets(this.route.id),
          adminApi.listPrograms(),
        ]);
        if (visit !== this.visit) return;
        const manager = this.managers.find((record) => record.id === id);
        const details = baseline?.details[0] ?? manager?.details[0] ?? {};
        const directory = {
          providers: [...targets.providers],
          sites: [...targets.sites],
          programs: programs.filter((item) => item.status !== "inactive"),
        };
        const records = this.checkInRecords(details, directory);
        this.selection = {
          kind: "checkIn",
          id: baseline?.id ?? crypto.randomUUID(),
          personId: manager?.id,
          rostered: Boolean(baseline),
          eventbrite: Boolean(baseline?.eventbrite),
          details: [structuredClone(details)],
          records,
          directory,
        };
        this.render();
        this.querySelector("form[data-form='checkIn'] wa-input")?.focus();
      });
      return;
    }
    if (kind === "editNote") {
      this.editNote = this.data.notes.find((note) => note.id === id);
      this.render();
      this.querySelector("wa-textarea")?.focus();
      return;
    }
    if (kind === "status") {
      const session =
        this.data?.session ?? this.sessions.find((item) => item.id === id);
      if (!session) return;
      if (session.status === "open") this.confirmClose(session);
      else this.setSessionStatus(session, "open");
      return;
    }
    this.run(async () => {
      const visit = this.visit;
      if (kind === "export") {
        await this.refresh(true);
        if (this.data.session.status !== "closed")
          throw new Error("training_conflict");
        const { exportSession } = await import("./training-export.js");
        await exportSession(this.data);
      }
      if (
        kind === "invite" &&
        this.selection?.kind === "invite" &&
        this.selection.record.id === id
      ) {
        this.selection = null;
        this.render();
        this.querySelector(
          `[data-action="invite"][data-id="${CSS.escape(id)}"]`,
        )?.focus();
        return;
      }
      if (["correct", "linkAttendance", "invite"].includes(kind)) {
        const record = this.data.attendees.find((person) => person.id === id);
        if (!record) return;
        if (kind === "invite") {
          await this.openInvitation(record);
        } else {
          const [directory, { people }] = await Promise.all([
            kind === "correct" ? adminApi.trainingTargets(this.route.id) : {},
            adminApi.listPeople(),
          ]);
          if (visit !== this.visit) return;
          const detailIndex = Number(index);
          const original =
            record.originals[detailIndex] ?? record.details[detailIndex];
          const reservedPerson =
            record.personId ?? record.corrections?.[detailIndex]?.personId;
          const candidates = people.filter((person) =>
            reservedPerson
              ? person.personId === reservedPerson
              : matchesTrainingPerson(original, person),
          );
          this.selection = {
            kind,
            record,
            index: detailIndex,
            people: candidates,
            sites: directory.sites ?? [],
          };
        }
        if (visit !== this.visit) return;
        this.render();
      }
      if (kind === "manualInvite" || kind === "inviteStatus")
        await this.saveInvitation(kind);
    });
  }

  async openInvitation(record) {
    const visit = this.visit;
    const directory = await adminApi.trainingTargets(this.route.id);
    if (visit !== this.visit) return;
    this.selection = {
      kind: "invite",
      record,
      directory: {
        providers: directory.providers ?? [],
        sites: directory.sites ?? [],
      },
    };
  }

  async saveInvitation(kind, targetId, invitePhone) {
    const { record } = this.selection;
    const selection = this.selection;
    try {
      if (
        !(await this.save({
          action: kind,
          attendeeId: record.id,
          detailIndex: 0,
          targetId,
          invitePhone,
          ...(kind === "invite" &&
          targetId &&
          selection.screenInviteTarget === targetId
            ? { replaceScreenInvite: true }
            : {}),
        }))
      )
        return;
    } catch (error) {
      if (this.selection === selection) {
        selection.screenInviteTarget =
          error.message === "training_invite_screen_pending" ? targetId : null;
      }
      await this.refresh(true).catch(() => {});
      if (this.selection === selection) {
        selection.record =
          this.data.attendees.find((person) => person.id === record.id) ??
          record;
        this.render();
      }
      throw error;
    }
    selection.screenInviteTarget = null;
    this.selection.record = this.data.attendees.find(
      (person) => person.id === record.id,
    );
    this.render();
  }

  async save(values) {
    const visit = this.visit;
    await adminApi.saveTraining(this.route.id, values);
    if (visit !== this.visit) return false;
    await this.refresh(true);
    return visit === this.visit;
  }

  switchView(view, inviteId) {
    const params = new URLSearchParams({ view });
    if (inviteId) params.set("invite", inviteId);
    navigate(`/training/${this.route.id}?${params}`, { replace: true });
  }

  statusMessage() {
    return (
      this.querySelector("dialog[open] [data-training-create-status]") ??
      this.querySelector("[data-check-in-status]") ??
      this.querySelector("[data-training-status]")
    );
  }

  feedback(key, values) {
    const status = this.statusMessage();
    if (status) status.textContent = key ? t(`training.${key}`, values) : "";
  }

  async run(work) {
    if (this.busy) return;
    const visit = this.visit;
    this.busy = true;
    this.setAttribute("aria-busy", "true");
    this.feedback("working");
    const checkInForm = this.querySelector('form[data-form="checkIn"]');
    if (checkInForm) this.syncCheckInValidation(checkInForm);
    try {
      await work();
      if (
        this.visit === visit &&
        this.statusMessage()?.textContent === t("training.working")
      )
        this.feedback("");
    } catch (error) {
      if (this.visit !== visit) return;
      if (
        this.data &&
        (error.message === "training_conflict" ||
          error.message === "training_closed" ||
          this.selection?.kind === "invite")
      ) {
        await this.refresh(true).catch(() => {});
        if (this.selection?.kind === "invite") {
          this.selection.record = this.data.attendees.find(
            (record) => record.id === this.selection.record.id,
          );
          this.render();
        }
      }
      const importErrors = {
        training_missing_headers: "missingHeaders",
        training_duplicate_headers: "duplicateHeaders",
        training_empty_roster: "emptyRoster",
        training_invalid_workbook: "invalidWorkbook",
      };
      const key = errorKeys[error.message] ?? importErrors[error.message];
      const status = this.statusMessage();
      if (!key && this.selection?.kind === "invite" && status)
        status.textContent = adminErrorMessage(
          error,
          t,
          t("training.saveError"),
        );
      else
        this.feedback(key ?? "saveError", {
          fields: this.rosterError?.join(", ") ?? "",
        });
    } finally {
      if (this.visit === visit) {
        this.busy = false;
        this.removeAttribute("aria-busy");
        const form = this.querySelector('form[data-form="checkIn"]');
        if (form) this.syncCheckInValidation(form);
      }
    }
  }
}

customElements.define("training-page", TrainingPage);
