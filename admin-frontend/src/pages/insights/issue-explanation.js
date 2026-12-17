import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml as h } from "../../dom.js";

/** @param {string} key */
const origin = (key) => h(t(`admin.insights.origin.${key}`));

/** @param {"staff" | "ai" | "system"} kind */
export const sourceLabel = (kind) =>
  `<span class="insights__source" data-source-label="${kind}">${origin(kind)}</span>`;

export function severityGuide(overview = false) {
  return `<details class="insights__explanation" data-severity-guide>
    <summary>${h(t("admin.insights.guide.title"))}</summary>
    ${overview ? `<p>${origin("ratings")}</p>` : ""}
    <p>${h(t("admin.insights.guide.intro"))}</p>
    <ul>${["minor", "moderate", "severe"]
      .map(
        (band) =>
          `<li><strong>${h(t(`admin.insights.severityHelp.${band}`))}</strong> ${h(t(`admin.insights.guide.${band}`))}</li>`,
      )
      .join("")}</ul>
    <p>${h(t("admin.insights.guide.note"))}</p>
  </details>`;
}

/** @param {Record<string, any>} issue */
export function originView(issue) {
  const submitted =
    issue.source === "perimeter"
      ? "check"
      : issue.source === "single-problem"
        ? "single"
        : "unknown";
  return `<details class="insights__explanation" data-issue-origin>
    <summary>${origin("title")}</summary>
    <p>${submitted === "unknown" ? "" : sourceLabel("staff")} ${origin(submitted)}</p>
    <p data-analysis-source hidden></p>
    <p>${origin("guidance")}</p>
    <p data-staff-edits hidden></p>
    <p>${sourceLabel("system")} ${origin("timing")}</p>
  </details>`;
}

/**
 * Evidence is live, but the facts above it belong to the reporting snapshot.
 * Never use newer recommendations to explain an earlier response target.
 * @param {HTMLElement} region
 * @param {Record<string, any>} context
 * @param {Record<string, any>} snapshot
 */
export function applyIssueContext(region, context, snapshot) {
  const issue = snapshot.issue;
  if (!issue) return;
  const root = region.parentElement;
  if (!root) return;
  const newer =
    context.checkId !== issue.checkId ||
    context.severity !== issue.severity ||
    context.category !== issue.category ||
    (context.updatedAt &&
      !(Date.parse(context.updatedAt) <= Date.parse(snapshot.meta?.asOf)));
  const edits = root.querySelector("[data-staff-edits]");
  if (edits && (context.edited || context.actionChanged)) {
    edits.innerHTML = `${sourceLabel("staff")} ${newer ? origin("evidence") + " · " : ""}${context.edited ? origin("edited") : ""} ${context.actionChanged ? origin("changed") : ""}`;
    edits.removeAttribute("hidden");
  }
  const source = root.querySelector("[data-analysis-source]");
  source?.toggleAttribute("hidden", !newer && !context.aiIdentified);
  if (newer) {
    if (source) source.textContent = t("admin.insights.origin.newer");
    return;
  }
  if (context.aiIdentified) {
    if (source)
      source.innerHTML = `${sourceLabel("ai")} ${h(t("admin.insights.origin.analysis", { category: context.originalCategory, level: context.severity }))}`;
    const reason = root.querySelector("[data-rating-context]");
    if (reason) {
      reason.innerHTML =
        sourceLabel("ai") +
        (context.ratingLabel
          ? ` ${origin("reason")} · ${h(context.ratingLabel)}`
          : "");
      reason.removeAttribute("hidden");
    }
  }
  const action = root.querySelector('[data-fact="action"] dd');
  if (action && (context.ruleAction || context.custom))
    action.textContent = context.custom
      ? t("admin.insights.record.custom")
      : context.ruleAction;
  const owner = root.querySelector("[data-action-owner]");
  if (owner && ["city", "provider"].includes(context.owner)) {
    owner.textContent = t(`admin.insights.record.${context.owner}`);
    owner.parentElement?.removeAttribute("hidden");
  }
}

/** @param {number} ms */
export function responseDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 60000) return t("admin.insights.record.immediate");
  const minutes = Math.floor(ms / 60000);
  const hours = t("reports.issues.duration.hours", {
    count: Math.floor(minutes / 60),
  });
  const rest = t("reports.issues.duration.minutes", { count: minutes % 60 });
  if (minutes < 60) return rest;
  return minutes % 60
    ? t("admin.insights.record.hoursMinutes", { hours, minutes: rest })
    : hours;
}
