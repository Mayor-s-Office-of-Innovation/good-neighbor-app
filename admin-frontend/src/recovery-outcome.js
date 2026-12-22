import { t } from "../../frontend/src/i18n/i18n.js";
import { formatDateTime } from "../../frontend/src/i18n/dates.js";
import { escapeHtml as e } from "./dom.js";

export const decisionLabel = (entry) =>
  entry.action === "photo" && entry.reconcilePhoto
    ? "checkPhoto"
    : entry.action;

export const pendingOutcome = (outcome) =>
  ["queued", "running", "stalled"].includes(outcome?.status);

export function outcomeStatus(outcome) {
  const status = outcome?.status || "awaiting";
  const progress =
    status === "recovered" && outcome.reconcilePhoto
      ? "confirmedPhoto"
      : status;
  const icon =
    status === "running"
      ? '<wa-spinner aria-hidden="true"></wa-spinner>'
      : ["recorded", "recovered"].includes(status)
        ? '<wa-icon name="circle-check" aria-hidden="true"></wa-icon>'
        : "";
  return `<strong class="recovery-progress" data-outcome="${e(status)}">${icon}${e(t("admin.status.recovery.progress." + progress))}</strong>`;
}

export function outcomeText(outcome) {
  const status = outcome?.status || "awaiting";
  const pieces = [];
  if (status === "recovered")
    pieces.push(t("admin.status.recovery.success." + decisionLabel(outcome)));
  if (status === "recorded" || pendingOutcome(outcome))
    pieces.push(t("admin.status.recovery.decision." + decisionLabel(outcome)));
  if (outcome?.reason)
    pieces.push(t("admin.status.recovery.failure." + outcome.reason));
  if (outcome?.srNum)
    pieces.push(t("admin.status.recovery.sr") + " " + outcome.srNum);
  if (outcome?.at)
    pieces.push(
      formatDateTime(outcome.at, { dateStyle: "medium", timeStyle: "short" }),
    );
  return `${outcomeStatus(outcome)}${pieces.length ? `<span class="recovery-result">${e(pieces.join(" · "))}</span>` : ""}`;
}
