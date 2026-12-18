import "@awesome.me/webawesome/dist/components/tooltip/tooltip.js";
import {
  activeSiteTerms,
  lastDay,
  originalEnd,
  shiftDay,
  todayPacific,
} from "./requirement-schedule.js";
import { blockers, readyRecipient } from "./corrections.js";
// HTML for the Site compliance tab. siteSectionView in record.templates.js
// draws it when the Compliance tab is open.
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml, formatTimestamp } from "../../dom.js";

/**
 * @typedef {import("../../admin-types.js").AdminState} AdminState
 */

/** @param {AdminState} state */
export function siteTermsView(state) {
  const terms = [...state.siteTerms].sort((a, b) =>
    String(b.effectiveStart).localeCompare(String(a.effectiveStart)),
  );
  const active = activeSiteTerms(terms);
  const history = terms.filter(
    (term) =>
      term !== active &&
      term.status !== "cancelled" &&
      term.effectiveStart <= todayPacific(),
  );
  return `<section class="subsection" aria-labelledby="terms-title">
    <details data-site-terms ${state.expandedTermsSiteId === state.site.siteId ? "open" : ""}>
      <summary><h2 id="terms-title">${escapeHtml(t("admin.compliance.pastPeriods"))}</h2></summary>
      ${termsHistory(history, { past: true, actions: reuseAction })}
    </details>
  </section>`;
}

function emailsForReview(state, letter) {
  return (
    letter &&
    (state.letterEmailHistory ?? []).some(
      (row) => row.letter?.termsVersionId === letter.termsVersionId,
    )
  );
}
export function siteLettersView(state) {
  const site = state.site;
  const current = site?.complianceLetters?.current;
  const upcoming = site?.complianceLetters?.upcoming;
  const pending = site?.letterState === "draft_pending";
  const review = upcoming ?? (current?.reviewRequired ? current : null);
  const sent = emailsForReview(state, review);

  const past = site?.complianceLetters?.past || [];
  const emails = [...(state.letterEmailHistory || [])].sort(
    (a, b) => a.number - b.number,
  );
  return `<section class="subsection" aria-labelledby="letters-title"><details data-site-letters ${state.expandedLettersSiteId === site.siteId ? "open" : ""}>
    <summary><h2 id="letters-title">${escapeHtml(t("admin.letters.title"))}</h2></summary>
    ${pending && current ? `<p role="status">${escapeHtml(t("admin.compliance.pendingReview"))}</p>` : ""}
    ${review?.url && !pending ? `<div class="compliance-letter-preview"><a href="${escapeHtml(review.url)}" target="_blank" rel="noopener">${escapeHtml(t("admin.compliance.reviewLink"))}</a><button type="button" class="btn-secondary" data-resend-letter data-letter-version="${escapeHtml(review.termsVersionId)}">${escapeHtml(t(sent ? "admin.letters.resend" : "admin.compliance.send"))}</button></div>` : ""}
    ${review && (!current || current === review) ? "" : current ? `<div class="compliance-letter-preview">${current.previewUrl && current.url ? `<a class="compliance-letter-preview__thumbnail" href="${escapeHtml(current.url)}" target="_blank" rel="noopener" aria-label="Open ${escapeHtml(current.fileName || "the current perimeter check letter")}"><img src="${escapeHtml(current.previewUrl)}" alt="" loading="lazy" /></a>` : ""}<p>Current letter: ${current.url ? `<a href="${escapeHtml(current.url)}" target="_blank" rel="noopener">${escapeHtml(current.fileName || "Open PDF")}</a>` : escapeHtml(current.fileName || current.status || "Generating")}</p>${current.termsVersionId && !upcoming && !pending ? `<button type="button" class="btn-secondary" data-resend-letter>${escapeHtml(t("admin.letters.resend"))}</button>` : ""}</div>` : `<p class="${state.site?.letterState === "draft_pending" ? "" : "empty-state"}">${state.site?.letterState === "draft_pending" ? "The letter is being generated." : "No letter has been generated yet"}</p>`}
    <h3>Past letters</h3>
    ${past.length ? `<ul>${past.map((letter) => `<li>${letter.url ? `<a href="${escapeHtml(letter.url)}" target="_blank" rel="noopener">${escapeHtml(letter.fileName || letter.createdAt || "Previous letter")}</a>` : escapeHtml(letter.fileName || letter.createdAt || "Previous letter")}</li>`).join("")}</ul>` : '<p class="empty-state">No past letters.</p>'}
    <h3>${escapeHtml(t("admin.letters.emailHistory"))}</h3>
    ${state.letterEmailUncertain ? `<p class="error" role="alert">${escapeHtml(t("admin.letters.deliveryUncertain"))}</p>` : ""}
    ${
      emails.length
        ? complianceTable(
            [
              "#",
              t("admin.letters.letterLink"),
              t("admin.letters.sentTo"),
              t("admin.letters.dateSent"),
            ],
            emails.map((email) => [
              escapeHtml(email.number),
              `<a href="${escapeHtml(email.letter.url)}" target="_blank" rel="noopener">${escapeHtml(email.letter.fileName)}</a>`,
              (email.recipients || [])
                .map((address) => escapeHtml(address))
                .join("<br>") || "—",
              escapeHtml(formatTimestamp(email.sentAt)) +
                (email.provider === "local-preview"
                  ? ` (${escapeHtml(t("admin.letters.localPreview"))})`
                  : ""),
            ]),
          )
        : `<p class="empty-state">${escapeHtml(t("admin.letters.noEmails"))}</p>`
    }
    ${state.letterHistoryCursor ? `<button class="btn-secondary" id="more-letter-history" type="button">${escapeHtml(t("admin.status.loadMore"))}</button>` : ""}
  </details></section>`;
}

/**
 * @param {string} id
 * @param {string} icon
 * @param {string} label
 * @param {string} attributes
 */
function requirementAction(id, icon, label, attributes) {
  const text = escapeHtml(label);
  return `<button id="${id}" type="button" class="btn-icon" ${attributes} aria-label="${text}" aria-haspopup="dialog"><wa-icon name="${icon}" aria-hidden="true"></wa-icon></button><wa-tooltip for="${id}" trigger="hover focus">${text}</wa-tooltip>`;
}

/**
 * @param {any} term
 * @param {number} index
 */
function reuseAction(term, index) {
  return requirementAction(
    `reuse-requirement-${index}`,
    "copy",
    t("admin.compliance.reuseLabel"),
    `data-reuse-terms="${escapeHtml(term.termsVersionId || term.sk || term.effectiveStart)}"`,
  );
}

/** @param {string} blocked */
function currentActions(blocked) {
  return (
    requirementAction(
      "change-requirement",
      "pen-to-square",
      t("admin.compliance.change"),
      `data-change-checks ${blocked}`,
    ) +
    requirementAction(
      "end-requirement",
      "circle-stop",
      t("admin.compliance.endRequirement"),
      "data-end-checks",
    )
  );
}

/** @param {any} term */
function cancelAction(term) {
  return requirementAction(
    "cancel-requirement-change",
    "circle-xmark",
    t("admin.compliance.cancelChange"),
    `data-cancel-pending-change="${escapeHtml(term.termsVersionId)}"`,
  );
}

/**
 * @param {any[]} terms
 * @param {{past?:boolean,upcoming?:boolean,actions?:(term:any,index:number)=>string}} options
 */
function termsHistory(terms, { past = false, upcoming = false, actions }) {
  if (!terms.length)
    return `<p class="empty-state">${escapeHtml(t("admin.compliance.noPastPeriods"))}</p>`;
  return complianceTable(
    [
      t(upcoming ? "admin.compliance.starts" : "admin.compliance.started"),
      t(past ? "admin.compliance.ended" : "admin.compliance.ends"),
      t("admin.compliance.reasonsGiven"),
      t("siteAdmin.compliance.enhancedMonitoring"),
      t("admin.compliance.checksDaily"),
      t("admin.compliance.created"),
      ...(actions ? [t("admin.status.actions")] : []),
    ],
    terms.map((term, index) => [
      escapeHtml(term.effectiveStart),
      escapeHtml(
        lastDay(term) ||
          t(
            past ? "admin.compliance.indefinite" : "admin.compliance.noEndDate",
          ),
      ),
      (term.reasons || []).length
        ? term.reasons
            .map(
              (reason) =>
                `<button type="button" class="btn-link compliance-reason-link" data-compliance-reason="${escapeHtml(reason)}" aria-haspopup="dialog" aria-controls="compliance-reasons-dialog" aria-label="${escapeHtml(t("admin.compliance.viewReason", { number: reason }))}">${escapeHtml(reason)}</button>`,
            )
            .join(", ")
        : escapeHtml(t("admin.compliance.legacy")),
      escapeHtml(
        t(
          term.underEnhancedMonitoring
            ? "admin.compliance.yes"
            : "admin.compliance.no",
        ),
      ),
      escapeHtml(term.requiredChecksPerDay),
      escapeHtml(formatTimestamp(term.createdAt)),
      ...(actions ? [actions(term, index)] : []),
    ]),
    Boolean(actions),
  );
}

/**
 * @param {string[]} labels
 * @param {string[][]} rows Escaped cell HTML.
 * @param {boolean} [hasActions]
 */
function complianceTable(labels, rows, hasActions = false) {
  const headers = labels.map((label) => escapeHtml(label));
  return `<div class="table-wrap compliance-records"><table role="table">
    <thead role="rowgroup"><tr role="row">${headers.map((label) => `<th scope="col" role="columnheader">${label}</th>`).join("")}</tr></thead>
    <tbody role="rowgroup">${rows
      .map(
        (row) =>
          `<tr role="row">${row
            .map((html, i) =>
              hasActions && i === headers.length - 1
                ? `<td role="cell" class="requirement-actions"><span>${html}</span></td>`
                : `<td role="cell"><span aria-hidden="true" class="compliance-record-label">${headers[i]}</span><span>${html}</span></td>`,
            )
            .join("")}</tr>`,
      )
      .join("")}</tbody>
  </table></div>`;
}

export function siteComplianceSummaryView(state) {
  const sortedTerms = [...state.siteTerms].sort((a, b) =>
    String(b.effectiveStart).localeCompare(String(a.effectiveStart)),
  );
  const active = activeSiteTerms(sortedTerms);
  const missingLetterDetails = blockers(state);
  const upcoming = sortedTerms
    .filter(
      (term) =>
        term.status !== "cancelled" && term.effectiveStart > todayPacific(),
    )
    .reverse();
  const pending =
    active &&
    upcoming.find(
      (term) => term.replaces && term.replaces === active.termsVersionId,
    );
  const blocked = missingLetterDetails
    ? 'disabled aria-describedby="perimeter-checks-prerequisite-error"'
    : "";

  return `<section class="site-details-form compliance-status" aria-labelledby="compliance-title">
    <h2 id="compliance-title">${escapeHtml(t("admin.compliance.statusTitle"))}</h2>
    <p>${escapeHtml(t(active ? "admin.compliance.active" : "admin.compliance.inactive"))}</p>
    ${active ? termsHistory([active], { actions: () => currentActions(blocked) }) : ""}
    ${upcoming.length ? `<h3>${escapeHtml(t("admin.compliance.upcoming"))}</h3>${termsHistory(upcoming, { upcoming: true, actions: pending ? (term) => (term === pending ? cancelAction(term) : "") : undefined })}` : ""}
    ${missingLetterDetails}
    ${!active ? `<div class="row"><button type="button" class="btn-primary" data-require-checks ${blocked}>${escapeHtml(t("admin.compliance.requireChecks"))}</button></div>` : ""}
  </section>
  ${newChecksPeriodDialog(state, active, upcoming)}
  ${pending ? cancelChangeDialog(active, pending) : ""}
  <dialog id="end-checks-period-dialog" class="places-modal" aria-labelledby="end-checks-period-title" aria-describedby="end-checks-period-copy">
    <form class="places-modal__card" method="dialog">
      <div class="places-modal__copy">
        <h2 id="end-checks-period-title">${escapeHtml(t("admin.compliance.endTitle"))}</h2>
        <p id="end-checks-period-copy">${pending ? escapeHtml(t("admin.compliance.endWithChanges")) : escapeHtml(t("admin.compliance.endConfirmation")) + (upcoming.length ? " " + escapeHtml(t("admin.compliance.cancelUpcoming")) : "")}</p>
      </div>
      <div class="places-modal__actions">
        <button class="btn-danger" value="confirm">${escapeHtml(t("admin.compliance.endRequirement"))}</button>
        <button class="btn-secondary" value="cancel">${escapeHtml(t("admin.compliance.keepRequirement"))}</button>
      </div>
    </form>
  </dialog>`;
}

/** @param {any} active @param {any} pending */
function cancelChangeDialog(active, pending) {
  const end = originalEnd(active);
  const keep = t(
    end ? "admin.compliance.keepDated" : "admin.compliance.keepOpen",
    { date: end, count: active.requiredChecksPerDay },
  );
  return `<dialog id="cancel-change-dialog" class="places-modal" aria-labelledby="cancel-change-title" aria-describedby="cancel-change-copy">
    <form class="places-modal__card" method="dialog">
      <div class="places-modal__copy">
        <h2 id="cancel-change-title">${escapeHtml(t("admin.compliance.cancelChangeTitle", { date: pending.effectiveStart }))}</h2>
        <div id="cancel-change-copy">
          <p>${escapeHtml(keep)}</p>
          ${pending.resume ? `<p>${escapeHtml(t("admin.compliance.dropReturn", { date: pending.resume.effectiveStart }))}</p>` : ""}
          ${active.resume ? `<p>${escapeHtml(t("admin.compliance.restoreReturn", { date: active.resume.effectiveStart }))}</p>` : ""}
          <p>${escapeHtml(t("admin.compliance.cancelLetter"))}</p>
        </div>
      </div>
      <div class="places-modal__actions">
        <button class="btn-danger" value="confirm">${escapeHtml(t("admin.compliance.cancelChange"))}</button>
        <button class="btn-secondary" value="cancel">${escapeHtml(t("admin.compliance.keepChange"))}</button>
      </div>
    </form>
  </dialog>`;
}

/** The same numbered descriptions appear in setup and the history reference. */
function complianceReasons() {
  return ["1", "2", "3", "4", "6"].map((number) => [
    number,
    t(`admin.compliance.reason${number}`),
  ]);
}

export function complianceReasonsDialog() {
  return `<dialog id="compliance-reasons-dialog" class="places-modal compliance-reasons-dialog" aria-labelledby="compliance-reasons-title">
    <form class="places-modal__card" method="dialog">
      <div class="compliance-reasons-dialog__close-row">
        <button class="btn-icon" type="submit" value="close" aria-label="${escapeHtml(t("common.close"))}" autofocus><wa-icon name="xmark" aria-hidden="true"></wa-icon></button>
      </div>
      <div class="places-modal__copy">
        <h2 id="compliance-reasons-title">${escapeHtml(t("admin.compliance.reasonsTitle"))}</h2>
        <ol class="compliance-reasons-list">${complianceReasons()
          .map(
            ([number, text]) =>
              `<li value="${number}">${escapeHtml(text)}</li>`,
          )
          .join("")}</ol>
      </div>
    </form>
  </dialog>`;
}

function newChecksPeriodDialog(state, active, upcoming) {
  const tomorrow = shiftDay(todayPacific(), 1);
  const limit = active ? originalEnd(active) : "";
  const schedule = active
    ? `data-replace="${escapeHtml(active.termsVersionId)}" data-latest="${escapeHtml(state.site.latestComplianceTermsVersionId || active.scheduleVersionId || active.termsVersionId)}" data-limit="${escapeHtml(limit)}" data-previous-start="${escapeHtml(active.effectiveStart)}" data-previous-count="${escapeHtml(active.requiredChecksPerDay)}"`
    : "";

  const recipients = state.assignedUsers.filter(readyRecipient);
  const mappedReason = {
    permanent_supportive_housing: "2",
    shelter: "3",
    drop_in: "4",
  }[state.site?.siteType || ""];
  const reasons = complianceReasons();
  return `<dialog id="new-checks-period-dialog" class="places-modal compliance-period-dialog" aria-labelledby="new-checks-period-title">
    <form id="site-compliance-form" ${schedule} class="places-modal__card site-details-form" novalidate>
      <div class="places-modal__copy">
        <h3 class="places-modal__title" id="new-checks-period-title">${active ? escapeHtml(t("admin.compliance.change")) : "Set up the perimeter check requirement"}</h3>
        ${upcoming.length ? `<p>${escapeHtml(t("admin.compliance.replaced"))}</p>` : ""}
        <p data-reuse-note hidden>${escapeHtml(t("admin.compliance.scheduleRequired"))}</p>
        <p>Indicate why perimeter checks will apply.</p>
        <fieldset class="form-grid form-grid--one compliance-period-reasons">
          <legend>Select one or more reasons</legend>
          ${reasons.map(([value, label]) => `<wa-checkbox name="terms-reason" value="${value}" ${mappedReason === value ? "checked" : ""}>${escapeHtml(label)}</wa-checkbox>`).join("")}
        </fieldset>
        <div class="form-grid form-grid--one compliance-period-fields">
          <wa-number-input name="terms-checks-per-day" label="${escapeHtml(t("siteAdmin.compliance.checksPerDay"))}" min="1" max="8" step="1" value="3" required>
            <wa-icon slot="decrement-icon" name="minus" aria-hidden="true"></wa-icon>
            <wa-icon slot="increment-icon" name="plus" aria-hidden="true"></wa-icon>
          </wa-number-input>
          <wa-select name="terms-site-manager-id" label="${escapeHtml(t("admin.compliance.addressLetterTo"))}" placeholder="Choose a Site manager" hint="${escapeHtml(t("admin.compliance.letterRecipientsHint"))}" required>
            ${recipients.map((manager) => `<wa-option value="${escapeHtml(manager.userId)}" ${recipients.length === 1 ? "selected" : ""}>${escapeHtml(`${manager.firstName || ""} ${manager.lastName || ""}`.trim())}</wa-option>`).join("")}
          </wa-select>
          ${active ? `<wa-input type="date" name="terms-start" required min="${tomorrow}" value="${tomorrow}" ${limit ? `max="${shiftDay(limit, 1)}"` : ""} label="${escapeHtml(t("admin.compliance.start"))}"></wa-input>` : `<p>${escapeHtml(t("admin.compliance.firstToday", { date: todayPacific() }))}</p>`}
          <wa-input name="terms-expiry" type="date" min="${active ? tomorrow : todayPacific()}" label="${escapeHtml(t("admin.compliance.last"))}" data-expiry-field></wa-input>
          ${
            active
              ? `<wa-checkbox name="terms-return" hidden>${escapeHtml(t("admin.compliance.return"))}</wa-checkbox>
          <section class="requirement-preview"><strong>${escapeHtml(t("admin.compliance.preview"))}</strong><ul data-preview aria-live="polite"></ul><p>${escapeHtml(t("admin.compliance.review"))}</p></section>`
              : ""
          }

        </div>
        <div class="error site-details-form__message compliance-period-error" role="alert" data-form-save-error hidden></div>
      </div>
      <div class="places-modal__actions">
        <button class="btn-primary" type="submit" data-save-button>${escapeHtml(t(active ? "admin.compliance.confirm" : "admin.letters.saveSend"))}</button>
        <button class="btn-secondary" type="button" data-cancel-checks-period>Cancel</button>
      </div>
    </form>
  </dialog>`;
}
