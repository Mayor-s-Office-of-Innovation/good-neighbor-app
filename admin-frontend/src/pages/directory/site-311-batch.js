import { notifyAdmin } from "../../action-feedback.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "../../dom.js";

import {
  stage311,
  match311Sites,
  save311Batch,
  review311Draft,
} from "./site-311-batch-state.js";
export { create311Batch } from "./site-311-batch-state.js";

export function batch311Button() {
  return `<button type="button" class="btn-secondary" aria-haspopup="dialog" data-open-311-list>${escapeHtml(t("admin.batch311.fromList"))}</button>`;
}

export function batch311Header() {
  return `<div class="site-311-help">
    <button class="btn-icon site-311-help__button" type="button" popovertarget="site-311-hint" aria-label="${escapeHtml(t("admin.batch311.helpLabel"))}">
      <wa-icon name="circle-info" aria-hidden="true"></wa-icon>
    </button>
    <p id="site-311-hint" class="site-311-help__hint" popover>${escapeHtml(t("admin.batch311.hint"))}</p>
  </div>
  <div id="site-311-batch"></div>`;
}

export function batch311Dialog() {
  return `<dialog class="places-modal" data-311-list aria-labelledby="site-311-list-title">
    <div class="places-modal__card">
      <h2 class="places-modal__title" id="site-311-list-title">${escapeHtml(t("admin.batch311.fromList"))}</h2>
      <div class="form-grid">
        <wa-textarea data-311-input autofocus label="${escapeHtml(t("admin.batch311.listLabel"))}" maxlength="20000"></wa-textarea>
        <wa-select data-311-mode label="${escapeHtml(t("admin.batch311.mode"))}" value="simulated">
          <wa-option value="simulated">${escapeHtml(t("admin.sites.deliberate311.simulated"))}</wa-option>
          <wa-option value="live">${escapeHtml(t("admin.batch311.live"))}</wa-option>
        </wa-select>
        <div data-311-preview role="status"></div>
      </div>
      <div class="places-modal__actions">
        <button type="button" class="btn-secondary" data-preview-311>${escapeHtml(t("admin.batch311.preview"))}</button>
        <button type="button" class="btn-outline" data-close-311-list>${escapeHtml(t("common.cancel"))}</button>
      </div>
    </div>
  </dialog>`;
}

export function batch311Checkbox(state, site) {
  if (state.capabilities.createEntities !== true) return "";
  const batch = state.site311Batch;
  const enabled =
    batch?.drafts.get(site.siteId)?.enabled ??
    site.deliberate311ProductionEnabled !== false;
  return `<wa-checkbox data-site-311="${escapeHtml(site.siteId)}" ${enabled ? "checked" : ""} ${batch?.saving ? "disabled" : ""} aria-label="${escapeHtml(t("admin.batch311.siteLabel", { name: site.name || site.siteId }))}">${escapeHtml(t("admin.batch311.label"))}</wa-checkbox>`;
}

/**
 * @param {ParentNode} root
 * @param {any} state
 */
export function sync311Batch(root, state) {
  const header = root.querySelector("#site-311-batch");
  if (!header || state.capabilities.createEntities !== true) return;
  const batch = state.site311Batch;
  const sync = () => {
    if (!header.isConnected) return;
    const drafts = [...batch.drafts.values()];
    header.innerHTML = `<div role="status">${batch.saved ? escapeHtml(t(batch.saved === 1 ? "admin.batch311.savedOne" : "admin.batch311.saved", { count: batch.saved })) : ""}</div>
      ${
        drafts.length
          ? `<div class="site-311-banner"><p role="status">${escapeHtml(t("admin.batch311.unsaved", { count: drafts.length }))}</p>
      <div class="row"><button type="button" class="btn-primary" data-save-311 ${batch.saving || drafts.every((d) => d.error === "review") ? "disabled" : ""}>${escapeHtml(t(batch.saving ? "siteAdmin.edit.saving" : "admin.batch311.save"))}</button>
      <button type="button" class="btn-outline" data-discard-311 ${batch.saving ? "disabled" : ""}>${escapeHtml(t("common.discardChanges"))}</button></div>
      ${drafts
        .filter((d) => d.error)
        .map(
          (draft) =>
            `<p class="error">${escapeHtml(t(draft.error === "review" ? "admin.batch311.conflict" : "admin.batch311.failed", { name: draft.name, current: t(draft.latest?.deliberate311ProductionEnabled === false ? "admin.sites.deliberate311.simulated" : "admin.sites.deliberate311.production"), desired: t(draft.enabled ? "admin.sites.deliberate311.production" : "admin.sites.deliberate311.simulated") }))} ${draft.error === "review" ? `<button type="button" class="btn-outline" data-review-311="${escapeHtml(draft.siteId)}" ${batch.saving ? "disabled" : ""}>${escapeHtml(t("admin.batch311.review"))}</button>` : ""}</p>`,
        )
        .join("")}</div>`
          : ""
      }`;
    root.querySelectorAll("[data-site-311]").forEach((checkbox) => {
      const site = state.sites.find(
        (s) => s.siteId === checkbox.getAttribute("data-site-311"),
      );
      checkbox.disabled = batch.saving;
      if (site)
        checkbox.checked =
          batch.drafts.get(site.siteId)?.enabled ??
          site.deliberate311ProductionEnabled !== false;
    });
  };
  batch.refresh = sync;
  sync();
}

/** @param {ParentNode} root */
export function reset311Preview(root) {
  const preview = root.querySelector("[data-311-preview]");
  const button = root.querySelector("[data-preview-311]");
  preview.replaceChildren();
  delete preview.dataset.signature;
  set311PreviewAction(button, false);
}

/** @param {Element} button @param {boolean} confirming */
function set311PreviewAction(button, confirming) {
  button.classList.toggle("btn-danger", confirming);
  button.classList.toggle("btn-secondary", !confirming);
  button.textContent = t(
    confirming ? "admin.batch311.confirmMatches" : "admin.batch311.preview",
  );
}

/**
 * @param {ParentNode} root
 * @param {any} state
 * @param {any} api
 * @param {import("../../admin-catalog.js").AdminCatalog} catalog
 * @param {Element} target
 */
export async function click311Batch(root, state, api, catalog, target) {
  const batch = state.site311Batch;
  const header = root.querySelector("#site-311-batch");
  if (!header || batch.saving) return;
  const panel = root.querySelector("[data-311-list]");
  if (target.hasAttribute("data-open-311-list")) {
    panel.querySelector("[data-311-input]").value = "";
    panel.querySelector("[data-311-mode]").value = "simulated";
    reset311Preview(panel);
    panel.showModal();
    return;
  }
  if (target.hasAttribute("data-close-311-list")) {
    panel.close();
    return;
  }
  if (target.hasAttribute("data-preview-311")) {
    const input = panel.querySelector("[data-311-input]");
    const mode = panel.querySelector("[data-311-mode]");
    const preview = panel.querySelector("[data-311-preview]");
    const enabled = mode.value === "live";
    const { sites, unmatched, ambiguous } = match311Sites(
      state.sites,
      input.value,
    );
    const signature = JSON.stringify([
      input.value,
      mode.value,
      sites.map((site) => [site.siteId, site.updatedAt]),
      unmatched,
      ambiguous,
    ]);
    if (sites.length && preview.dataset.signature === signature) {
      for (const site of sites) stage311(batch, site, enabled);
      batch.refresh?.();
      panel.close();
      (
        header.querySelector("[data-save-311]") ??
        root.querySelector("[data-open-311-list]")
      )?.focus();
      return;
    }
    preview.dataset.signature = sites.length ? signature : "";
    const modeLabel = (live) =>
      t(live ? "admin.batch311.live" : "admin.sites.deliberate311.simulated");
    const issues = [
      ...unmatched.map((entry) => t("admin.batch311.noMatch", { entry })),
      ...ambiguous.map((entry) => t("admin.batch311.ambiguous", { entry })),
    ];
    const summary = sites.length
      ? t(
          enabled
            ? "admin.batch311.previewEnabled"
            : "admin.batch311.previewDisabled",
          { count: sites.length },
        )
      : t("admin.batch311.previewNone");
    preview.innerHTML = `<p>${escapeHtml(summary)}</p>
      ${sites.length || issues.length ? `<ul>${sites.map((site) => `<li>${escapeHtml([site.name || site.siteName || site.siteId, site.address, modeLabel(site.deliberate311ProductionEnabled !== false)].filter(Boolean).join(" · "))}</li>`).join("")}${issues.map((issue) => `<li>${escapeHtml(issue)}</li>`).join("")}</ul>` : ""}
      ${sites.length && issues.length ? `<p>${escapeHtml(t("admin.batch311.onlyMatches"))}</p>` : ""}`;
    set311PreviewAction(target, sites.length > 0);
    return;
  }
  if (target.hasAttribute("data-discard-311")) {
    batch.drafts.clear();
    batch.saved = 0;
    batch.refresh?.();
    root.querySelector("[data-site-311]")?.focus();
  } else if (target.hasAttribute("data-review-311")) {
    review311Draft(batch, target.getAttribute("data-review-311"));
    batch.refresh?.();
    header.querySelector("[data-save-311]")?.focus();
  } else if (target.hasAttribute("data-save-311")) {
    if (batch.saving) return;
    await save311Batch(
      batch,
      api,
      (site) => catalog.updateSite(site.siteId, site),
      () => batch.refresh?.(),
    );
    if (batch.saved)
      notifyAdmin(
        batch.saved === 1 ? "admin.batch311.savedOne" : "admin.batch311.saved",
        "success",
        { count: batch.saved },
      );
    header
      .querySelector("[data-save-311]:not([disabled]), [data-review-311]")
      ?.focus();
    if (!batch.drafts.size) root.querySelector("[data-site-311]")?.focus();
  }
}

/**
 * @param {any} state
 * @param {Element & { checked: boolean }} checkbox
 */
export function change311Batch(state, checkbox) {
  const site = state.sites.find(
    (s) => s.siteId === checkbox.getAttribute("data-site-311"),
  );
  if (site) stage311(state.site311Batch, site, checkbox.checked);
  state.site311Batch.refresh?.();
}
