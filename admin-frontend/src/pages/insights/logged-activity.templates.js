import {
  CARE_WORK_TYPES,
  careKindLabel,
} from "../../../../frontend/src/domain/care-work.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "../../dom.js";
import { formatCount, formatInstant } from "./insights.templates.js";

export const CARE_KINDS = [...CARE_WORK_TYPES, "other"];

/** @param {string} key */
export const activityWord = (key) => escapeHtml(t(`admin.insights.${key}`));

/** @param {string} kind */
export const careLabel = (kind) =>
  CARE_KINDS.includes(kind)
    ? escapeHtml(careKindLabel(kind))
    : activityWord("activity.unrecorded");

export const careOptions =
  () => `<wa-option value="all">${activityWord("activity.allTypes")}</wa-option>
  ${CARE_KINDS.map((kind) => `<wa-option value="${kind}">${careLabel(kind)}</wa-option>`).join("")}`;

/** @param {string} status */
export const summaryLabel = (status) =>
  activityWord(
    status === "ready"
      ? "activity.summaryAvailable"
      : status === "analyzing"
        ? "activity.summaryPending"
        : "activity.summaryUnavailable",
  );

/** @param {Record<string, any> | undefined} data @param {string} checksHref */
export function loggedSiteActivity(data, checksHref) {
  const params = new URLSearchParams(checksHref.split("?")[1] ?? "");
  const careHref = `/insights/raw/proactive-care?${params}`;
  const complaintHref = `/insights/raw/complaints?${params}`;
  const care = /** @type {Record<string, any>[]} */ (
    data?.counts.filter(
      (/** @type {Record<string, any>} */ row) =>
        row.dataset === "proactive-care",
    ) ?? []
  );
  const total = care.reduce((sum, row) => sum + row.count, 0);
  const complaints =
    data?.counts.find(
      (/** @type {Record<string, any>} */ row) => row.dataset === "complaints",
    )?.count ?? 0;
  const recent = /** @type {Record<string, any>[]} */ (
    data?.recentComplaints ?? []
  );
  return `<div class="insights__charts">
    <section><h3><a data-route href="${escapeHtml(careHref)}">${activityWord("proactive-care")}</a></h3>
      <p>${data ? escapeHtml(formatCount(total)) : activityWord("activity.coverageUnavailable")}</p>
      ${
        care.length
          ? `<ul>${care
              .map((row) => {
                const query = new URLSearchParams(params);
                if (row.activityType)
                  query.set("activityType", row.activityType);
                return `<li><a data-route href="/insights/raw/proactive-care?${escapeHtml(query)}">${careLabel(row.activityType)}</a> · ${escapeHtml(formatCount(row.count))}</li>`;
              })
              .join("")}</ul>`
          : ""
      }
    </section>
    <section><h3><a data-route href="${escapeHtml(complaintHref)}">${activityWord("complaints")}</a></h3>
      <p>${data ? escapeHtml(formatCount(complaints)) : activityWord("activity.coverageUnavailable")}</p>
      ${recent.length ? `<ul>${recent.map((row) => `<li>${escapeHtml(formatInstant(row.submittedAt))} · ${summaryLabel(row.status)}</li>`).join("")}</ul>` : ""}
    </section>
  </div>`;
}
