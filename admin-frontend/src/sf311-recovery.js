import "@awesome.me/webawesome/dist/components/badge/badge.js";
import {
  decisionLabel,
  outcomeStatus,
  outcomeText,
  pendingOutcome,
} from "./recovery-outcome.js";
import { t } from "../../frontend/src/i18n/i18n.js";
import { formatDateTime } from "../../frontend/src/i18n/dates.js";
import { rulebookText } from "../../frontend/src/i18n/rulebook.js";
import { escapeHtml as e } from "./dom.js";
import { adminApi } from "./services/admin-api.js";

const label = (key, args) => e(t("admin.status.recovery." + key, args));
const date = (value) =>
  formatDateTime(value, { dateStyle: "medium", timeStyle: "medium" });
const field = (key, value) =>
  value
    ? `<div><dt>${label(key)}</dt><dd><code>${e(value)}</code></dd></div>`
    : "";

const resolved = (item) =>
  ["recovered", "recorded"].includes(item.outcome?.status);
function decisions(item) {
  if (!item.decisions)
    return `<p>${label(item.historyError ? "historyError" : "loadingHistory")}</p>`;
  if (!item.decisions.length) return `<p>${label("noHistory")}</p>`;
  return `<ol>${item.decisions
    .map((entry) => {
      const result =
        entry.outcome?.jobId &&
        entry.outcome.jobId === item.outcome?.jobId &&
        !pendingOutcome(item.outcome)
          ? item.outcome
          : entry.outcome;
      return `<li><strong>${label("decision." + decisionLabel(entry))}</strong> · ${e(date(entry.at))}
    ${entry.queued ? outcomeText(result || { status: "unknown" }) : `<p>${label("recorded")}</p>`}
    <dl>${field("operator", entry.actor)}${field("sr", entry.srNum)}${field("artifact", entry.artifactId)}${field("jobsAffected", entry.jobIds.join(", "))}</dl>
    ${entry.justification ? `<p>${e(entry.justification)}</p>` : ""}</li>`;
    })
    .join("")}</ol>`;
}

const columns = ["site", "issue", "status", "failure"];
const columnLabel = (key) => label("column." + key);
const cell = (key, content) =>
  `<span><span class="recovery-cell-label">${columnLabel(key)}</span>${content}</span>`;

function caseRow(item, index, canRecover) {
  const {
    siteName,
    category,
    state,
    timeline,
    failures,
    references,
    recommendation,
  } = item;
  const { outcome } = item;
  const done = resolved(item);
  const busy = pendingOutcome(outcome);
  const blocked = !canRecover
    ? "permission"
    : outcome?.status === "stalled"
      ? "stalled"
      : busy
        ? "busy"
        : outcome?.status === "unknown"
          ? "unconfirmed"
          : item.unavailableReason;
  const button =
    !done && !blocked
      ? `<button type="button" class="btn-primary" aria-describedby="case-title-${index}" data-review="${index}">${label("recover")}</button>`
      : "";
  // Pending and resolved attempts retain the failure that led to recovery.
  const original = timeline
    .filter((job) => job.status === "archived" && !job.outcome)
    .map((job) => job.failure)
    .filter(Boolean);
  const reasons = outcome?.reason
    ? [outcome.reason]
    : outcome && original.length
      ? original
      : failures;
  const reasonText = [...new Set(reasons)]
    .map((kind) => label("failure." + kind))
    .join(" · ");
  const taskState = t(
    "admin.status.recovery.state." +
      (state === "in_progress" ? "inProgress" : state),
  );
  return `<div class="recovery-case" data-case="${index}">
    <details>
    <summary>
    ${cell("site", `<strong id="case-title-${index}">${e(siteName)}</strong>`)}
    ${cell("issue", category ? e(rulebookText(category, "rulebook.category")) : label("unspecified"))}
    ${cell("status", outcomeStatus(outcome))}
    ${cell("failure", reasonText || label("unspecified"))}
    </summary>
    <div class="recovery-body">
    ${item.issue ? `<p><strong>${e(item.issue)}</strong></p>` : ""}
    ${
      !done && blocked
        ? `<wa-callout class="recovery-blocked" variant="warning" appearance="filled" size="s">
      <wa-icon slot="icon" name="triangle-exclamation" aria-hidden="true"></wa-icon>
      <strong>${label("blocked.title")}</strong>
      <div>${label("blocked." + blocked)}</div>
    </wa-callout>`
        : ""
    }
    ${done || (blocked && blocked !== "permission") ? "" : `<h3>${label("next")}</h3><p>${label("action." + (outcome ? "review" : recommendation))}</p>`}
    <p class="muted recovery-task-state">${label("taskState", { state: taskState })}</p>
    <dl>${field("task", item.taskId)}</dl>
    ${references.map((ref) => `<dl>${field("source", ref.sourceRequestId)}${field("sr", ref.srNum)}${field("service", ref.serviceCode)}</dl>`).join("")}
    ${canRecover ? `<h3>${label("history")}</h3><div class="decision-log">${decisions(item)}</div>` : ""}
    <h3>${label("timeline")} · <span class="muted recovery-job-count">${label("jobs", { count: timeline.length })}</span></h3>
    <ol>${timeline
      .map(
        (job) => `<li>${
          job.outcome || outcome?.jobId === job.id
            ? `<strong>${label("decision." + decisionLabel(job.outcome || outcome))}</strong>${outcomeText(outcome?.jobId === job.id ? outcome : job.outcome)}`
            : `<strong>${label("phase." + job.phase)}</strong> · ${label("job." + job.status)} · ${label("failure." + job.failure)}
    <div>${job.createdAt ? label("queued", { date: date(job.createdAt) }) : ""} ${job.recordedAt ? label("result", { date: date(job.recordedAt) }) : ""}</div>`
        }
    <code>${e(job.id)}</code></li>`,
      )
      .join("")}</ol>
    ${item.checkId && item.artifactIds.length ? `<button type="button" class="btn-secondary" data-evidence="${index}">${label("evidence")}</button><div aria-live="polite"></div>` : ""}
    </div></details>
    ${button}
    </div>`;
}

class RecoveryInbox extends HTMLElement {
  connectedCallback() {
    this.innerHTML = `<div class="recovery">
    <p class="muted">${label("scope")}</p>
    <div id="recovery-poll" aria-live="polite"></div>
    <wa-input id="recovery-search" type="search" label="${label("search")}" hidden></wa-input>
    <div class="recovery-meta"><span role="status"></span><span id="recovery-read"></span></div><div class="recovery-sections" hidden>
    <div class="entity-tabs status-tabs" role="tablist" aria-label="${columnLabel("status")}">
    ${["unresolved", "resolved"].map((key, i) => `<button type="button" class="btn-secondary" role="tab" id="recovery-${key}" aria-selected="${!i}" aria-controls="cases-${key}" tabindex="${i ? -1 : 0}"><span class="tab-label"></span>${i ? '<span id="resolved-notice" aria-live="polite"></span>' : ""}</button>`).join("")}</div>
    ${["unresolved", "resolved"].map((key, i) => `<section role="tabpanel" id="cases-${key}" data-section="${key}" aria-labelledby="recovery-${key}" ${i ? "hidden" : ""}><p class="section-empty muted">${label("none")}</p><div class="recovery-columns" aria-hidden="true">${columns.map((key) => `<span>${columnLabel(key)}</span>`).join("")}</div><div class="recovery-list"></div></section>`).join("")}</div></div>`;
    const tabs = [...this.querySelectorAll('[role="tab"]')];
    const activate = (selected) => {
      for (const tab of tabs) {
        const active = selected === tab;
        tab.setAttribute("aria-selected", String(active));
        tab.tabIndex = active ? 0 : -1;
        this.querySelector("#" + tab.getAttribute("aria-controls")).hidden =
          !active;
      }
      if (selected.id === "recovery-resolved")
        this.querySelector("#resolved-notice").replaceChildren();
      selected.focus();
    };
    for (const tab of tabs) {
      tab.onclick = () => activate(tab);
      tab.onkeydown = (event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
          return;
        event.preventDefault();
        event.stopPropagation();
        activate(
          event.key === "Home"
            ? tabs[0]
            : event.key === "End"
              ? tabs[1]
              : tabs.find((other) => other !== tab),
        );
      };
    }
    this.search = this.querySelector("#recovery-search");
    this.search.addEventListener("input", () => this.filterRows());
    this.addEventListener("click", this.evidence);
    this.addEventListener("toggle", this.showDecisions, true);
    this.addEventListener("click", this.review);
    this.load();
  }
  disconnectedCallback() {
    this.controller?.abort();
    this.removeEventListener("click", this.evidence);
    clearTimeout(this.timer);
    this.removeEventListener("toggle", this.showDecisions, true);
    this.removeEventListener("click", this.review);
  }
  entries = [];
  filterRows() {
    const term = (this.search.value || "").trim().toLowerCase();
    let matches = 0;
    for (const section of this.querySelectorAll("[data-section]")) {
      let count = 0;
      for (const row of section.querySelectorAll(".recovery-case")) {
        row.hidden = !this.entries[row.dataset.case].searchText.includes(term);
        if (!row.hidden) count++;
      }
      this.querySelector(
        "#recovery-" + section.dataset.section + " .tab-label",
      ).textContent = t("admin.status.recovery." + section.dataset.section, {
        count,
      });
      section.querySelector(".section-empty").hidden = count > 0;
      section.querySelector(".recovery-columns").hidden = !count;
      matches += count;
    }
    const total = this.entries.length;
    this.querySelector('[role="status"]').textContent = t(
      "admin.status.recovery." + (term ? "matches" : total ? "count" : "empty"),
      {
        matches,
        total,
        sites: this.sites,
        cases: total,
        jobs: this.entries.reduce((n, item) => n + item.timeline.length, 0),
      },
    );
  }
  section(item) {
    return this.querySelector(
      `[data-section="${resolved(item) ? "resolved" : "unresolved"}"] .recovery-list`,
    );
  }
  // Fetch the protected audit only for the expanded site and task. DynamoDB
  // may return an empty filtered page with a cursor.
  showDecisions = async (event) => {
    const details = event.target;
    if (
      !details.open ||
      !details.matches(".recovery-case > details") ||
      !this.canRecover
    )
      return;
    const item = this.entries[details.parentElement.dataset.case];
    if (item.decisions || item.loadingDecisions) return;
    item.loadingDecisions = true;
    const { signal } = this.controller;
    const entries = [];
    try {
      let cursor;
      do {
        const page = await adminApi.recover311(
          { mode: "history", siteId: item.siteId, taskId: item.taskId, cursor },
          signal,
        );
        if (signal.aborted) return;
        entries.push(
          ...page.entries.filter(
            (entry) =>
              entry.siteId === item.siteId && entry.taskId === item.taskId,
          ),
        );
        cursor = page.cursor;
      } while (cursor);
      item.decisions = entries;
    } catch {
      if (signal.aborted) return;
      item.historyError = true;
    } finally {
      item.loadingDecisions = false;
    }
    const log = this.querySelector(
      `[data-case="${this.entries.indexOf(item)}"] .decision-log`,
    );
    if (log) log.innerHTML = decisions(item);
  };
  markResolved() {
    const notice = this.querySelector("#resolved-notice");
    if (
      notice.childElementCount ||
      this.querySelector("#cases-resolved").hidden === false
    )
      return;
    notice.innerHTML = `<wa-badge variant="success" pill>${label("new")}</wa-badge>`;
  }
  async load() {
    const pending = new Set(
      this.entries
        .filter((item) => !resolved(item))
        .map((item) => item.siteId + "#" + item.taskId),
    );
    clearTimeout(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    this.controller = new AbortController();
    const { signal } = this.controller;
    const status = this.querySelector('[role="status"]');
    const sections = this.querySelector(".recovery-sections");
    const entries = [];
    let canRecover = true,
      cursor = null,
      sites = 0;
    sections.hidden = true;
    for (const list of sections.querySelectorAll(".recovery-list"))
      list.replaceChildren();
    this.search.hidden = true;
    this.querySelector("#recovery-read").textContent = "";
    this.querySelector("#recovery-poll").textContent = "";
    this.entries = [];
    try {
      do {
        status.textContent = t("admin.status.recovery.loading", {
          count: sites,
        });
        const page = await adminApi.get311Recovery(cursor, signal);
        if (signal.aborted) return;
        canRecover &&= page.canRecover === true;
        entries.push(...page.cases);
        sites += page.sitesRead;
        cursor = page.cursor;
      } while (cursor);
      this.entries = entries.sort(
        (a, b) =>
          a.siteName.localeCompare(b.siteName) ||
          a.taskId.localeCompare(b.taskId) ||
          String(b.outcome?.at || "").localeCompare(a.outcome?.at || ""),
      );
      this.sites = sites;
      this.canRecover = canRecover;
      for (const [index, item] of entries.entries())
        this.section(item).insertAdjacentHTML(
          "beforeend",
          this.renderRow(item, index),
        );
      if (
        entries.some(
          (item) =>
            resolved(item) && pending.has(item.siteId + "#" + item.taskId),
        )
      )
        this.markResolved();
      sections.hidden = false;
      this.search.hidden = !entries.length;
      if (!entries.length) this.search.value = "";
      this.filterRows();
      this.querySelector("#recovery-read").textContent = t(
        "admin.status.updated",
        { time: date(new Date()) },
      );
      this.schedule();
    } catch {
      if (!signal.aborted)
        status.textContent = t("admin.status.recovery.error");
    }
  }
  renderRow(item, index) {
    item.searchText = [
      item.searchText || "",
      item.siteName,
      item.taskId,
      item.category,
      item.outcome?.srNum,
      ...item.references.flatMap((ref) => [
        ref.sourceRequestId,
        ref.srNum,
        ref.serviceCode,
      ]),
      ...item.timeline.map((job) => job.id),
    ]
      .join(" ")
      .toLowerCase();
    return caseRow(item, index, this.canRecover);
  }
  updateRow(item, index) {
    const row = this.querySelector(`[data-case="${index}"]`);
    const open = row.querySelector("details").open;
    const focused = row.contains(document.activeElement);
    const fresh = document.createElement("template");
    fresh.innerHTML = this.renderRow(item, index);
    const replacement = fresh.content.firstElementChild;
    replacement.querySelector("details").open = open;
    const list = this.section(item);
    if (row.parentElement === list) row.replaceWith(replacement);
    else {
      row.remove();
      list.prepend(replacement);
    }
    if (focused)
      replacement.querySelector("summary").focus({ preventScroll: true });
  }
  decisionSaved(item, decision) {
    const index = this.entries.indexOf(item);
    if (!decision.queued || !decision.recoveryJobId || index < 0)
      return this.load();
    // Apply committed the outbox entry. Keep the case in place and follow
    // that exact job, even if another operator later works on this task.
    item.outcome = {
      jobId: decision.recoveryJobId,
      action: decision.action,
      reconcilePhoto: decision.reconcilePhoto,
      status: "queued",
      at: decision.queuedAt,
    };
    for (const job of item.timeline)
      if (job.status !== "complete") job.status = "archived";
    item.timeline.push({
      id: decision.recoveryJobId,
      phase: "recovery",
      outcome: item.outcome,
    });
    item.activeJobIds = [decision.recoveryJobId];
    item.decisions = undefined;
    this.updateRow(item, index);
    this.filterRows();
    if (!this.timer) this.schedule();
  }
  schedule() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (
      this.isConnected &&
      this.entries.some((item) => pendingOutcome(item.outcome))
    )
      this.timer = setTimeout(() => this.poll(), 10000);
  }
  async poll() {
    if (document.hidden) return this.schedule();
    const { signal } = this.controller;
    const pending = this.entries
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => pendingOutcome(item.outcome));
    const notice = this.querySelector("#recovery-poll");
    try {
      for (let i = 0; i < pending.length; i += 25) {
        const batch = pending.slice(i, i + 25);
        const targets = batch.map(({ item }) => ({
          siteId: item.siteId,
          jobId: item.outcome.jobId,
        }));
        const { outcomes } = await adminApi.recover311(
          { mode: "status", targets },
          signal,
        );
        if (signal.aborted) return;
        if (
          !batch.every(
            ({ item }, j) =>
              outcomes[j]?.jobId === item.outcome.jobId &&
              outcomes[j].status !== "unknown",
          )
        )
          throw new Error("incomplete_status");
        for (const [j, { item, index }] of batch.entries()) {
          const next = outcomes[j];
          if (next.status === item.outcome.status) continue;
          if (!pendingOutcome(next)) {
            const page = await adminApi.get311RecoveryCase(
              item.siteId,
              item.taskId,
              signal,
            );
            if (signal.aborted) return;
            const fresh = page.cases.find(
              (c) => c.siteId === item.siteId && c.taskId === item.taskId,
            );
            if (!fresh || !fresh.timeline.some((job) => job.id === next.jobId))
              throw new Error("incomplete_case");
            if (this.canRecover && !page.canRecover) return this.load();
            this.entries[index] = fresh;
            if (resolved(fresh)) this.markResolved();
            this.updateRow(fresh, index);
            this.filterRows();
            continue;
          }
          item.outcome = next;
          const job = item.timeline.find((j) => j.id === next.jobId);
          if (job) job.outcome = next;
          for (const entry of item.decisions || [])
            if (entry.outcome?.jobId === next.jobId) entry.outcome = next;
          this.updateRow(item, index);
        }
        this.filterRows();
      }
      notice.textContent = "";
    } catch {
      if (!signal.aborted)
        notice.textContent = t("admin.status.recovery.pollError");
    } finally {
      if (!signal.aborted) this.schedule();
    }
  }
  review = async (event) => {
    const trigger = event.target.closest("[data-review]");
    if (!trigger || this.querySelector(".recovery-dialog")) return;
    const { openRecovery } = await import("./recovery-dialog.js");
    if (trigger.isConnected && !this.querySelector(".recovery-dialog"))
      await openRecovery(this, this.entries[trigger.dataset.review]);
  };
  evidence = async (event) => {
    const button = event.target.closest("[data-evidence]");
    if (!button || button.disabled) return;
    const target = button.nextElementSibling;
    if (target.children.length) {
      target.replaceChildren();
      button.textContent = t("admin.status.recovery.evidence");
      return;
    }
    const item = this.entries[Number(button.dataset.evidence)];
    button.disabled = true;
    target.textContent = t("admin.status.loading");
    try {
      const content = [];
      for (const artifact of item.artifactIds) {
        if (!target.isConnected) return;
        const media = await adminApi.getStatusMedia(
          item.siteId,
          item.checkId,
          artifact,
        );
        content.push(
          media.url
            ? `<img src="${e(media.url)}" alt="${e(t("admin.status.photo"))}">`
            : `<p>${e(media.text || t("admin.status.mediaUnavailable"))}</p>`,
        );
      }
      target.innerHTML = content.join("");
      button.textContent = t("admin.status.recovery.hide");
    } catch {
      target.textContent = t("admin.status.mediaUnavailable");
    } finally {
      button.disabled = false;
    }
  };
}
customElements.define("sf311-recovery", RecoveryInbox);
