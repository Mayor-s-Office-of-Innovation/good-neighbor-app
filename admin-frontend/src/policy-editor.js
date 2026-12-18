import { updateListFilters } from "./filter-memory.js";
import { actionRequired } from "./action-required.js";
import { confirmDiscardChanges } from "./pages/shared.templates.js";
import { adminApi } from "./services/admin-api.js";
import { escapeHtml as e } from "./dom.js";
import { t } from "../../frontend/src/i18n/i18n.js";
import {
  formatDateTime,
  localDateTimeInputValue,
  localDateTimeInstants,
} from "../../frontend/src/i18n/dates.js";
import {
  PolicyEditStack,
  newCategory,
  newRule,
  agencyCodeForAction,
  overlappingPolicyRules,
  setPolicyField,
  policyTranslationFields,
  invalidatePolicyTranslations,
  removePolicyCategory,
  removePolicyRules,
} from "./policy-editor-model.js";
import {
  POLICY_LOCALES,
  translationFields,
  applyPolicySuggestions,
  loadPolicyCatalogs,
  prefillPolicyTranslations,
  suggestMissingTranslations,
  changedTranslationFields,
  preserveLiveTranslationFallbacks,
} from "./policy-translations.js";
import "./policy-editor.css";

function stablePolicyJson(value) {
  return JSON.stringify(value, (_, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.keys(entry)
            .sort()
            .map((key) => [key, entry[key]]),
        )
      : entry,
  );
}

const text = (key, params = {}) => e(t(`admin.policy.${key}`, params));
const button = (id, key, disabled = false) =>
  `<button type="button" class="${["policy-done", "policy-release", "policy-start-draft", "policy-review-complete", "policy-get-ready"].includes(id) ? "btn-primary" : "btn-secondary"}" id="${id}" ${disabled ? "disabled" : ""}>${text(key)}</button>`;
const input = (path, key, value, type = "text") =>
  `<wa-input label="${text(key)}" data-path="${e(path)}" ${type === "number" ? 'type="number" step="any"' : `type="${type}"`} value="${e(value === null ? "" : String(value))}"></wa-input>`;
const area = (path, key, value) =>
  `<wa-textarea label="${text(key)}" data-path="${e(path)}" value="${e(value)}" rows="3"></wa-textarea>`;
const select = (path, key, value, options) =>
  `<wa-select label="${text(key)}" data-path="${e(path)}" value="${e(String(value))}">${options.map(([v, label]) => `<wa-option value="${e(v)}">${e(label)}</wa-option>`).join("")}</wa-select>`;
const check = (path, key, value) =>
  `<wa-checkbox data-path="${e(path)}" ${value ? "checked" : ""}>${text(key)}</wa-checkbox>`;
const clock = (n) =>
  `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;

class PolicyEditor extends HTMLElement {
  document = null;
  navigation = new PolicyEditStack();
  openHelp = new Set();
  revision = 0;
  categoryId = "";
  ruleId = "";
  report = null;
  preview = null;
  releases = [];
  releaseCursor = null;
  inspectedRelease = null;
  dirty = false;
  busy = false;
  error = "";
  message = "";
  reason = "";
  search = "";
  mode = "live";
  stage = "edit";
  saveTimer = null;
  savingDraft = null;
  saveFeedbackUntil = 0;
  saveFeedbackTimer = null;
  editGeneration = 0;
  autosaveError = "";
  draftPromptOpen = false;
  sharedDraft = null;
  live = null;
  savedChanges = false;
  reviewedRevision = null;
  validatedRevision = null;
  suggestions = [];
  translationJob = null;
  translationMessage = "";
  scenario = {
    severity: 1,
    reportedAt: localDateTimeInputValue(new Date()),
    answers: {},
  };
  scenarioOccurrence = "";
  constructor() {
    super();
    this.addEventListener("change", (event) => this.change(event));
    this.addEventListener("input", (event) => this.change(event, false));
    this.addEventListener("click", (event) => this.click(event));
    this.addEventListener("keydown", (event) => {
      if (!(event.target instanceof HTMLElement)) return;
      if (!event.target.matches(".policy-edit-tabs [role=tab]")) return;
      const { key } = event;
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
      event.preventDefault();
      const compare = key === "End" || (key !== "Home" && !this.comparing);
      this.querySelector(
        compare ? "#policy-compare" : "#policy-make-edits",
      )?.click();
    });
  }

  /** @param {{ name: string }} route */
  shows(route) {
    return route.name === "policies";
  }

  /** @param {{ name: string }} route */
  async open(route) {
    this.search = new URLSearchParams(location.search).get("q") ?? "";
    this.route = route;
    return true;
  }

  focusOnOpen() {
    this.focusControl("#policy-view-title");
  }

  hasUnsavedChanges() {
    return (
      this.dirty ||
      this.suggestions.length > 0 ||
      (this.busy && this.navigation.editing)
    );
  }

  async confirmLeave() {
    if (this.busy || this.draftPromptOpen) return false;
    try {
      await this.flushDraft();
    } catch {
      if (!window.confirm(t("admin.policy.discard"))) return false;
      this.dirty = false;
    }
    return (
      !this.suggestions.length || window.confirm(t("admin.policy.discard"))
    );
  }

  connectedCallback() {
    if (this.document) this.render();
    else void this.load();
  }

  disconnectedCallback() {
    clearTimeout(this.saveTimer);
    clearTimeout(this.saveFeedbackTimer);
  }

  async load(mode = this.mode) {
    clearTimeout(this.saveTimer);
    clearTimeout(this.saveFeedbackTimer);
    this.saveFeedbackUntil = 0;
    await this.run(async () => {
      const [response, history, catalogs] = await Promise.all([
        adminApi.getPolicyDraft(),
        adminApi.listPolicyReleases(),
        loadPolicyCatalogs(),
      ]);
      if (!this.isConnected) return;
      this.navigation = new PolicyEditStack();
      this.stage = "edit";
      this.reason = "";
      this.autosaveError = "";
      this.live = response.live;
      this.draftVersionNumber = response.draftVersionNumber;
      this.sharedDraft = response.draft.revision ? response.draft : null;
      this.mode = mode;
      this.inspectedRelease = null;
      this.document = structuredClone(
        this.mode === "draft" && this.sharedDraft
          ? this.sharedDraft.document
          : this.live.document,
      );
      this.policyCatalogs = catalogs;
      this.resetTranslationReview();
      this.revision = this.sharedDraft?.revision ?? 0;
      this.savedChanges = this.sharedDraft
        ? this.hasRubricEdits(this.sharedDraft.document)
        : false;
      this.reviewedRevision = this.sharedDraft?.reviewedRevision;
      this.validatedRevision = this.sharedDraft?.validatedRevision;
      this.referenceRules = structuredClone(this.document.rules);
      this.activeVersion = response.activeVersion;
      this.activePolicy = response.active;
      this.activationAvailable = response.activationAvailable === true;
      this.releases = history.releases;
      this.releaseCursor = history.nextCursor ?? null;
      this.categoryId = this.document.categories[0]?.id ?? "";
      this.dirty = false;
      this.report = null;
      this.comparing = false;
    });
  }
  async run(fn, focusTarget = "#policy-view-title") {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    this.message = "";
    this.render();
    try {
      await fn();
    } catch (error) {
      if (error.report) this.report = error.report;
      this.error =
        error.message === "policy_base_changed"
          ? t("admin.policy.baseChanged")
          : error.message === "policy_translations_incomplete"
            ? t("admin.policy.reviewTranslationsRequired")
            : error.message === "policy_validation_required"
              ? t("admin.policy.validateForPublishing")
              : error.message === "policy_publication_failed"
                ? t("admin.policy.publicationFailed")
                : error.status === 409
                  ? t("admin.policy.conflict")
                  : t("admin.policy.requestFailed");
    } finally {
      this.busy = false;
      if (this.isConnected) {
        this.render();
        this.focusControl(
          this.querySelector(focusTarget)
            ? focusTarget
            : this.mode === "draft" && !this.sharedDraft && this.document
              ? "#policy-start-draft"
              : "#policy-view-title",
        );
      }
    }
  }
  changed() {
    this.dirty = true;
    this.editGeneration++;
    this.autosaveError = "";
    this.scheduleAutosave();
    this.report = null;
    this.comparing = false;
    this.preview = null;
    this.message = "";
    const rule = this.document?.rules.find((r) => r.id === this.ruleId);
    if (rule)
      this.querySelectorAll("[data-task-preview]").forEach((node) => {
        node.textContent = rule[node.dataset.taskPreview] ?? "";
      });
    const conflicts = this.querySelector("#policy-rule-conflicts");
    if (conflicts && rule) {
      const message = this.ruleConflictMessage(rule);
      if (conflicts.textContent !== message) conflicts.textContent = message;
    }
    this.querySelector("#policy-validation")?.remove();
    this.querySelector("#policy-scenario-result")?.remove();
    this.updateDraftControls();
    this.updateInlineSuggestions();
  }
  refreshFieldTranslations(field, source) {
    const live = this.live.document;
    const liveSource = translationFields(live).find(
      ([key]) => key === field,
    )?.[1];
    if (liveSource !== source || liveSource === undefined) {
      invalidatePolicyTranslations(this.document, field);
    } else {
      for (const [locale, translations] of Object.entries(live.translations)) {
        if (translations[field])
          (this.document.translations[locale] ??= {})[field] ??=
            translations[field];
      }
    }
    const editor = this.querySelector(
      `[data-translation-field="${CSS.escape(field)}"]`,
    );
    if (!editor) return;
    editor.querySelector("legend").textContent = source || field;
    editor.querySelectorAll("wa-textarea[data-locale]").forEach((control) => {
      control.value =
        this.document.translations[control.dataset.locale]?.[field] ?? "";
    });
  }

  scheduleAutosave() {
    clearTimeout(this.saveTimer);
    if (
      !this.dirty ||
      this.mode !== "draft" ||
      !this.isConnected ||
      this.draftPromptOpen
    )
      return;
    const { kind, categoryId, ruleId } = this.navigation.current;
    const snapshot = this.navigation.snapshot;
    if (
      snapshot &&
      kind === "category" &&
      !snapshot.categories.some((c) => c.id === categoryId) &&
      !this.document.categories.find((c) => c.id === categoryId)?.name.trim()
    )
      return;
    if (
      snapshot &&
      kind === "rule" &&
      !snapshot.rules.some((r) => r.id === ruleId) &&
      !this.document.rules.find((r) => r.id === ruleId)?.label.trim()
    )
      return;
    this.saveTimer = setTimeout(() => {
      if (!this.busy && !this.draftPromptOpen)
        void this.flushDraft(true).catch(() => {});
      else this.scheduleAutosave();
    }, 800);
  }

  async flushDraft(debounced = false) {
    clearTimeout(this.saveTimer);
    while (this.savingDraft || this.dirty) {
      if (this.savingDraft) {
        await this.savingDraft;
        continue;
      }
      const generation = this.editGeneration;
      const document = structuredClone(this.document);
      const revision = this.revision;
      this.autosaveError = "";
      clearTimeout(this.saveFeedbackTimer);
      this.saveFeedbackUntil = Date.now() + 250;
      const save = (async () => {
        try {
          const { draft } = await adminApi.savePolicyDraft(document, revision);
          this.sharedDraft = draft;
          this.revision = draft.revision;
          this.savedChanges = this.hasRubricEdits(draft.document);
          this.reviewedRevision = draft.reviewedRevision;
          this.validatedRevision = null;
          if (this.navigation.editing) {
            this.navigation.snapshot = structuredClone(draft.document);
            this.navigation.priorDirty = false;
          }
          // Keep newer edits and apply only aliases the server added to this save.
          const submitted = new Map(
            document.categories.map((category) => [
              category.id,
              category.aliases,
            ]),
          );
          const saved = new Map(
            draft.document.categories.map((category) => [
              category.id,
              category.aliases,
            ]),
          );
          for (const [index, category] of this.document.categories.entries()) {
            const aliases = saved
              .get(category.id)
              ?.filter(
                (alias) =>
                  !submitted.get(category.id)?.includes(alias) &&
                  !category.aliases.includes(alias),
              );
            if (!aliases?.length) continue;
            category.aliases.push(...aliases);
            const input = this.querySelector(
              `[data-path="categories/${index}/aliases"]`,
            );
            if (input) input.value = category.aliases.join("\n");
          }
          if (generation === this.editGeneration) {
            this.document = draft.document;
            this.dirty = false;
          }
        } catch (error) {
          this.autosaveError = t(
            error.status === 409
              ? "admin.policy.conflict"
              : "admin.policy.autosaveFailed",
          );
          throw error;
        } finally {
          this.savingDraft = null;
          this.updateDraftControls();
          const remaining = this.saveFeedbackUntil - Date.now();
          if (remaining > 0 && !this.autosaveError)
            this.saveFeedbackTimer = setTimeout(
              () => this.updateDraftControls(),
              remaining,
            );
        }
      })();
      this.savingDraft = save;
      this.updateDraftControls();
      await save;
      // Background requests leave newer input to its own debounce.
      if (generation !== this.editGeneration && debounced) {
        this.scheduleAutosave();
        return;
      }
    }
  }

  updateDraftControls() {
    const status = this.querySelector("#policy-save-state");
    if (
      status &&
      (status.dataset.state !== this.saveIndicatorState() ||
        status.textContent.trim() !== this.draftStatus())
    ) {
      status.dataset.state = this.saveIndicatorState();
      status.innerHTML = this.saveIndicatorContent();
      if (status.dataset.state === "saved") status.title = this.savedTooltip();
      else status.removeAttribute("title");
    }
    const error = this.querySelector("#policy-autosave-error");
    if (error) {
      error.textContent = this.autosaveError;
      error.hidden = !this.autosaveError || Boolean(this.error);
    }
    const publish = this.querySelector("#policy-release");
    if (publish) publish.disabled = !this.canPublish();
    const prepare = this.querySelector("#policy-get-ready");
    if (prepare) prepare.disabled = !this.canEnterStage("publish");
    this.querySelectorAll("[data-policy-stage]").forEach((control) => {
      control.disabled = !this.canEnterStage(control.dataset.policyStage);
    });
  }

  saveIndicatorState() {
    if (this.autosaveError) return "error";
    if (this.savingDraft || Date.now() < this.saveFeedbackUntil)
      return "saving";
    return this.dirty ? "pending" : "saved";
  }

  saveIndicatorContent() {
    const state = this.saveIndicatorState();
    const glyph =
      state === "saving"
        ? '<wa-spinner aria-hidden="true"></wa-spinner>'
        : `<wa-icon name="${state === "error" ? "triangle-exclamation" : state === "pending" ? "pen-to-square" : "check"}" aria-hidden="true"></wa-icon>`;
    return `${glyph}<span class="policy-sr-only">${e(this.draftStatus())}</span>`;
  }

  savedTooltip() {
    const saved = t("admin.policy.latestChangesSavedCloud");
    const user = this.sharedDraft?.updatedBy;
    return user
      ? `${saved} · ${t("admin.policy.lastSavedBy", { user })}`
      : saved;
  }

  draftHeader() {
    return `<div class="policy-draft-heading">
        <div class="policy-rubric-identity">
          <h1 id="policy-view-title" tabindex="-1">${text("sharedDraft")}</h1>
          <span id="policy-save-state" class="policy-save-indicator" data-state="${this.saveIndicatorState()}" ${this.saveIndicatorState() === "saved" ? `title="${e(this.savedTooltip())}"` : ""} role="status">${this.saveIndicatorContent()}</span>
          <span class="policy-rubric-version">${text("pendingVersion", { version: `v${this.draftVersionNumber}` })}</span>
        </div>
        <div class="policy-draft-actions">
          <button id="policy-reload" class="btn-icon" type="button" aria-label="${text("reload")}" title="${text("reload")}" ${this.busy ? "disabled" : ""}>
            <wa-icon name="rotate" aria-hidden="true"></wa-icon></button>
          <button id="policy-delete-draft" class="btn-icon policy-delete-icon" type="button" aria-label="${text("deleteDraft")}" title="${text("deleteDraft")}" ${this.busy ? "disabled" : ""}>
            <wa-icon name="trash" aria-hidden="true"></wa-icon></button>
        </div>
      </div>
      <p id="policy-autosave-error" class="error" role="alert" ${this.autosaveError && !this.error ? "" : "hidden"}>${e(this.autosaveError)}</p>`;
  }

  draftStatus() {
    return (
      this.autosaveError ||
      t(
        `admin.policy.${this.saveIndicatorState() === "saving" ? "savingDraft" : this.dirty ? "unsaved" : this.savedChanges ? "sharedChangesSaved" : "matchesLive"}`,
      )
    );
  }

  canEnterStage(stage) {
    if (this.busy) return false;
    if (stage === "edit") return true;
    if (this.document?.baseVersion !== this.activeVersion) return false;
    if (stage === "translations")
      return (
        Boolean(this.sharedDraft) &&
        (this.dirty ? this.hasRubricEdits(this.document) : this.savedChanges)
      );
    if (stage === "validate") return this.canValidate();
    return this.canValidate() && this.validatedRevision === this.revision;
  }

  async goToStage(stage) {
    if (!this.canEnterStage(stage) || stage === this.stage) return;
    if (stage === "publish" || stage === "edit") {
      this.stage = stage;
      this.render();
      await this.focusControl("#policy-stage-title");
      return;
    }
    if (stage === "validate") {
      await this.validateStage();
      return;
    }
    await this.run(async () => {
      await this.flushDraft();
      if (!this.savedChanges) return;
      this.navigation = new PolicyEditStack();
      this.stage = "translations";
      if (
        prefillPolicyTranslations(
          this.document,
          this.policyCatalogs,
          this.translationChanges(),
        )
      )
        this.changed();
      const fields = this.translationChanges();
      if (
        POLICY_LOCALES.some((locale) =>
          this.missingTranslations(locale, fields),
        )
      )
        await this.generateTranslations();
      else
        this.translationMessage = t("admin.policy.translationSuggestionsNone");
    }, "#policy-review-title");
  }

  async validateStage(confirmTranslations = false) {
    await this.run(async () => {
      if (confirmTranslations) {
        const reviewFields = new Map(
          this.translationChanges().map(([field, , , locales]) => [
            field,
            locales,
          ]),
        );
        const suggestions = this.suggestions.map((suggestion) => ({
          ...suggestion,
          fields: suggestion.fields.filter((field) =>
            reviewFields.get(field)?.includes(suggestion.locale),
          ),
        }));
        const inherited = preserveLiveTranslationFallbacks(
          this.document,
          this.live.document,
          this.policyCatalogs,
        );
        if (applyPolicySuggestions(this.document, suggestions) || inherited)
          this.changed();
        this.suggestions = [];
        await this.flushDraft();
        const review = await adminApi.reviewPolicyTranslations(this.revision);
        this.reviewedRevision = review.reviewedRevision;
      }
      this.stage = "validate";
      this.navigation = new PolicyEditStack();
      this.comparing = false;
      this.render();
      this.report = await adminApi.validateSavedPolicy(this.revision);
      this.validatedRevision = this.report.validatedRevision;
    }, "#policy-validation-title");
  }

  async confirmDraftAction(action) {
    this.draftPromptOpen = true;
    clearTimeout(this.saveTimer);
    // A write already accepted by the server is part of the saved draft.
    await this.savingDraft?.catch(() => {});
    const confirmed = await confirmDiscardChanges(
      this,
      `#policy-${action}-dialog`,
    );
    this.draftPromptOpen = false;
    if (!confirmed) this.scheduleAutosave();
    return confirmed;
  }

  change(event, renderChanges = true) {
    const target = event.target;
    if (target.id === "policy-search") {
      if (this.search === target.value) return;
      this.search = target.value;
      updateListFilters(this, { q: this.search || null });
      // Keep focus and cursor position while narrowing the live or draft list.
      this.querySelector("#policy-categories-table tbody").innerHTML =
        this.categoryRows();
      return;
    }
    if (!this.document || this.mode === "live") return;
    if (
      !renderChanges &&
      (!["WA-INPUT", "WA-TEXTAREA", "TEXTAREA"].includes(target.tagName) ||
        !(
          target.dataset.path ||
          target.dataset.translation ||
          target.dataset.suggestion ||
          target.id === "policy-reason" ||
          target.id === "scenario-time"
        ))
    )
      return;
    if (target.dataset.path) {
      const path = target.dataset.path;
      let value =
        target.tagName === "WA-CHECKBOX" ? target.checked : target.value;
      if (target.type === "number") value = value === "" ? null : Number(value);
      if (path.endsWith("/aliases") || path.endsWith("/overrides"))
        value = value
          .split("\n")
          .map((v) => v.trim())
          .filter(Boolean);
      if (path.endsWith("/answer")) value = value === "true";
      if (path.endsWith("/start") || path.endsWith("/end")) {
        const [h, m] = value.split(":").map(Number);
        value = h * 60 + m;
      }
      if (path.endsWith("/actionType")) {
        const rule = this.document.rules.find((r) => r.id === this.ruleId);
        if (rule.actionType !== value)
          rule.agencyCode = agencyCodeForAction(value);
        const defaults = ["site", "phone", "ticket"].map((type) =>
          t(`admin.policy.defaultButton.${type}`),
        );
        if (!rule.button || defaults.includes(rule.button)) {
          const buttonText = t(`admin.policy.defaultButton.${value}`);
          if (buttonText !== rule.button) {
            rule.button = buttonText;
            this.refreshFieldTranslations(`rule.${rule.id}.button`, buttonText);
          }
        }
      }
      const [collection, index, field] = path.split("/");
      const record = this.document[collection]?.[index];
      const previous = record?.[field];
      setPolicyField(this.document, path, value);
      if (record && previous !== value) {
        const scope =
          collection === "categories"
            ? "category"
            : collection === "rules"
              ? "rule"
              : "question";
        this.refreshFieldTranslations(`${scope}.${record.id}.${field}`, value);
      }
      if (collection === "questions" && field === "prompt") {
        this.querySelector('[data-path$="/questionId"]')
          ?.querySelectorAll("wa-option")
          .forEach((option) => {
            if (option.value === record.id)
              option.textContent =
                record.prompt || t("admin.policy.untitledQuestion");
          });
      }
      if (collection === "rules" && ["agency", "phone"].includes(field)) {
        const preset = this.querySelector("#policy-agency-preset");
        if (preset) preset.value = "";
      }
      this.changed();
      if (
        renderChanges &&
        (["questionId", "actionType", "always"].includes(field) ||
          path.endsWith("/always"))
      )
        this.render();
    } else if (target.dataset.day) {
      const rule = this.document.rules.find((r) => r.id === this.ruleId);
      const day = Number(target.dataset.day) - 1;
      rule.schedule.days = target.checked
        ? [...rule.schedule.days, day].sort()
        : rule.schedule.days.filter((d) => d !== day);
      this.changed();
    } else if (target.dataset.suggestion) {
      const index = Number(target.dataset.suggestion);
      this.suggestions[index].value = target.value;
      this.querySelectorAll(`[data-suggestion="${index}"]`).forEach(
        (control) => {
          if (control !== target) control.value = target.value;
        },
      );
    } else if (target.dataset.translation) {
      const locale = target.dataset.locale;
      (this.document.translations[locale] ??= {})[target.dataset.translation] =
        target.value;
      this.querySelectorAll(
        `[data-translation="${CSS.escape(target.dataset.translation)}"][data-locale="${CSS.escape(locale)}"]`,
      ).forEach((control) => {
        if (control !== target) control.value = target.value;
      });
      this.changed();
    } else if (target.id === "policy-agency-preset") {
      if (!target.value) return;
      const preset = this.agencyPresets()[Number(target.value)];
      if (!preset) return;
      const [agency, phone] = preset;
      const rule = this.document.rules.find((r) => r.id === this.ruleId);
      if (agency !== rule.agency)
        this.refreshFieldTranslations(`rule.${rule.id}.agency`, agency);
      rule.agency = agency;
      if (rule.actionType === "phone" && phone.trim()) rule.phone = phone;
      this.changed();
      this.querySelector('[data-path$="/agency"]').value = agency;
      const phoneInput = this.querySelector('[data-path$="/phone"]');
      if (phoneInput) phoneInput.value = rule.phone;
    } else if (target.id === "policy-routing-preset") {
      this.document.rules.find((r) => r.id === this.ruleId).routing =
        target.value;
      this.changed();
      this.render();
    } else if (target.id === "policy-category") {
      this.categoryId = target.value;
      this.ruleId = "";
      this.render();
    } else if (target.id === "policy-rule") {
      this.ruleId = target.value;
      this.render();
    } else if (target.id === "policy-reason") {
      this.reason = target.value;
      const publish = this.querySelector("#policy-release");
      if (publish) publish.disabled = !this.canPublish();
    } else if (target.id === "scenario-severity")
      this.scenario.severity = Number(target.value);
    else if (target.id === "scenario-time") {
      if (target.value === this.scenario.reportedAt) return;
      this.scenario.reportedAt = target.value;
      this.scenarioOccurrence = "";
      this.querySelector("#scenario-time-options").innerHTML =
        this.scenarioTimeOptions();
      this.querySelector("#policy-preview").disabled =
        this.busy || !this.scenarioInstant();
    } else if (target.id === "scenario-occurrence") {
      this.scenarioOccurrence = target.value;
      this.querySelector("#policy-preview").disabled =
        this.busy || !this.scenarioInstant();
    } else if (target.dataset.question) {
      if (target.value === "unanswered")
        delete this.scenario.answers[target.dataset.question];
      else
        this.scenario.answers[target.dataset.question] =
          target.value === "true";
    }
  }
  async click(event) {
    const target = event.target.closest?.("button");
    if (!target) return;
    if (target.dataset.help) {
      const description = this.querySelector(
        `#${CSS.escape(target.dataset.help)}`,
      );
      const expanded = target.getAttribute("aria-expanded") !== "true";
      target.setAttribute("aria-expanded", String(expanded));
      description.hidden = !expanded;
      if (expanded) this.openHelp.add(description.id);
      else this.openHelp.delete(description.id);
      return;
    }
    if (this.busy || this.draftPromptOpen) return;
    if (target.id === "policy-action-type-help") {
      this.querySelector("#policy-action-type-dialog").showModal();
      return;
    }
    if (target.id === "policy-start-draft") {
      let opened = false;
      await this.run(async () => {
        if (!this.sharedDraft) await adminApi.startPolicyDraft();
        opened = true;
      });
      if (opened) await this.load("draft");
      return;
    }
    if (target.dataset.policyView) {
      if (this.mode === target.dataset.policyView) return;
      if (this.mode === "draft" && !(await this.confirmLeave())) return;
      await this.load(target.dataset.policyView);
      return;
    }
    if (this.mode === "live" && target.dataset.liveCategory) {
      this.navigation.push({
        kind: "category",
        categoryId: target.dataset.liveCategory,
        ruleId: "",
      });
      this.syncView();
      return;
    }
    if (target.id === "policy-reload") {
      if (!this.sharedDraft || (await this.confirmDraftAction("restore")))
        await this.load();
      return;
    }
    if (target.id === "policy-delete-draft") {
      if (!(await this.confirmDraftAction("delete"))) return;
      let deleted = false;
      await this.run(async () => {
        await adminApi.deletePolicyDraft(this.revision);
        deleted = true;
      });
      if (deleted) await this.load("live");
      else this.scheduleAutosave();
      return;
    }
    if (target.dataset.policyStage) {
      await this.goToStage(target.dataset.policyStage);
      return;
    }
    if (!this.document) return;
    if (target.dataset.issueCategory) {
      this.stage = "edit";
      this.comparing = false;
      this.openEdit(
        target.dataset.issueRule ? "rule" : "category",
        target.dataset.issueCategory,
        target.dataset.issueRule ?? "",
      );
      return;
    }
    if (target.id === "policy-reset-draft") {
      if (!window.confirm(t("admin.policy.confirmResetDraft"))) return;
      let reset = false;
      await this.run(async () => {
        await adminApi.resetPolicyDraft(
          this.revision,
          this.activePolicy.revision,
        );
        reset = true;
      });
      if (reset) await this.load();
      return;
    }
    if (target.dataset.inspectRelease !== undefined) {
      const id = target.dataset.inspectRelease;
      await this.run(async () => {
        const summary = this.releases.find(
          (release) => release.releaseId === id,
        );
        const { package: snapshot } = await adminApi.getPolicyRelease(
          id || "bundled",
        );
        this.inspectedRelease = { id, summary, snapshot };
      }, "#policy-release-detail-title");
      return;
    }
    if (target.id === "policy-release-list") {
      const id = this.inspectedRelease.id;
      this.inspectedRelease = null;
      this.render();
      await this.focusControl(`[data-inspect-release="${CSS.escape(id)}"]`);
      return;
    }
    if (target.dataset.activation === "rollback") {
      const release = this.inspectedRelease;
      if (!release || !this.canRestoreRelease(release)) return;
      if (!(await confirmDiscardChanges(this, "#policy-rollback-dialog"))) {
        await this.focusControl("#policy-make-live");
        return;
      }
      let completed = false;
      await this.run(async () => {
        await adminApi.changeActivePolicy(
          "rollback",
          release.id || null,
          this.activePolicy.revision,
        );
        completed = true;
      });
      if (completed) {
        await this.load("releases");
        this.message = t("admin.policy.rollbackComplete");
        this.render();
        this.focusControl("#policy-view-title");
      }
      return;
    }
    if (target.dataset.download) {
      await this.run(async () =>
        download(
          `policy-${target.dataset.download}.json`,
          JSON.stringify(
            (await adminApi.getPolicyRelease(target.dataset.download)).package,
            null,
            2,
          ),
        ),
      );
      return;
    }
    if (target.dataset.editCategory && this.mode === "draft") {
      this.openEdit("category", target.dataset.editCategory);
      return;
    }
    if (target.dataset.categoryRules) {
      this.navigation.push({
        kind: "rules",
        categoryId: target.dataset.categoryRules,
        ruleId: "",
      });
      this.syncView();
      return;
    }
    if (target.dataset.editRule && this.mode === "draft") {
      this.openEdit("rule", this.categoryId, target.dataset.editRule);
      return;
    }
    switch (target.id) {
      case "policy-add-category":
        this.openEdit("category", "", "", true);
        break;
      case "policy-add-rule":
        this.openEdit("rule", this.categoryId, "", true);
        break;
      case "policy-cancel":
        this.cancelEdit();
        break;
      case "policy-back":
        if (this.navigation.editing) this.cancelEdit();
        else {
          this.navigation.back();
          this.syncView();
        }
        break;
      case "policy-add-question": {
        const q = { id: `q_${crypto.randomUUID()}`, prompt: "" };
        this.document.questions.push(q);
        this.document.rules.find((r) => r.id === this.ruleId).questionId = q.id;
        this.changed();
        this.render();
        break;
      }
      case "policy-remove-rule":
        if (!(await this.confirmDraftAction("remove-rule"))) break;
        removePolicyRules(this.document, [this.ruleId]);
        this.changed();
        this.message = t("admin.policy.removalPending");
        this.render();
        break;
      case "policy-remove-category":
        if (!window.confirm(t("admin.policy.confirmRemoveCategory"))) break;
        removePolicyCategory(this.document, this.categoryId);
        this.changed();
        this.message = t("admin.policy.removalPending");
        this.render();
        break;
      case "policy-done":
        await this.run(async () => {
          await this.flushDraft();
          if (this.navigation.editing) {
            this.navigation.saved();
            this.syncView(false);
          }
        });
        break;
      case "policy-make-edits":
        if (!this.comparing) break;
        this.comparing = false;
        this.report = null;
        this.error = "";
        this.render();
        await this.focusControl("#policy-make-edits");
        break;
      case "policy-compare":
        if (this.comparing && !this.error) break;
        this.comparing = true;
        this.report = null;
        if (
          this.document.baseVersion !== this.activeVersion ||
          (!this.dirty && !this.savedChanges)
        ) {
          this.render();
          await this.focusControl("#policy-compare");
        } else {
          await this.run(async () => {
            this.report = await adminApi.validatePolicy(this.document);
          }, "#policy-compare");
        }
        break;
      case "policy-fill-translations":
        await this.run(async () => {
          if (
            prefillPolicyTranslations(
              this.document,
              this.policyCatalogs,
              this.translationChanges(),
            )
          )
            this.changed();
          await this.generateTranslations();
        }, "#policy-review-title");
        break;
      case "policy-review-suggestions":
        await this.goToStage("translations");
        break;
      case "policy-review-complete":
        if (!this.translationJob) await this.validateStage(true);
        break;
      case "policy-validate":
        if (this.canValidate()) await this.validateStage();
        break;
      case "policy-get-ready":
        await this.goToStage("publish");
        break;
      case "policy-preview": {
        const reportedAt = this.scenarioInstant();
        if (!reportedAt) break;
        await this.run(async () => {
          const response = await adminApi.previewPolicy(this.document, {
            ...this.scenario,
            reportedAt,
            category: this.document.categories.find(
              (c) => c.id === this.categoryId,
            )?.name,
          });
          this.preview = response.result;
          this.previousPreview = response.previous;
        });
        break;
      }
      case "policy-load-older-releases": {
        let firstAddedId = "";
        await this.run(async () => {
          const page = await adminApi.listPolicyReleases(this.releaseCursor);
          firstAddedId = page.releases[0]?.releaseId ?? "";
          this.releases.push(...page.releases);
          this.releaseCursor = page.nextCursor ?? null;
        });
        this.focusControl(
          firstAddedId
            ? `[data-inspect-release="${CSS.escape(firstAddedId)}"]`
            : "#policy-load-older-releases",
        );
        break;
      }
      case "policy-release": {
        if (
          !this.canPublish() ||
          !window.confirm(t("admin.policy.confirmPublish"))
        )
          break;
        let published = false;
        await this.run(async () => {
          const { release } = await adminApi.createPolicyRelease(
            this.revision,
            this.reason,
          );
          await adminApi.changeActivePolicy(
            "publish",
            release.releaseId,
            this.activePolicy.revision,
          );
          published = true;
        });
        if (published) {
          await this.load("live");
          this.message = t("admin.policy.publishComplete");
          this.render();
          this.focusControl("#policy-view-title");
        }
        break;
      }
    }
  }
  resetTranslationReview() {
    this.translationJob = null;
    this.translationMessage = "";
    this.suggestions = [];
  }

  async generateTranslations() {
    const job = (this.translationJob = {});
    const current = () => this.translationJob === job && this.isConnected;
    this.translationMessage = t("admin.policy.translationGenerating");
    this.render();
    try {
      const { suggestions, incomplete } = await suggestMissingTranslations(
        structuredClone(this.document),
        adminApi.suggestPolicyTranslations,
        current,
        this.suggestions,
        this.translationChanges(),
      );
      if (!current()) return;
      this.suggestions = suggestions;
      this.translationMessage = incomplete
        ? t("admin.policy.translationSuggestionsPartial")
        : suggestions.length
          ? t("admin.policy.translationSuggestionsReady")
          : t("admin.policy.translationSuggestionsNone");
    } finally {
      if (current()) {
        this.translationJob = null;
        // Leave the active edit form in place while the supervisor types.
        if (this.navigation.editing) this.updateInlineSuggestions();
        else if (!this.busy) this.render();
      }
    }
  }

  async focusControl(selector) {
    const control = this.querySelector(selector);
    if (!control) return;
    await control.updateComplete;
    if (control.isConnected) control.focus();
  }
  /** Keep explanations before the control, with independent keyboard-operable buttons. */
  enhanceFieldHelp() {
    const names = {
      questionId: "question",
      responseHours: "deadline",
      always: "allHours",
    };
    const ids = {
      "policy-search": "search",
      "policy-reason": "reason",
      "policy-routing-preset": "routingPreset",
      "policy-agency-preset": "agencyPreset",
      "scenario-severity": "severity",
      "scenario-time": "reportedAt",
      "policy-json-file": "jsonFile",
      "policy-categories-file": "categoriesFile",
      "policy-rules-file": "rulesFile",
    };
    this.querySelectorAll(
      "wa-input,wa-select,wa-textarea,wa-checkbox,input[type=file]",
    ).forEach((control, index) => {
      const parts = (control.dataset.path ?? "").split("/");
      const field = parts.at(-1);
      const key =
        control.dataset.translation || control.dataset.suggestion
          ? "translation"
          : control.dataset.question
            ? "scenarioAnswer"
            : control.dataset.day
              ? "day"
              : parts.includes("severityGuidance")
                ? `level${field}`
                : (names[field] ?? ids[control.id] ?? field);
      const checkbox = control.tagName === "WA-CHECKBOX";
      const native = control.tagName === "INPUT";
      const label =
        control.getAttribute("label") ??
        (native
          ? control.parentElement.firstChild.textContent.trim()
          : control.textContent.trim());
      const id = `policy-help-${(control.dataset.path ?? control.dataset.translation ?? control.id ?? index).replace(/[^a-zA-Z0-9_-]/g, "-")}-${control.dataset.locale ?? control.dataset.day ?? index}`;
      if (!control.id) control.id = `${id}-control`;
      const wrapper = document.createElement("div");
      wrapper.className = "policy-field";
      const heading = document.createElement("div");
      heading.className = "policy-field-heading";
      heading.innerHTML = `${checkbox ? "" : native ? `<label for="${e(control.id)}">${e(label)}</label>` : `<span aria-hidden="true">${e(label)}</span>`}<button type="button" class="btn-icon policy-info" data-help="${id}" aria-expanded="${this.openHelp.has(id)}" aria-controls="${id}" aria-label="${text("fieldInformation", { field: label })}"><wa-icon name="circle-info" aria-hidden="true"></wa-icon></button>`;
      const description = document.createElement("p");
      description.id = id;
      description.className = "policy-field-description";
      description.hidden = !this.openHelp.has(id);
      description.textContent = t(`admin.policy.help.${key}`);
      if (native) {
        control.parentElement.replaceWith(wrapper);
      } else control.before(wrapper);
      if (checkbox) {
        wrapper.append(heading, description);
        heading.prepend(control);
      } else if (native) wrapper.append(heading, description, control);
      else {
        // Use Web Awesome's visible label slot; the help button is a sibling,
        // never an interactive descendant of the control's label.
        heading.querySelector("span")?.remove();
        heading.classList.add("policy-help-overlay");
        const labelSlot = document.createElement("span");
        labelSlot.slot = "label";
        const title = document.createElement("span");
        title.textContent = label;
        labelSlot.append(title, description);
        control.append(labelSlot);
        control.classList.add("policy-help-control");
        wrapper.append(heading, control);
      }
      control.setAttribute("aria-describedby", id);
    });
  }
  syncView(render = true) {
    const view = this.navigation.current;
    this.categoryId = view.categoryId;
    this.ruleId = view.ruleId;
    this.preview = null;
    this.scenario.answers = {};
    if (render) {
      this.render();
      this.focusControl("#policy-view-title");
    }
  }
  openEdit(kind, categoryId = "", ruleId = "", create = false) {
    if (this.navigation.editing) return;
    this.report = null;
    this.navigation.begin(this.document, this.dirty, {
      kind,
      categoryId,
      ruleId,
    });
    if (create) {
      if (kind === "category") {
        const record = newCategory();
        this.document.categories.push(record);
        this.navigation.current.categoryId = record.id;
      } else {
        const record = newRule(categoryId);
        this.document.rules.push(record);
        this.navigation.current.ruleId = record.id;
      }
      this.changed();
    }
    this.syncView();
  }
  async cancelEdit() {
    clearTimeout(this.saveTimer);
    await this.savingDraft?.catch(() => {});
    if (
      this.navigation.changed(this.document) &&
      !window.confirm(t("admin.policy.discard"))
    ) {
      this.scheduleAutosave();
      return;
    }
    const previous = this.navigation.cancel();
    this.document = previous.document;
    this.dirty = previous.dirty;
    if (!this.dirty) this.autosaveError = "";
    this.scheduleAutosave();
    this.report = null;
    this.error = "";
    this.syncView();
  }
  render() {
    const d = this.document,
      view = this.navigation.current;
    const editing = this.navigation.editing;
    const hasDraft = this.mode === "draft" && Boolean(this.sharedDraft);
    const emptyDraft = d && this.mode === "draft" && !hasDraft;
    const editTabs =
      this.mode === "draft" &&
      this.stage === "edit" &&
      view.kind === "categories";
    const category = d?.categories.find((c) => c.id === view.categoryId);
    const rule = d?.rules.find((r) => r.id === view.ruleId);
    const title =
      this.mode === "releases"
        ? t("admin.policy.releaseHistory")
        : view.kind === "categories"
          ? t(
              this.mode === "live"
                ? "admin.policy.liveRubric"
                : "admin.policy.sharedDraft",
            )
          : view.kind === "rules"
            ? t("admin.policy.rulesFor", {
                category: category?.name || t("admin.policy.untitled"),
              })
            : view.kind === "category"
              ? this.mode === "live"
                ? (category?.name ?? t("admin.policy.liveRubric"))
                : t("admin.policy.editCategory")
              : t("admin.policy.editRule");
    const showLiveVersion =
      this.mode === "live" && view.kind === "categories" && this.live;
    const heading = `<h1 id="policy-view-title" tabindex="-1">${e(title)}</h1>`;
    this.innerHTML = `<section class="policy-page" aria-busy="${this.busy}">
      ${d ? this.rubricNavigation() : ""}
      ${hasDraft ? this.draftHeader() : emptyDraft ? "" : showLiveVersion ? `<div class="policy-rubric-identity">${heading}<span class="policy-rubric-version">v${e(this.live.versionNumber)}</span></div>` : heading}
      ${hasDraft ? this.progressView() : ""}
      ${this.breadcrumbView(category, rule)}
      ${this.mode === "draft" && view.kind !== "categories" ? `<h2>${e(title)}</h2>` : ""}
      ${this.error ? (this.error === t("admin.policy.reviewTranslationsRequired") ? actionRequired(this.error) : `<p role="alert" class="error">${e(this.error)}</p>`) : ""}
      <p role="status" id="policy-message">${e(this.message)}</p>
      ${
        d && this.mode === "releases"
          ? this.historyView()
          : emptyDraft
            ? button("policy-start-draft", "startDraft", this.busy)
            : d
              ? `
        ${view.kind === "categories" || this.mode === "draft" ? this.workflowView() : ""}
        ${
          this.mode === "draft" && this.stage !== "edit"
            ? this.stageView()
            : editTabs
              ? this.editTabsView()
              : `
          ${editing ? `<p>${text("editHelp")}</p><div class="policy-toolbar">${button("policy-done", "doneEditing", this.busy)}${button("policy-cancel", "cancel", this.busy)}${view.kind === "rule" && rule ? button("policy-remove-rule", "retireRule", this.busy) : ""}</div>` : ""}
        ${this.mode === "live" && view.kind === "category" ? this.liveCategoryView(category) : editing ? `<fieldset ${this.busy ? "disabled" : ""}><legend>${text("edit")}</legend>${view.kind === "category" ? this.categoryView() : this.rulesView()}</fieldset>` : view.kind === "categories" ? this.categoriesTable() : this.rulesTable()}
          ${view.kind === "rules" && this.mode === "draft" ? this.scenarioView() : ""}
          ${view.kind === "categories" ? "" : this.reportView()}
        `
        }
        ${this.mode === "draft" ? this.draftDialogs() : ""}
      `
              : `<p role="status">${text(this.busy ? "loading" : "requestFailed")}</p>${button("policy-reload", "reload", this.busy)}`
      }
    </section>`;
    this.enhanceFieldHelp();
    if (this.querySelector("#policy-search"))
      this.closest("admin-app")?.filters?.draw();
  }
  editTabsView() {
    const activeTab = this.comparing ? "policy-compare" : "policy-make-edits";
    return `<div class="policy-edit-tabs" role="tablist" aria-label="${text("edit")}">
      ${[
        ["policy-make-edits", "makeEdits"],
        ["policy-compare", "compareLive"],
      ]
        .map(
          ([id, label]) =>
            `<button type="button" class="btn-secondary" id="${id}" role="tab" aria-selected="${id === activeTab}" tabindex="${id === activeTab ? 0 : -1}" aria-controls="${id}-panel">${text(label)}</button>`,
        )
        .join("")}
      </div>
      <section id="policy-make-edits-panel" role="tabpanel" aria-labelledby="policy-make-edits" ${this.comparing ? "hidden" : ""}>
        ${this.comparing ? "" : this.categoriesTable()}
      </section>
      <section id="policy-compare-panel" role="tabpanel" aria-labelledby="policy-compare" tabindex="0" ${this.comparing ? "" : "hidden"}>
        ${this.comparing ? this.comparisonView() : ""}
      </section>`;
  }

  comparisonView() {
    if (this.document.baseVersion !== this.activeVersion)
      return `<p>${text("comparisonUnavailable")}</p>`;
    if (this.busy) return `<p role="status">${text("loading")}</p>`;
    if (this.error) return "";
    if (this.report?.diff) return this.reviewView();
    return `<p>${text("matchesLive")}</p>`;
  }

  categoriesTable() {
    return `<wa-input id="policy-search" maxlength="200" with-clear label="${text("search")}" value="${e(this.search)}"></wa-input><div class="policy-table-wrap"><table id="policy-categories-table"><caption class="policy-sr-only">${text("title")}</caption><thead><tr><th scope="col">${text("category")}</th><th scope="col"><span class="policy-sr-only">${text(this.mode === "live" ? "viewCategory" : "edit")}</span></th><th scope="col">${text("rules")}</th></tr></thead><tbody>${this.categoryRows()}</tbody></table></div>${this.mode === "draft" ? button("policy-add-category", "addCategory", this.busy) : ""}`;
  }
  categoryRows() {
    return this.document.categories
      .filter((c) => c.name.toLowerCase().includes(this.search.toLowerCase()))
      .map(
        (c) =>
          `<tr><th scope="row">${e(c.name) || text("untitled")}</th><td>${this.mode === "live" ? `<button class="btn-secondary" type="button" data-live-category="${e(c.id)}">${text("viewCategory")}</button>` : `<button class="btn-icon" type="button" data-edit-category="${e(c.id)}" aria-label="${text("editNamedCategory", { category: c.name || t("admin.policy.untitled") })}"><wa-icon name="pen-to-square" aria-hidden="true"></wa-icon></button>`}</td><td><button class="btn-secondary" type="button" data-category-rules="${e(c.id)}" aria-label="${text("viewRulesFor", { category: c.name || t("admin.policy.untitled") })}">${text("viewRules")} (${this.document.rules.filter((r) => r.categoryId === c.id).length})</button></td></tr>`,
      )
      .join("");
  }
  ruleSummaryView(rules, category) {
    if (!rules.length) return "";
    const heading = this.mode === "draft" ? "h3" : "h2";
    return `<section class="policy-rule-summary" aria-labelledby="policy-rule-summary-title">
      <${heading} id="policy-rule-summary-title">${text("ruleSummary.title")}</${heading}>
      <ul>${rules
        .map((rule) => {
          const question = this.document.questions.find(
            ({ id }) => id === rule.questionId,
          );
          const { always, days, start, end } = rule.schedule;
          const instruction = rule.label?.trim() || t("admin.policy.untitled");
          const answerCondition = question
            ? t("admin.policy.ruleSummary.answer", {
                question: question.prompt || t("admin.policy.untitledQuestion"),
                answer: t(rule.answer ? "common.yes" : "common.no"),
              })
            : "";
          return `<li><p>${text(
            rule.severityMin === rule.severityMax
              ? "ruleSummary.single"
              : "ruleSummary.range",
            {
              category,
              min: rule.severityMin,
              max: rule.severityMax,
              instruction,
              instructionEnd: /[.!?…。！？]$/.test(instruction)
                ? ""
                : t("admin.policy.ruleSummary.instructionPeriod"),
              answerCondition,
              action: t(`admin.policy.action.${rule.actionType}`).toLowerCase(),
            },
          )}</p>
        ${!always ? `<p>${text("ruleSummary.schedule", { days: days.map((day) => t(`admin.policy.day${day}`)).join(", "), start: clock(start), end: clock(end) })}</p>` : ""}
        <p>${text(rule.inProgress ? "ruleSummary.inProgress" : "ruleSummary.resolved")}</p></li>`;
        })
        .join("")}</ul>
    </section>`;
  }

  ruleConflictMessage(rule) {
    const rules = this.document.rules.filter(
      (entry) => entry.categoryId === rule.categoryId,
    );
    return overlappingPolicyRules(rule, rules)
      .map((other) =>
        t("admin.policy.issue.overlap", {
          first: this.ruleNumberLabel(rule.id, rules),
          second: this.ruleNumberLabel(other.id, rules),
        }),
      )
      .join("\n");
  }
  ruleNumberLabel(id, rules) {
    const index = rules.findIndex((rule) => rule.id === id);
    return index < 0
      ? id
      : t("admin.policy.ruleNumberLabel", { number: index + 1 });
  }
  ruleConflictRow(rule, rules) {
    if (this.mode !== "draft") return "";
    const matches = overlappingPolicyRules(rule, rules);
    if (!matches.length) return "";
    return `<div class="policy-rule-conflict" data-conflicting-rule="${e(rule.id)}">
      ${text("ruleConflictsWith", { rules: matches.map((other) => this.ruleNumberLabel(other.id, rules)).join(", ") })}
    </div>`;
  }
  rulesTable() {
    const rules = this.document.rules.filter(
      (r) => r.categoryId === this.categoryId,
    );
    const category = this.document.categories.find(
      ({ id }) => id === this.categoryId,
    );
    return `${this.ruleSummaryView(rules, category?.name || t("admin.policy.untitled"))}<p>${text("rulesIntro")}</p><div class="policy-table-wrap"><table id="policy-rules-table"><caption class="policy-sr-only">${text("rules")}</caption><thead><tr><th scope="col">${text("ruleNumber")}</th><th scope="col">${text("label")}</th><th scope="col">${text("severity")}</th><th scope="col"><span class="policy-action-type-heading">${text("actionType")}<button type="button" class="policy-info" id="policy-action-type-help" aria-label="${text("actionTypeHelpTitle")}" aria-haspopup="dialog"><wa-icon name="circle-info" aria-hidden="true"></wa-icon></button></span></th>${this.mode === "live" ? `<th scope="col">${text("guidance")}</th>` : `<th scope="col"><span class="policy-sr-only">${text("edit")}</span></th>`}</tr></thead><tbody>${rules.map((r, index) => `<tr><td data-rule-number>${index + 1}</td><th scope="row">${e(r.label || r.id)}${this.ruleConflictRow(r, rules)}</th><td>${r.severityMin}–${r.severityMax}</td><td>${text(`action.${r.actionType}`)}</td><td>${this.mode === "live" ? e(r.guidance) : `<button class="btn-icon" type="button" data-edit-rule="${e(r.id)}" aria-label="${text("editNamedRule", { rule: r.label || r.id })}"><wa-icon name="pen-to-square" aria-hidden="true"></wa-icon></button>`}</td></tr>`).join("")}</tbody></table></div>${!rules.length ? (this.mode === "draft" ? actionRequired(t("admin.policy.noRules")) : `<p>${text("noRules")}</p>`) : ""}${this.mode === "draft" ? button("policy-add-rule", "createRule", this.busy) : ""}
      <dialog id="policy-action-type-dialog" class="places-modal" aria-labelledby="policy-action-type-title">
        <form method="dialog" class="places-modal__card">
          <div class="places-modal__copy">
            <h2 id="policy-action-type-title" class="places-modal__title">${text("actionTypeHelpTitle")}</h2>
            <dl>${["site", "phone", "ticket"].map((type) => `<dt><strong>${text(`action.${type}`)}</strong></dt><dd>${text(`actionTypeHelp.${type}`)}</dd>`).join("")}</dl>
          </div>
          <div class="places-modal__actions"><button class="btn-secondary" autofocus>${e(t("common.close"))}</button></div>
        </form>
      </dialog>`;
  }
  hasRubricEdits(document) {
    const { translations: liveTranslations, ...liveRubric } =
      this.live.document;
    const { translations: draftTranslations, ...draftRubric } = document;
    return (
      stablePolicyJson(draftRubric) !== stablePolicyJson(liveRubric) ||
      (stablePolicyJson(draftTranslations) !==
        stablePolicyJson(liveTranslations) &&
        changedTranslationFields(
          document,
          this.live.document,
          this.policyCatalogs,
        ).length > 0)
    );
  }

  translationChanges() {
    return changedTranslationFields(
      this.document,
      this.live.document,
      this.policyCatalogs,
    );
  }

  translationReviewView() {
    const working = Boolean(this.translationJob);
    const fields = this.translationChanges();
    const changes = new Map(fields.map((entry) => [entry[0], entry]));
    const pending = new Map(
      this.suggestions.flatMap((suggestion, index) =>
        suggestion.fields.map((field) => [
          `${suggestion.locale}|${field}`,
          { index, value: suggestion.value },
        ]),
      ),
    );
    const row = ([field, source, label, locales]) => `<tr>
      <th scope="row">${text(label)}<br>${e(source)}</th>
      ${POLICY_LOCALES.map((locale) => {
        if (!locales.includes(locale)) return "<td></td>";
        const saved = this.document.translations[locale]?.[field];
        const suggestion = saved?.trim()
          ? undefined
          : pending.get(`${locale}|${field}`);
        return `<td><textarea rows="2" maxlength="8000" aria-label="${e(source)} · ${text(`locale.${locale}`)}"
          ${suggestion ? `data-suggestion="${suggestion.index}"` : `data-translation="${e(field)}" data-locale="${locale}"`}
          ${this.busy || working ? "disabled" : ""}>${e(suggestion?.value ?? saved ?? "")}</textarea></td>`;
      }).join("")}
    </tr>`;

    return `<section class="subsection">
      <h2 id="policy-review-title" tabindex="-1">${text("translations")}</h2>
      ${
        fields.length
          ? `<p>${text("translationMapHelp")}</p>
        <p role="status">${e(this.translationMessage)}</p>
        <p>${POLICY_LOCALES.map((locale) => `${text(`locale.${locale}`)} · ${text("translationsRemaining", { count: this.missingTranslations(locale, fields) })}`).join(" / ")}</p>`
          : `<p>${text("noTranslationChanges")}</p>`
      }
      <div class="policy-toolbar">
        ${button("policy-review-complete", fields.length ? "confirmTranslations" : "proceedToValidation", this.busy || working)}
        ${fields.length ? button("policy-fill-translations", "updateTranslations", this.busy || working) : ""}
      </div>
      ${
        fields.length
          ? `<div class="policy-table-wrap"><table id="policy-translations-map">
        <thead><tr><th scope="col">${text("sourceText")}</th>${POLICY_LOCALES.map((locale) => `<th scope="col">${text(`locale.${locale}`)}</th>`).join("")}</tr></thead>
        ${this.document.categories
          .map((category) => {
            const nameChange = changes.get(`category.${category.id}.name`);
            const rules = this.document.rules
              .filter((rule) => rule.categoryId === category.id)
              .map((rule) => ({
                rule,
                rows: [
                  `question.${rule.questionId}.prompt`,
                  ...["label", "button", "guidance", "agency"].map(
                    (field) => `rule.${rule.id}.${field}`,
                  ),
                ]
                  .map((key) => changes.get(key))
                  .filter(Boolean),
              }))
              .filter(({ rows }) => rows.length);
            if (!nameChange && !rules.length) return "";
            return `<tbody>
            <tr><th colspan="5" scope="rowgroup"><h3>${text("category")} · ${e(category.name || t("admin.policy.untitled"))}</h3></th></tr>
            ${nameChange ? row(nameChange) : ""}
            ${rules.map(({ rule, rows }) => `<tr><th colspan="5"><h4>${text("rule")} · ${e(rule.label || rule.id)}</h4></th></tr>${rows.map(row).join("")}`).join("")}
          </tbody>`;
          })
          .join("")}
      </table></div>`
          : ""
      }
    </section>`;
  }

  liveCategoryView(category, heading = "h2") {
    return `<dl>${["weighting", "definition", "includes", "excludes", "visualCues", "descriptionGuidance"].map((field) => `<dt>${text(field)}</dt><dd>${e(field === "weighting" ? t(`admin.policy.weight.${category.weighting}`) : category[field])}</dd>`).join("")}</dl>
      <${heading}>${text("severityGuidance")}</${heading}>
      <dl>${category.severityGuidance.map((value, index) => `<dt>${text(`level${index}`)}</dt><dd>${e(value)}</dd>`).join("")}</dl>
      <p>${text("aliases")} · ${e(category.aliases.join(", "))}</p>`;
  }
  missingTranslations(locale, fields) {
    return fields.filter(
      ([field, , , locales]) =>
        locales.includes(locale) &&
        !this.document.translations[locale]?.[field]?.trim(),
    ).length;
  }
  canValidate() {
    return (
      !this.busy &&
      !this.dirty &&
      this.savedChanges &&
      this.document.baseVersion === this.activeVersion &&
      this.reviewedRevision === this.revision &&
      !this.translationJob &&
      !this.suggestions.length
    );
  }
  canPublish() {
    return (
      this.activationAvailable &&
      this.canValidate() &&
      this.validatedRevision === this.revision &&
      Boolean(this.reason.trim())
    );
  }
  breadcrumbView(category, rule) {
    const { views, current } = this.navigation;
    if (views.length < 2) return "";
    const labels = views.map((view) => {
      if (view.kind === "categories") return text("title");
      if (view.kind === "rule")
        return e(rule?.label || rule?.id || t("admin.policy.editRule"));
      return e(category?.name || t("admin.policy.untitled"));
    });
    return `<nav class="policy-breadcrumb" aria-label="${text("navigation")}">
      <ol role="list">${labels
        .map((label, index) => {
          const isCurrent = views[index] === current;
          const separator = index ? '<span aria-hidden="true">›</span>' : "";
          const crumb =
            index === labels.length - 2
              ? `<button type="button" class="btn-plain" id="policy-back" ${this.busy ? "disabled" : ""}>${label}</button>`
              : `<span ${isCurrent ? 'aria-current="page"' : ""}>${label}</span>`;
          return `<li>${separator}${crumb}</li>`;
        })
        .join("")}</ol>
    </nav>`;
  }
  progressView() {
    return `<ol id="policy-progress" class="policy-progress" role="list" aria-label="${text("draftProgress")}">
      ${["edit", "translations", "validate", "publish"]
        .map(
          (stage) =>
            `<li><button type="button" data-policy-stage="${stage}" ${stage === this.stage ? 'aria-current="step"' : ""} ${this.canEnterStage(stage) ? "" : "disabled"}>${text(stage === "translations" ? "checkTranslationsStep" : stage)}</button></li>`,
        )
        .join("")}
    </ol>`;
  }
  workflowView() {
    if (this.mode === "live")
      return this.live.publishedAt
        ? `<p>${e(formatDateTime(this.live.publishedAt, { dateStyle: "medium", timeStyle: "short" }))} · ${e(this.live.reason ?? "")}</p>`
        : "";
    const stale = this.document.baseVersion !== this.activeVersion;
    return `${stale ? `<p>${text("baseChanged")}</p>${button("policy-reset-draft", "resetDraft", this.busy)}` : ""}`;
  }
  stageView() {
    if (this.stage === "translations") return this.translationReviewView();
    if (this.stage === "validate")
      return `<section class="subsection">
      <h2 id="policy-stage-title" tabindex="-1">${text("validateForPublishing")}</h2>
      ${this.reportView()}
      ${button("policy-validate", "validateForPublishing", !this.canValidate())}
      ${button("policy-get-ready", "getReadyToPublish", !this.canValidate() || this.validatedRevision !== this.revision)}
    </section>`;
    return `<section class="subsection">
      <h2 id="policy-stage-title" tabindex="-1">${text("publishRubric")}</h2>
      <p>${text("publishToAppHelp")}</p>
      <wa-textarea id="policy-reason" label="${text("reason")}" value="${e(this.reason)}" maxlength="1000" required></wa-textarea>
      ${button("policy-release", "publishToApp", !this.canPublish())}
    </section>`;
  }
  draftDialogs() {
    return [
      ["restore", "reload", "confirmRestoreDraft", "restoreDraft"],
      ["delete", "deleteDraft", "confirmDeleteDraft", "deleteDraft"],
      ["remove-rule", "retireRule", "confirmRemoveRule", "retireRule"],
    ]
      .map(
        ([action, title, description, confirm]) =>
          `<dialog id="policy-${action}-dialog" class="places-modal" aria-labelledby="policy-${action}-title" aria-describedby="policy-${action}-description">
      <form method="dialog" class="places-modal__card">
        <div class="places-modal__copy">
          <h2 class="places-modal__title" id="policy-${action}-title">${text(title)}</h2>
          <p class="places-modal__text" id="policy-${action}-description">${text(description)}</p>
        </div>
        <div class="places-modal__actions">
          <button class="btn-secondary" value="cancel" autofocus>${text("cancel")}</button>
          <button class="btn-danger" value="discard">${text(confirm)}</button>
        </div>
      </form>
    </dialog>`,
      )
      .join("");
  }
  rubricNavigation() {
    const views = [
      ["live", "liveNav"],
      ["draft", "draftNav"],
      ["releases", "releasesNav"],
    ];
    return `<nav class="policy-edit-tabs policy-rubric-nav" aria-label="${text("title")}">
      ${views.map(([view, key]) => `<button type="button" class="btn-secondary" data-policy-view="${view}" ${view === this.mode ? 'aria-current="page"' : ""} ${this.busy ? "disabled" : ""}>${text(key)}</button>`).join("")}
    </nav>`;
  }

  releaseName(summary) {
    return summary.versionNumber
      ? `v${summary.versionNumber}`
      : summary.releaseId;
  }

  canRestoreRelease({ id, summary }) {
    return (
      this.activationAvailable &&
      Boolean(
        id ? summary?.status === "published" : this.activePolicy?.releaseId,
      )
    );
  }

  historyView() {
    if (this.inspectedRelease)
      return this.releaseDetailView(this.inspectedRelease);
    return `<section class="subsection">
      ${
        this.releases.length
          ? `<ul id="policy-release-history" role="list" aria-label="${text("releaseHistory")}">${this.releases
              .map(
                (release) => `<li>
        <h2>${e(this.releaseName(release))}</h2>
        <p>${e(formatDateTime(release.createdAt, { dateStyle: "medium", timeStyle: "short" }))} · ${text(release.status === "active" ? "activeStatus" : release.status === "published" ? "publishedStatus" : "preparedStatus")}</p>
        <p>${e(release.reason)}</p>
        <button type="button" class="btn-secondary" data-inspect-release="${e(release.releaseId)}" aria-label="${text("inspectNamedRelease", { version: this.releaseName(release) })}" ${this.busy ? "disabled" : ""}>${text("viewRelease")}</button>
      </li>`,
              )
              .join("")}</ul>`
          : `<p>${text("noReleases")}</p>`
      }
      ${this.releaseCursor ? button("policy-load-older-releases", "loadOlderReleases", this.busy) : ""}
      <section class="policy-bundled-release">
        <h2>${text("bundledRubric")}</h2>
        ${this.activePolicy?.releaseId ? "" : `<p>${text("activeStatus")} · v${e(this.live.versionNumber)}</p>`}
        <button type="button" class="btn-secondary" data-inspect-release="" aria-label="${text("inspectNamedRelease", { version: t("admin.policy.bundledRubric") })}" ${this.busy ? "disabled" : ""}>${text("viewRelease")}</button>
      </section>
    </section>`;
  }

  releaseDetailView(release) {
    const { id, summary, snapshot } = release;
    const document = snapshot.document;
    const name = id
      ? this.releaseName({
          ...summary,
          versionNumber: snapshot.versionNumber ?? summary.versionNumber,
        })
      : `${t("admin.policy.bundledRubric")} · v${snapshot.versionNumber}`;
    const canRestore = this.canRestoreRelease(release);
    const draftWarning =
      this.sharedDraft &&
      stablePolicyJson(this.sharedDraft.document) !==
        stablePolicyJson(this.live.document);
    return `<section class="subsection">
      ${button("policy-release-list", "backToReleases", this.busy)}
      <h2 id="policy-release-detail-title" tabindex="-1">${e(name)}</h2>
      ${summary ? `<p>${e(formatDateTime(summary.createdAt, { dateStyle: "medium", timeStyle: "short" }))}</p><p>${e(summary.reason)}</p>` : `<p>${text("bundledRubricHelp")}</p>`}
      ${canRestore ? `<button id="policy-make-live" class="btn-primary" type="button" data-activation="rollback" ${this.busy ? "disabled" : ""}>${text("makeVersionLive")}</button>` : ""}
      ${id ? `<button class="btn-secondary" type="button" data-download="${e(id)}" ${this.busy ? "disabled" : ""}>${text("download")}</button>` : ""}
      ${
        document
          ? `<h3>${text("category")}</h3>${document.categories
              .map(
                (
                  category,
                ) => `<details><summary>${e(category.name)}</summary>${this.liveCategoryView(category, "h4")}
        <h4>${text("rules")}</h4><ul>${document.rules
          .filter((rule) => rule.categoryId === category.id)
          .map(
            (rule) =>
              `<li><strong>${e(rule.label)}</strong><p>${e(rule.guidance)}</p></li>`,
          )
          .join("")}</ul></details>`,
              )
              .join("")}`
          : ""
      }
      ${
        canRestore
          ? `<dialog id="policy-rollback-dialog" class="places-modal" aria-labelledby="policy-rollback-title" aria-describedby="policy-rollback-description">
        <form method="dialog" class="places-modal__card">
          <div class="places-modal__copy">
            <h2 class="places-modal__title" id="policy-rollback-title">${text("confirmMakeVersionLive", { version: name })}</h2>
            <p class="places-modal__text" id="policy-rollback-description">${text("restoreReleaseHelp")}${draftWarning ? ` ${text("restoreReleaseDraftWarning")}` : ""}</p>
          </div>
          <div class="places-modal__actions">
            <button class="btn-secondary" value="cancel" autofocus>${text("cancel")}</button>
            <button class="btn-primary" value="discard">${text("makeVersionLive")}</button>
          </div>
        </form>
      </dialog>`
          : ""
      }
    </section>`;
  }
  categoryView() {
    const i = this.document.categories.findIndex(
        (c) => c.id === this.categoryId,
      ),
      c = this.document.categories[i];
    if (!c) return "";
    const p = `categories/${i}`;
    return `<h2 id="policy-category-title" tabindex="-1">${text("recognition")}</h2>
      ${input(`${p}/name`, "name", c.name)}${select(
        `${p}/weighting`,
        "weighting",
        c.weighting,
        ["Low", "Moderate", "High"].map((v) => [
          v,
          t(`admin.policy.weight.${v}`),
        ]),
      )}
      ${["definition", "includes", "excludes", "visualCues", "descriptionGuidance"].map((field) => area(`${p}/${field}`, field, c[field])).join("")}
      <h3>${text("severityGuidance")}</h3><p>${text("zeroHelp")}</p>${c.severityGuidance.map((value, n) => area(`${p}/severityGuidance/${n}`, `level${n}`, value)).join("")}
      ${area(`${p}/aliases`, "aliases", c.aliases.join("\n"))}
      <details><summary>${text("retireCategory")}</summary><p>${text("retireHelp")}</p>${button("policy-remove-category", "removeCategory", this.busy)}</details><details><summary>${text("translations")}</summary>${this.translationsView()}</details>`;
  }
  agencyPresets() {
    return [
      ...new Set(
        (this.referenceRules ?? [])
          .filter((rule) => rule.agency?.trim())
          .map((rule) => JSON.stringify([rule.agency, rule.phone ?? ""])),
      ),
    ].map((preset) => JSON.parse(preset));
  }
  rulesView() {
    const d = this.document;
    if (!this.categoryId) return "";
    const rules = d.rules.filter((r) => r.categoryId === this.categoryId);
    const i = d.rules.findIndex((r) => r.id === this.ruleId),
      r = d.rules[i];
    const p = `rules/${i}`;
    const agencyPresets = this.agencyPresets();
    const selectedAgencyPreset = agencyPresets.findIndex(
      ([agency, phone]) => agency === r?.agency && phone === r?.phone,
    );
    return `      ${
      r
        ? `<p class="policy-reference">${e(this.ruleNumberLabel(r.id, rules))} · ${text("reference", { id: r.id })}</p><div id="policy-rule-conflicts" class="policy-rule-conflict" role="status">${e(this.ruleConflictMessage(r))}</div><div class="policy-form-grid">
      <p class="policy-severity-help">${text("severityRangeHelp")}</p>
      ${input(`${p}/severityMin`, "severityMin", r.severityMin, "number")}${input(`${p}/severityMax`, "severityMax", r.severityMax, "number")}
      ${check(`${p}/schedule/always`, "allHours", r.schedule.always)}
      ${r.schedule.always ? "" : `${input(`${p}/schedule/start`, "start", clock(r.schedule.start), "time")}${input(`${p}/schedule/end`, "end", clock(r.schedule.end), "time")}<fieldset><legend>${text("days")}</legend>${[0, 1, 2, 3, 4, 5, 6].map((day) => `<wa-checkbox data-day="${day + 1}" ${r.schedule.days.includes(day) ? "checked" : ""}>${text(`day${day}`)}</wa-checkbox>`).join("")}</fieldset><p>${text("timeHelp")}</p>`}
      ${select(`${p}/questionId`, "question", r.questionId, [["", t("admin.policy.noQuestion")], ...d.questions.map((q) => [q.id, q.prompt || t("admin.policy.untitledQuestion")])])}${button("policy-add-question", "newQuestion", this.busy)}
      ${
        r.questionId
          ? `${area(`questions/${d.questions.findIndex((q) => q.id === r.questionId)}/prompt`, "prompt", d.questions.find((q) => q.id === r.questionId)?.prompt ?? "")}${select(
              `${p}/answer`,
              "answer",
              String(r.answer),
              [
                ["true", t("common.yes")],
                ["false", t("common.no")],
              ],
            )}<p>${text("answerHelp")}</p>`
          : ""
      }
      ${select(
        `${p}/actionType`,
        "actionType",
        r.actionType,
        ["site", "phone", "ticket"].map((v) => [
          v,
          t(`admin.policy.action.${v}`),
        ]),
      )}
      ${area(`${p}/label`, "label", r.label)}${area(`${p}/button`, "button", r.button)}${area(`${p}/guidance`, "guidance", r.guidance)}
      ${r.actionType === "phone" ? input(`${p}/phone`, "phone", r.phone, "tel") : ""}
      <wa-select id="policy-routing-preset" label="${text("routingPreset")}" value=""><wa-option value="">${text("choosePreset")}</wa-option>${[
        ...new Set([
          ...(this.referenceRules ?? []).map((rule) => rule.routing),
          "Run bulky item analysis",
          "Run graffiti analysis",
        ]),
      ]
        .filter(Boolean)
        .map(
          (route) => `<wa-option value="${e(route)}">${e(route)}</wa-option>`,
        )
        .join("")}</wa-select>${input(`${p}/routing`, "routing", r.routing)}
      <wa-select id="policy-agency-preset" label="${text("agencyPreset")}" placeholder="${text("choosePreset")}" value="${selectedAgencyPreset < 0 ? "" : selectedAgencyPreset}">${agencyPresets
        .map(
          ([agency, phone], index) =>
            `<wa-option value="${index}">${e(agency)} ${e(phone)}</wa-option>`,
        )
        .join("")}</wa-select>${input(`${p}/agency`, "agency", r.agency)}
      ${check(`${p}/inProgress`, "inProgress", r.inProgress)}${input(`${p}/responseHours`, "deadline", r.responseHours, "number")}
      </div><section class="policy-task-preview"><h3>${text("taskPreview")}</h3><p data-task-preview="label">${e(r.label)}</p><p data-task-preview="guidance">${e(r.guidance)}</p><span class="policy-button-preview" data-task-preview="button">${e(r.button)}</span><p><span data-task-preview="agency">${e(r.agency)}</span> <span data-task-preview="phone">${e(r.phone)}</span></p></section>`
        : ""
    }
      <details><summary>${text("translations")}</summary>${this.translationsView()}</details>`;
  }
  translationsView() {
    const fields = policyTranslationFields(
      this.document,
      this.ruleId ? "" : this.categoryId,
      this.ruleId,
    );
    return `<div id="policy-inline-suggestions">${this.inlineSuggestions(fields)}</div>${fields
      .map(
        ([key, source]) =>
          `<fieldset data-translation-field="${e(key)}"><legend>${e(source || key)}</legend>${POLICY_LOCALES.map((locale) => `<wa-textarea label="${text(`locale.${locale}`)}" data-translation="${e(key)}" data-locale="${locale}" value="${e(this.document.translations[locale]?.[key] ?? "")}"></wa-textarea>`).join("")}</fieldset>`,
      )
      .join("")}`;
  }
  inlineSuggestions(fields) {
    const current = new Map(fields);
    const suggestions = this.suggestions.filter(
      ({ fields, source, locale, value }) =>
        value.trim() &&
        fields.some(
          (key) =>
            current.get(key) === source &&
            !this.document.translations[locale]?.[key]?.trim(),
        ),
    );
    const status = this.translationJob
      ? text("translationGenerating")
      : suggestions.length
        ? text("translationSuggestionsReady")
        : "";
    return `<p role="status">${status}</p>${
      suggestions.length
        ? `
      <ul>${suggestions
        .map(
          ({ source, locale, value }) =>
            `<li>${e(source)} · ${text(`locale.${locale}`)} — <span lang="${e(locale)}">${e(value)}</span></li>`,
        )
        .join("")}</ul>
      ${button("policy-review-suggestions", "translationReview", this.busy)}
    `
        : ""
    }`;
  }

  updateInlineSuggestions() {
    const panel = this.querySelector("#policy-inline-suggestions");
    if (!panel) return;
    panel.innerHTML = this.inlineSuggestions(
      policyTranslationFields(
        this.document,
        this.ruleId ? "" : this.categoryId,
        this.ruleId,
      ),
    );
  }

  scenarioInstant() {
    const instants = localDateTimeInstants(this.scenario.reportedAt);
    return instants.length === 1
      ? instants[0]
      : instants.find((instant) => instant === this.scenarioOccurrence);
  }
  scenarioTimeOptions() {
    if (!this.scenario.reportedAt) return "";
    const instants = localDateTimeInstants(this.scenario.reportedAt);
    if (!instants.length)
      return `<p class="error">${text("scenarioTimeInvalid")}</p>`;
    if (instants.length === 1) return "";
    return `<label for="scenario-occurrence">${text("scenarioTimeRepeated")}</label>
      <select id="scenario-occurrence">
        <option value="">${text("scenarioTimeChoose")}</option>
        ${instants.map((instant, index) => `<option value="${e(instant)}" ${instant === this.scenarioOccurrence ? "selected" : ""}>${text(index ? "scenarioTimeSecond" : "scenarioTimeFirst")}</option>`).join("")}
      </select>`;
  }
  scenarioView() {
    const questions = this.document.questions.filter((q) =>
      this.document.rules.some(
        (r) => r.categoryId === this.categoryId && r.questionId === q.id,
      ),
    );
    return `<section class="subsection policy-scenario"><h2>${text("scenario")}</h2><p>${text("scenarioHelp")}</p>
      <div class="policy-form-grid"><wa-input id="scenario-severity" type="number" min="0" max="5" label="${text("severity")}" value="${this.scenario.severity}"></wa-input><wa-input id="scenario-time" type="datetime-local" required label="${text("reportedAt")}" value="${e(this.scenario.reportedAt)}" aria-describedby="scenario-time-options"></wa-input>
      <div id="scenario-time-options" aria-live="polite">${this.scenarioTimeOptions()}</div>
      ${questions.map((q) => `<wa-select label="${e(q.prompt)}" data-question="${e(q.id)}" value="${Object.hasOwn(this.scenario.answers, q.id) ? String(this.scenario.answers[q.id]) : "unanswered"}"><wa-option value="unanswered">${text("unanswered")}</wa-option><wa-option value="true">${e(t("common.yes"))}</wa-option><wa-option value="false">${e(t("common.no"))}</wa-option></wa-select>`).join("")}</div>
      ${button("policy-preview", "test", this.busy || !this.categoryId || !this.scenarioInstant())}
      ${this.preview ? `<div id="policy-scenario-result" role="status" class="policy-task-preview"><h3>${text(`result.${this.preview.kind.replaceAll("_", "-")}`)}</h3>${this.preview.kind === "needs_answer" ? `<p>${e(this.preview.question.prompt)}</p>` : this.preview.kind === "outcome" ? `<p>${e(this.preview.rule.ruleId)}: ${e(this.preview.outcome.label)}</p><p>${e(this.preview.outcome.guidance)}</p>` : ""}${this.previousPreview ? `<h3>${text("previousOutcome")}</h3><p>${e(this.previousPreview.outcome?.label ?? this.previousPreview.question?.prompt ?? t("admin.policy.noOutcome"))}</p>` : ""}</div>` : ""}</section>`;
  }
  reviewView() {
    if (!this.report.diff) return "";
    const diff = this.report.diff;
    const value = (v) =>
      e(
        v === null || v === undefined
          ? "—"
          : typeof v === "object"
            ? JSON.stringify(v, null, 2)
            : String(v),
      );
    const rows = [
      ...(this.report.categoryChanges ?? []).map((c) => ({
        name: c.category,
        field: t(`admin.policy.${c.field}`),
        before: c.before,
        after: c.after,
      })),
      ...diff.changedRules.flatMap((r) =>
        r.changes.map((c) => ({
          name: r.ruleId,
          field: t(`admin.policy.change.${c.path}`),
          before: c.before,
          after: c.after,
        })),
      ),
    ];
    return `<details ${this.comparing ? "open" : ""}><summary>${text("reviewChanges")}</summary><p>${text("diff", { added: diff.addedRules.length, removed: diff.removedRules.length, changed: diff.changedRules.length })}</p>
      <p>${text("addedRules")}: ${e(diff.addedRules.join(", ") || "—")}</p><p>${text("removedRules")}: ${e(diff.removedRules.join(", ") || "—")}</p>
      <p>${text("removedCategories")}: ${e((this.report.removedCategories ?? []).join(", ") || "—")}</p>
      ${this.report.translationChanges ? `<p>${text("translations")} · ${POLICY_LOCALES.map((locale) => `${text(`locale.${locale}`)}: ${e(this.report.translationChanges[locale])}`).join(", ")}</p>` : ""}
      <table><thead><tr><th>${text("field")}</th><th>${text("before")}</th><th>${text("after")}</th></tr></thead><tbody>${rows.map((row) => `<tr><th>${e(row.name)}: ${e(row.field)}</th><td>${value(row.before)}</td><td>${value(row.after)}</td></tr>`).join("")}</tbody></table></details>`;
  }
  coverageView() {
    const category = this.document.categories.find(
      (c) => c.id === this.categoryId,
    );
    const scenarios = (this.report.coverage ?? []).filter(
      (s) => s.category === category?.name,
    );
    return `<details><summary>${text("coverage")}</summary><p>${text("coverageHelp")}</p>${this.report.coverageTruncated ? `<p>${text("coverageTruncated")}</p>` : ""}
    <table><thead><tr><th>${text("scenario")}</th><th>${text("rule")}</th></tr></thead><tbody>${scenarios
      .map(
        (s) =>
          `<tr><td>${text("example", {
            severity: s.severity,
            day: t(`admin.policy.day${s.day}`),
            time: clock(s.minute),
            answers: Object.entries(s.answers)
              .map(
                ([key, value]) =>
                  `${this.document.questions.find((q) => q.id === key)?.prompt ?? key}: ${t(value ? "common.yes" : "common.no")}`,
              )
              .join(", "),
          })}</td><td>${s.ruleId ? e(s.ruleId) : text("noOutcome")}</td></tr>`,
      )
      .join("")}</tbody></table></details>`;
  }
  reportView() {
    if (!this.report) return "";
    return `<section id="policy-validation" class="subsection" aria-live="polite"><h2 id="policy-validation-title" tabindex="-1">${text(this.report.valid ? "valid" : "problems")}</h2>
      <ul>${this.report.issues
        .map((issue) => {
          const rule = this.document.rules.find(
            (r) =>
              `rules.${r.id}` === issue.path ||
              issue.path.startsWith(`rules.${r.id}.`),
          );
          const category = this.document.categories.find(
            (c) =>
              c.id === issue.categoryId ||
              issue.path === `categories.${c.id}` ||
              issue.path.startsWith(`categories.${c.id}.`) ||
              c.id === rule?.categoryId,
          );
          if (issue.code === "releaseTooLarge")
            return `<li>${text("issue.releaseTooLarge")}</li>`;
          const rules = this.document.rules.filter(
            (entry) => entry.categoryId === category?.id,
          );
          const message =
            issue.code === "overlap"
              ? `${category ? `${e(category.name)} · ` : ""}${text(
                  "issue.overlap",
                  {
                    first: this.ruleNumberLabel(
                      issue.ruleId ?? rule?.id ?? issue.path,
                      rules,
                    ),
                    second: (issue.relatedRuleIds ?? [])
                      .map((id) => this.ruleNumberLabel(id, rules))
                      .join(", "),
                  },
                )}`
              : `${text(`issue.${issue.code}`)} — ${e(rule?.label || category?.name || issue.path)}`;
          return `<li>${message}${
            issue.scenario
              ? `<p>${text("example", {
                  severity: issue.scenario.severity,
                  day: t(`admin.policy.day${issue.scenario.day}`),
                  time: clock(issue.scenario.minute),
                  answers: Object.entries(issue.scenario.answers)
                    .map(
                      ([key, value]) =>
                        `${this.document.questions.find((q) => q.id === key)?.prompt ?? key}: ${t(value ? "common.yes" : "common.no")}`,
                    )
                    .join(", "),
                })}</p>`
              : ""
          }${category ? `<button type="button" class="btn-secondary" data-issue-category="${e(category.id)}" data-issue-rule="${e(rule?.id ?? "")}">${text("edit")}</button>` : ""}</li>`;
        })
        .join("")}</ul>
      ${
        Object.keys(this.report.witnesses).length
          ? `<details><summary>${text("workingExamples")}</summary><table><thead><tr><th>${text("rule")}</th><th>${text("scenario")}</th></tr></thead><tbody>${Object.entries(
              this.report.witnesses,
            )
              .map(
                ([id, s]) =>
                  `<tr><td>${e(id)}</td><td>${text("example", {
                    severity: s.severity,
                    day: t(`admin.policy.day${s.day}`),
                    time: clock(s.minute),
                    answers: Object.entries(s.answers)
                      .map(
                        ([key, value]) =>
                          `${this.document.questions.find((q) => q.id === key)?.prompt ?? key}: ${t(value ? "common.yes" : "common.no")}`,
                      )
                      .join(", "),
                  })}</td></tr>`,
              )
              .join("")}</tbody></table></details>`
          : ""
      }
      ${this.reviewView()}${this.coverageView()}</section>`;
  }
}

function download(name, contents) {
  const url = URL.createObjectURL(
    new Blob([contents], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
customElements.define("policy-editor", PolicyEditor);
