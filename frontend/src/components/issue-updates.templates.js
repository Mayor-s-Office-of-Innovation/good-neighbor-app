import { duplicateUiEnabled } from "../services/feature-flags.js";
import { MAX_TASK_UPDATE_TEXT } from "../domain/task-update-draft.js";
import { html, escapeHtml, escapeAttr } from "../lib/html.js";
import { hasKey, t } from "../i18n/i18n.js";
import { rulebookText } from "../i18n/rulebook.js";
import {
  cityNoteLabelKey,
  cityNoteStatus,
  formatPacificDateTime,
} from "../domain/task-updates.js";
import { artifactPhoto } from "./artifact-photo.templates.js";
import { yesNoChoice } from "./yes-no-choice.js";
import "./status-ticker.css";

/** @param {string} type */
export function taskUpdateTimelineTone(type) {
  if (type === "escalation_action_taken") return "escalation";
  if (
    type === "presence_still_present" ||
    type === "additional_action_still_present"
  )
    return "still-there";
  if (
    type === "task_completed" ||
    type === "issue_resolved" ||
    type === "presence_resolved" ||
    type === "additional_action_resolved"
  )
    return "resolved";
  return "general";
}

/** Medium actions for an in-progress issue. */
export function taskUpdateActions() {
  return html`<div class="task-update__actions">
    <button
      type="button"
      class="btn-blue issue-update-button"
      data-mode="action"
    >
      ${escapeHtml(t("taskUpdate.updates.recordAction"))}
    </button>
    <button
      type="button"
      class="btn-outline issue-update-button"
      data-mode="notes"
    >
      ${escapeHtml(t("taskUpdate.updates.addNote"))}
    </button>
    <button
      type="button"
      class="btn-outline issue-update-button"
      data-mode="resolve"
    >
      ${escapeHtml(t("taskUpdate.markResolved"))}
    </button>
  </div>`;
}

/**
 * Where the update's "no longer need City help" note stands. Users can't
 * retry it (the queue retries, then operators), so this is a label only.
 * @param {Record<string, any>} update
 */
function cityNoteState(update) {
  const status = cityNoteStatus(update);
  const key = cityNoteLabelKey(status);
  if (!key) return "";
  const failed = status === "failed";
  // Reuses the status ticker's look so no new CSS lands in the main bundle.
  return html`<span
    class="status-ticker status-ticker--${failed ? "danger" : "muted"}"
    data-city-note-status="${escapeAttr(status)}"
  >
    <wa-icon
      name="${failed ? "triangle-exclamation" : "paper-plane"}"
      aria-hidden="true"
    ></wa-icon>
    <span>${escapeHtml(t(key))}</span>
  </span>`;
}

/**
 * `mediaUrls` retains the original and thumbnail URLs for each photo.
 * @param {Record<string, any>} update
 * @param {Record<string, any>} task
 * @param {Map<string, string | {downloadUrl: string, thumbnailUrl?: string}>} mediaUrls
 * @param {string} title
 */
export function taskUpdateTimelineItem(update, task, mediaUrls, title) {
  if (
    !duplicateUiEnabled() &&
    ["duplicate_detected", "duplicate_separated"].includes(update.type)
  )
    return "";
  const cityTitleKey = `server.sf311.eventTitle.${update.kind}`;
  const cityLabel =
    update.kind === "resolved"
      ? t("card.ticker.cityClosed")
      : hasKey(cityTitleKey)
        ? t(cityTitleKey, {
            value: rulebookText(update.value || "", "server.sf311"),
          })
        : rulebookText(update.label || "", "server.sf311");
  const cityText = update.closureReason
    ? [
        t("server.sf311.eventDescription.agencySaid", {
          value: rulebookText(update.closureReason, "server.sf311"),
        }),
        update.notes,
      ]
        .filter(Boolean)
        .join("\n")
    : rulebookText(update.description || "", "server.sf311");
  return html`<li
    class="ticket-timeline__item task-update__timeline-item task-update__timeline-item--${taskUpdateTimelineTone(
      update.type,
    )}"
  >
    <div class="ticket-timeline__content">
      <strong
        >${escapeHtml(
          update.type === "undo_auto_proof"
            ? t("taskUpdate.autoProofRemoved")
            : update.autoProof
              ? t("taskUpdate.autoProofTimeline")
              : update.type === "city_status"
                ? cityLabel
                : update.type === "duplicate_detected"
                  ? t("duplicate.timeline")
                  : update.type === "duplicate_separated"
                    ? t("duplicate.separatedTimeline")
                    : [
                          "Marked as complete",
                          "Site marked as resolved",
                        ].includes(update.label)
                      ? t("taskUpdate.siteResolved")
                      : rulebookText(update.label, "server.taskUpdate"),
        )}</strong
      >${update.occurredAt
        ? html`<time datetime="${escapeAttr(update.occurredAt)}"
            >${escapeHtml(formatPacificDateTime(update.occurredAt))}</time
          >`
        : ""}
      ${cityNoteState(update)}
      ${update.type === "city_status" && cityText
        ? html`<p>${escapeHtml(cityText)}</p>`
        : ""}
      ${update.text ? html`<p>${escapeHtml(update.text)}</p>` : ""}
      ${(update.type === "city_status" ? [] : update.notes || [])
        .map((note) => html`<p>${escapeHtml(note)}</p>`)
        .join("")}
      ${(update.photoKeys || [])
        .map((artifactId, photoIndex) =>
          mediaUrls.get(artifactId)
            ? html`<button
                class="task-update__photo-trigger"
                type="button"
                data-photo-lightbox
                data-timeline-focus="${escapeAttr(
                  JSON.stringify([
                    update.updateId || update.occurredAt,
                    artifactId,
                    photoIndex,
                  ]),
                )}"
                data-photo-address="${escapeAttr(
                  task.georeferencedAddress ||
                    task.siteAddress ||
                    task.address ||
                    "",
                )}"
                data-photo-time="${escapeAttr(
                  update.sourceCapturedAt || update.occurredAt,
                )}"
                data-full-src="${escapeAttr(
                  timelinePhotoUrl(mediaUrls.get(artifactId), true),
                )}"
              >
                ${artifactPhoto({
                  className: "task-update__photo",
                  src: timelinePhotoUrl(mediaUrls.get(artifactId)),
                  checkId: update.autoProof
                    ? update.sourceCheckId
                    : task.checkId,
                  artifactId,
                  alt: t("taskUpdate.photo.updateAlt", { title }),
                })}
              </button>`
            : "",
        )
        .join("")}
    </div>
  </li>`;
}

/**
 * Undefined omits the question for non-311 flows; null requires a choice.
 * @param {boolean | null | undefined} needed
 * @param {boolean} disabled
 */
export function cityHelpQuestion(needed, disabled = false) {
  if (needed === undefined) return "";
  return html`<section
    class="task-update__outcome task-update__city-help"
    aria-labelledby="city-help-title"
  >
    <h3 id="city-help-title">${escapeHtml(t("taskUpdate.cityHelp.title"))}</h3>
    ${yesNoChoice({
      name: "city-help",
      value: needed,
      yesLabel: t("taskUpdate.cityHelp.yes"),
      noLabel: t("taskUpdate.cityHelp.no"),
      disabled,
      className: "task-update__actions",
    })}
  </section>`;
}

/** @param {string} text @param {"note" | "action"} kind */
export function taskUpdateTextCard(text, kind) {
  return html`<div class="task-update__text-card">
    <textarea
      class="task-update__text-field"
      maxlength="${MAX_TASK_UPDATE_TEXT}"
      data-${kind}-text
      aria-label="${escapeAttr(t(`taskUpdate.${kind}.aria`))}"
    >
${escapeHtml(text)}</textarea
    ><button
      type="button"
      class="task-update__clear"
      ${kind === "note" ? "data-clear-note" : "data-clear"}
    >
      ${escapeHtml(t("common.clearAll"))}
    </button>
  </div>`;
}

/**
 * @param {string | {downloadUrl: string, thumbnailUrl?: string} | undefined} media
 * @param {boolean} [original]
 */
function timelinePhotoUrl(media, original = false) {
  if (typeof media === "string") return media;
  return (
    (original
      ? media?.downloadUrl
      : media?.thumbnailUrl || media?.downloadUrl) || ""
  );
}
