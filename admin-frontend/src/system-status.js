import { loadError } from "../../frontend/src/components/load-error.js";
import { mapWithConcurrency } from "./concurrency.js";
import { navigate } from "./router.js";
import { rulebookText } from "../../frontend/src/i18n/rulebook.js";
import { adminApi } from "./services/admin-api.js";
import { escapeHtml as e } from "./dom.js";
import { t } from "../../frontend/src/i18n/i18n.js";
import { formatTime } from "../../frontend/src/i18n/dates.js";
import "./system-status.css";
import "./sf311-recovery.js";
import "@awesome.me/webawesome/dist/components/tooltip/tooltip.js";

const tabs = ["status", "control", "recovery"];
const activities = [
  "submissions",
  "checks",
  "issues",
  "actions",
  "deletions",
  "duplicates",
];
const label = (key) => e(t(`admin.status.${key}`));
const number = (value) => e(String(value));
const percent = (value) =>
  value === null ? label("noData") : `${Math.floor(value * 10) / 10}%`;
const dot = (kind, state) =>
  `<span class="status-dot status-dot--${state}" aria-label="${label(`${kind}Tooltip.${state}`)}" role="img"></span>`;

export function sparkline(values, ceiling) {
  const max = ceiling || Math.max(1, ...values.filter((v) => v !== null));
  // Separate segments at missing samples: absence is not a zero-percent result.
  const paths = [];
  let points = [];
  values.forEach((v, i) => {
    if (v === null) {
      if (points.length) paths.push(points);
      points = [];
    } else
      points.push(
        `${values.length > 1 ? (i / (values.length - 1)) * 120 : 60},${28 - (v / max) * 24}`,
      );
  });
  if (points.length) paths.push(points);
  const description = e(
    t("admin.status.hourValues", {
      values: values
        .map((v) =>
          v === null ? t("admin.status.noData") : Math.floor(v * 10) / 10,
        )
        .join(", "),
    }),
  );
  return `<svg class="status-spark" viewBox="0 0 120 32" role="img" aria-label="${label("hourly")}. ${description}"><title>${e(t("admin.status.hourValues", { values: values.map((v) => (v === null ? t("admin.status.noData") : Math.round(v))).join(", ") }))}</title>${paths.map((path) => (path.length === 1 ? `<circle cx="${path[0].split(",")[0]}" cy="${path[0].split(",")[1]}" r="2" fill="currentColor"/>` : `<polyline points="${path.join(" ")}"/>`)).join("")}</svg>`;
}

class SystemStatus extends HTMLElement {
  data = null;
  tab = "status";
  control = null;
  controlDraft = true;
  controlError = "";
  controlLoading = false;
  controlSaving = false;
  filter = "all";
  sorts = new Map([["network", "descending"]]);
  pages = new Map();
  busySites = new Map();
  generations = new Map();
  error = "";
  loading = false;
  previewSequence = 0;

  viewPages = new Map();
  checkFilter(kind) {
    const value = new URLSearchParams(location.search).get("state");
    return kind === "checks" && ["finished", "unfinished"].includes(value)
      ? value
      : "all";
  }
  showView(kind = "") {
    const filter = this.checkFilter(kind);
    if (this.kind === kind && this.filter === filter) return;
    this.viewPages.set(this.kind, this.pages);
    for (const siteId of this.busySites.keys()) this.invalidateSite(siteId);
    const leavingRecovery = this.kind === "recovery";
    this.kind = kind;
    if (kind === "recovery") this.tab = "recovery";
    else if (kind || this.tab === "recovery") this.tab = "status";
    this.setAttribute("view", kind);
    this.pages = this.viewPages.get(kind) || new Map();
    this.filter = filter;
    this.render();
    if (leavingRecovery && this.tab === "control" && !this.control)
      this.loadControls();
    else if (leavingRecovery) this.refresh();
    if (leavingRecovery || kind === "recovery") {
      this.querySelector(`#status-tab-${this.tab}`)?.focus();
      return;
    }
    this.querySelector(
      this.kind ? "#status-detail-title" : "#status-title",
    )?.focus();
  }

  connectedCallback() {
    this.kind = this.getAttribute("view") || "";
    this.filter = this.checkFilter(this.kind);
    this.addEventListener("click", this.click);
    this.addEventListener("keydown", this.tabKeys);
    this.addEventListener("cancel", this.cancelDialog, true);
    this.addEventListener("change", this.change);
    this.addEventListener("close", this.closed, true);
    this.addEventListener("error", this.imageError, true);
    document.addEventListener("visibilitychange", this.visibility);
    this.timer = setInterval(() => {
      if (!document.hidden) this.refresh();
    }, 60000);
    if (this.kind === "recovery") {
      this.tab = "recovery";
      this.render();
    } else this.refresh();
  }
  disconnectedCallback() {
    clearInterval(this.timer);
    document.removeEventListener("visibilitychange", this.visibility);
    this.removeEventListener("click", this.click);
    this.removeEventListener("keydown", this.tabKeys);
    this.removeEventListener("cancel", this.cancelDialog, true);
    this.removeEventListener("change", this.change);
    this.removeEventListener("close", this.closed, true);
    this.removeEventListener("error", this.imageError, true);
    this.observer?.disconnect();
    this.previewSequence++;
  }
  imageError = (event) => {
    if (!(event.target instanceof HTMLImageElement)) return;
    const message = document.createElement("span");
    message.textContent = t("admin.status.mediaUnavailable");
    event.target.replaceWith(message);
  };
  closed = (event) => {
    if (event.target.classList.contains("recovery-dialog")) return;
    if (this.controlSaving) return;
    this.previewSequence++;
    this.render();
  };
  visibility = () => {
    if (!document.hidden) this.refresh();
  };
  cancelDialog = (event) => {
    if (this.controlSaving && event.target.id === "silent-311-confirm")
      event.preventDefault();
  };
  tabKeys = (event) => {
    if (
      event.target.getAttribute("role") !== "tab" ||
      !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
    )
      return;
    event.preventDefault();
    const step = event.key === "ArrowRight" ? 1 : -1;
    const tab =
      event.key === "Home"
        ? tabs[0]
        : event.key === "End"
          ? tabs.at(-1)
          : tabs[(tabs.indexOf(this.tab) + step + tabs.length) % tabs.length];
    if (tab !== this.tab) this.selectTab(tab);
  };
  selectTab = async (tab) => {
    if (tab === this.tab) return;
    if (tab === "recovery") return navigate("/system-status/recovery");
    this.tab = tab;
    if (this.kind === "recovery") return navigate("/system-status");
    this.render();
    if (tab === "status" && !this.data) this.refresh();
    this.querySelector(`#status-tab-${tab}`)?.focus();
    if (tab === "control" && !this.control) await this.loadControls();
  };
  change = (event) => {
    if (event.target.id === "silent-311-enabled") {
      this.controlDraft = event.target.value === "true";
      this.querySelector("#silent-311-save").disabled =
        this.controlSaving ||
        this.controlLoading ||
        this.controlDraft === this.control?.enabled;
    }
    if (event.target.id === "status-sort") {
      this.sorts.set(this.kind, event.target.value);
      this.render();
    }
  };
  click = async (event) => {
    const link = event.target.closest("a[data-status-route]");
    if (
      link &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !event.altKey
    ) {
      event.preventDefault();
      navigate(link.getAttribute("href"));
      return;
    }
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.statusTab) {
      if (
        this.kind &&
        this.kind !== "recovery" &&
        button.dataset.statusTab === "status"
      ) {
        this.tab = "status";
        navigate("/system-status");
        return;
      }
      return this.selectTab(button.dataset.statusTab);
    }
    if (button.id === "silent-311-reload") return this.loadControls();
    if (
      button.id === "silent-311-save" &&
      this.control &&
      !this.controlLoading &&
      !this.controlSaving
    ) {
      this.render();
      const dialog = this.querySelector("#silent-311-confirm");
      dialog.showModal();
      dialog.querySelector("#silent-311-cancel")?.focus();
      return;
    }
    if (button.id === "silent-311-cancel")
      return this.querySelector("#silent-311-confirm")?.close();
    if (button.id === "silent-311-confirm-save") return this.saveControls();
    if (button.dataset.filter) {
      this.filter = button.dataset.filter;
      const query = new URLSearchParams(location.search);
      if (this.filter === "all") query.delete("state");
      else query.set("state", this.filter);
      history.replaceState(
        history.state,
        "",
        location.pathname + (query.size ? "?" + query : ""),
      );
      this.dispatchEvent(
        new CustomEvent("page-rendered", {
          bubbles: true,
          detail: location.pathname + location.search,
        }),
      );
      this.render();
    }
    if (button.dataset.load) await this.loadSite(button.dataset.load);
    if (button.hasAttribute("data-load-retry")) await this.refresh();
    if (button.id === "status-refresh") {
      if (this.tab === "recovery")
        await this.querySelector("sf311-recovery")?.load();
      else if (this.tab === "control") await this.loadControls();
      else await this.refresh();
    }
    if (button.dataset.preview)
      await this.preview(button.dataset.site, button.dataset.preview);
    if (button.id === "status-close") this.querySelector("dialog")?.close();
  };
  updateRefreshState() {
    const button = this.querySelector("#status-refresh");
    button?.setAttribute("aria-busy", String(this.loading));
    button?.setAttribute("aria-disabled", String(this.loading));
  }
  invalidateSite(siteId) {
    this.generations.set(siteId, (this.generations.get(siteId) || 0) + 1);
    this.pages.delete(siteId);
    this.busySites.delete(siteId);
  }
  async refresh() {
    if (this.kind === "recovery" || this.tab === "control" || this.loading)
      return;
    this.loading = true;
    this.updateRefreshState();
    if (!this.data) this.render();
    try {
      const next = await adminApi.getSystemStatus();
      if (!this.isConnected) return;
      if (this.data?.start !== next.start) this.viewPages.clear();
      if (this.data?.start !== next.start)
        for (const siteId of new Set([
          ...this.pages.keys(),
          ...this.busySites.keys(),
        ]))
          this.invalidateSite(siteId);
      else
        for (const site of next.sites) {
          const prior = this.data?.sites.find((s) => s.siteId === site.siteId);
          if (prior && prior.counts[this.kind] !== site.counts[this.kind])
            this.invalidateSite(site.siteId);
        }
      for (const site of next.sites) {
        const previous = this.data?.sites.find((s) => s.siteId === site.siteId);
        for (const [kind, pages] of this.viewPages) {
          if (previous?.counts[kind] !== site.counts[kind])
            pages.delete(site.siteId);
        }
      }
      // Renew expiring URLs without discarding pagination or scroll position.
      const renewals = next.sites.flatMap((site) =>
        (this.pages.get(site.siteId)?.entries || [])
          .filter(
            (entry) =>
              entry.url && Date.parse(entry.urlExpiresAt) <= Date.now() + 60000,
          )
          .map((entry) => ({
            site,
            entry,
            generation: this.generations.get(site.siteId) || 0,
          })),
      );
      await mapWithConcurrency(
        renewals,
        3,
        async ({ site, entry, generation }) => {
          const media = await adminApi.getStatusMedia(
            site.siteId,
            entry.checkId,
            entry.artifactId,
            true,
          );
          if (
            this.isConnected &&
            generation === (this.generations.get(site.siteId) || 0)
          ) {
            delete entry.url;
            delete entry.urlExpiresAt;
            Object.assign(entry, media);
          }
        },
      );
      if (!this.isConnected) return;
      this.data = next;
      this.error = "";
    } catch {
      this.error = t("admin.status.loadError");
    } finally {
      this.loading = false;
      this.updateRefreshState();
      if (
        this.isConnected &&
        this.tab === "status" &&
        !this.querySelector("dialog[open]")
      )
        this.render();
    }
  }
  async loadSite(siteId) {
    const prior = this.pages.get(siteId);
    if (this.busySites.has(siteId) || prior?.complete) return;
    const generation = this.generations.get(siteId) || 0;
    this.busySites.set(siteId, generation);
    try {
      const page = await adminApi.getStatusEntries(
        siteId,
        this.kind,
        prior?.cursor,
      );
      if (
        !this.isConnected ||
        generation !== (this.generations.get(siteId) || 0)
      )
        return;
      const entries = [...(prior?.entries || []), ...page.entries];
      this.pages.set(siteId, {
        entries: [...new Map(entries.map((row) => [row.id, row])).values()],
        cursor: page.cursor,
        complete: !page.cursor,
      });
    } catch {
      if (generation === (this.generations.get(siteId) || 0))
        this.pages.set(siteId, { ...prior, error: true });
    } finally {
      if (this.busySites.get(siteId) === generation)
        this.busySites.delete(siteId);
      if (this.isConnected && !this.querySelector("dialog[open]"))
        this.render();
    }
  }
  async preview(siteId, id) {
    const row = this.pages
      .get(siteId)
      ?.entries.find((entry) => entry.id === id);
    if (!row) return;
    const dialog = this.querySelector("dialog");
    const body = dialog.querySelector(".status-preview-body");
    const sequence = ++this.previewSequence;
    body.innerHTML = `<p role="status">${label("loading")}</p>`;
    dialog.showModal();
    try {
      const result =
        this.kind === "duplicates"
          ? await adminApi.getStatusDuplicate(siteId, row.taskId, row.eventKey)
          : {
              pair: [
                await adminApi.getStatusMedia(
                  siteId,
                  row.checkId,
                  row.artifactId,
                ),
              ],
            };
      if (sequence !== this.previewSequence || !this.isConnected) return;
      body.innerHTML = `${result.separated ? `<p>${label("separated")}</p>` : ""}<div class="status-pair">${result.pair.map((media, i) => `<figure><figcaption>${this.kind === "duplicates" ? label(i ? "matchedSubmission" : "newSubmission") : label("submissions")}</figcaption>${media.url ? `<img src="${e(media.url)}" alt="${label("photo")}">` : `<p>${media.unavailable ? label("mediaUnavailable") : e(media.text)}</p>`}</figure>`).join("")}</div>`;
    } catch {
      body.innerHTML = `<p role="alert">${label("loadError")}</p>`;
    }
  }
  async loadControls() {
    if (this.controlLoading || this.controlSaving) return;
    this.controlLoading = true;
    this.controlError = "";
    this.render();
    try {
      const result = await adminApi.getSystemControls();
      if (!this.isConnected) return;
      this.control = result.silent311;
      this.controlDraft = this.control.enabled;
    } catch {
      this.controlError = t("admin.status.control.loadError");
    } finally {
      this.controlLoading = false;
      if (this.isConnected && this.tab === "control") this.render();
    }
  }
  async saveControls() {
    if (this.controlSaving || this.controlLoading || !this.control) return;
    this.controlSaving = true;
    this.controlError = "";
    const confirm = this.querySelector("#silent-311-confirm-save");
    const cancel = this.querySelector("#silent-311-cancel");
    confirm.disabled = cancel.disabled = true;
    try {
      const result = await adminApi.updateSystemControls({
        enabled: this.controlDraft,
        revision: this.control.revision,
      });
      this.control = result.silent311;
      this.controlDraft = this.control.enabled;
    } catch (error) {
      this.controlError = t(
        error?.status === 409
          ? "admin.status.control.changed"
          : "admin.status.control.saveError",
      );
    } finally {
      this.controlSaving = false;
      if (this.isConnected) {
        this.querySelector("#silent-311-confirm")?.close();
        this.render();
        this.querySelector("#silent-311-reload")?.focus();
      }
    }
  }
  controlPanel() {
    const key = "admin.status.control.";
    return `<section role="tabpanel" id="status-panel-control" aria-labelledby="status-tab-control">
      <h2>${e(t(key + "title"))}</h2><p>${e(t(key + "description"))}</p>
      ${this.controlError ? `<p role="alert">${e(this.controlError)}</p>` : ""}
      ${this.controlLoading ? `<p role="status">${label("loading")}</p>` : ""}
      ${
        this.control
          ? `<wa-select id="silent-311-enabled" label="${e(t(key + "title"))}" value="${this.controlDraft}" ${this.controlSaving || this.controlLoading ? "disabled" : ""}>
        <wa-option value="true" ${this.controlDraft ? "selected" : ""}>${e(t(key + "enabled"))}</wa-option><wa-option value="false" ${!this.controlDraft ? "selected" : ""}>${e(t(key + "disabled"))}</wa-option></wa-select>
        <button id="silent-311-save" type="button" class="btn-primary" ${this.controlSaving || this.controlLoading || this.controlDraft === this.control.enabled ? "disabled" : ""}>${e(t("common.save"))}</button>`
          : ""
      }
      <button id="silent-311-reload" type="button" class="btn-secondary" ${this.controlSaving || this.controlLoading ? "disabled" : ""}>${e(t(key + "reload"))}</button>
      <dialog id="silent-311-confirm" class="status-dialog" aria-labelledby="silent-311-confirm-title"><h2 id="silent-311-confirm-title">${e(t(key + (this.controlDraft ? "confirmEnable" : "confirmDisable")))}</h2>
      <button type="button" id="silent-311-cancel" class="btn-secondary">${e(t("common.cancel"))}</button><button type="button" id="silent-311-confirm-save" class="${this.controlDraft ? "btn-primary" : "btn-danger"}">${e(t(key + (this.controlDraft ? "enable" : "disable")))}</button></dialog>
    </section>`;
  }
  render() {
    const focus = document.activeElement?.id;
    const scrolls = new Map(
      [...this.querySelectorAll(".status-filmstrip")].map((el) => [
        el.dataset.site,
        el.scrollLeft,
      ]),
    );
    const data = this.data;
    const total = (kind) =>
      data.sites.reduce((n, site) => n + site.counts[kind], 0);
    const row = (kind, value, state) =>
      `<a id="status-row-${kind}" class="status-row" data-status-route href="/system-status/${kind}">${state ? dot(kind, state) : ""}<span class="status-row-title">${label(kind)}</span><span class="status-row-value">${value}</span><span aria-hidden="true">›</span></a>${state ? `<wa-tooltip for="status-row-${kind}">${label(`${kind}Tooltip.${state}`)}</wa-tooltip>` : ""}`;
    const updated = data
      ? e(t("admin.status.updated", { time: formatTime(data.now) }))
      : "";
    const windowText = label(
      this.kind === "network" ? "networkWindow" : "today",
    );
    const backLink = `<a class="site-back-link" data-status-route href="/system-status" aria-label="${label("back")}" title="${label("back")}"><wa-icon name="chevron-left" aria-hidden="true"></wa-icon></a>`;
    this.innerHTML = `<section class="status-page" aria-labelledby="status-title"><div class="panel__head"><h1 id="status-title" tabindex="-1">${label("title")}</h1><button class="btn-icon status-refresh" id="status-refresh" type="button" aria-busy="${this.loading}" aria-disabled="${this.loading}" aria-label="${label("refresh")}" title="${label("refresh")}"><wa-icon name="rotate" aria-hidden="true"></wa-icon></button></div>
      <div class="entity-tabs status-tabs" role="tablist" aria-label="${label("title")}">${tabs.map((tab) => `<button type="button" class="btn-secondary" role="tab" id="status-tab-${tab}" data-status-tab="${tab}" aria-selected="${this.tab === tab}" aria-controls="status-panel-${tab}" tabindex="${this.tab === tab ? 0 : -1}">${label(`tab.${tab}`)}</button>`).join("")}</div>
      ${
        this.tab === "recovery"
          ? '<sf311-recovery role="tabpanel" id="status-panel-recovery" aria-labelledby="status-tab-recovery"></sf311-recovery>'
          : this.tab === "control"
            ? this.controlPanel()
            : `<section role="tabpanel" id="status-panel-status" aria-labelledby="status-tab-status">
      ${
        this.kind
          ? `<div class="status-detail-header">
        <div class="status-detail-heading">${backLink}<h2 id="status-detail-title" tabindex="-1">${label(this.kind)}</h2></div>
        ${data ? `<div class="status-updated muted">${updated}<button type="button" class="btn-plain" id="status-window-info" aria-label="${windowText}"><wa-icon name="circle-info" aria-hidden="true"></wa-icon></button><wa-tooltip for="status-window-info">${windowText}</wa-tooltip></div>` : ""}
      </div>`
          : ""
      }
      ${this.error ? loadError(this.error, { partial: Boolean(data) }) : ""}
      ${
        !data
          ? this.error
            ? ""
            : `<p role="status">${label(this.loading ? "loading" : "noData")}</p>`
          : `
      ${this.kind ? this.details() : `<p class="muted">${updated}</p><h2>${label("health")}</h2><div class="status-list">${row("network", percent(data.network.percent), data.network.state)}${row("analysis", percent(data.analysis.percent), data.analysis.state)}</div><p class="muted">${e(t("admin.status.pending", { count: data.pending }))}</p><h2>${label("activity")}</h2><div class="status-list">${activities.map((kind) => row(kind, kind === "duplicates" && !data.duplicatesAvailable && !total(kind) ? label("unavailable") : number(total(kind)))).join("")}</div>`}`
      }
      </section>`
      }
      <dialog class="status-dialog" aria-label="${label("preview")}"><button type="button" class="btn-secondary" id="status-close">${label("close")}</button><div class="status-preview-body"></div></dialog></section>`;
    if (this.kind === "checks") this.closest("admin-app")?.filters.draw();
    if (focus)
      this.querySelector(`#${CSS.escape(focus)}`)?.focus({
        preventScroll: true,
      });
    for (const strip of this.querySelectorAll(".status-filmstrip"))
      strip.scrollLeft = scrolls.get(strip.dataset.site) || 0;
    this.observer?.disconnect();
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries)
          if (entry.isIntersecting) {
            this.observer.unobserve(entry.target);
            const id = entry.target.dataset.load;
            if (!this.pages.get(id)?.error) this.loadSite(id);
          }
      },
      { rootMargin: "100px" },
    );
    this.querySelectorAll("[data-autoload]").forEach((el) =>
      this.observer.observe(el),
    );
  }
  details() {
    const kind = this.kind,
      data = this.data;
    const sort = this.sorts.get(kind) || "name";
    const metric = (site) =>
      kind === "analysis"
        ? (site.analysis.percent ?? -1)
        : site.counts.submissions;
    const sites = [...data.sites].sort((a, b) => {
      const difference = sort === "name" ? 0 : metric(a) - metric(b);
      return (
        (sort === "ascending" ? difference : -difference) ||
        a.name.localeCompare(b.name)
      );
    });
    const options = [
      ["name", "siteName"],
      ["descending", kind === "analysis" ? "highest" : "mostSubmissions"],
      ["ascending", kind === "analysis" ? "lowest" : "fewestSubmissions"],
    ];
    return `${kind === "duplicates" && !data.duplicatesAvailable ? `<p>${label("unavailable")}</p>` : ""}
    <wa-select id="status-sort" label="${label("sort")}" value="${sort}">${options.map(([value, key]) => `<wa-option value="${value}" ${sort === value ? "selected" : ""}>${label(key)}</wa-option>`).join("")}</wa-select>
    ${kind === "checks" ? `<div class="status-filters" aria-label="${label("checkFilter")}">${["all", "unfinished", "finished"].map((value) => `<button type="button" class="btn-secondary" id="status-filter-${value}" data-filter="${value}" aria-pressed="${this.filter === value}">${label(value)}</button>`).join("")}</div>` : ""}
    <div class="status-list">${
      sites
        .map(
          (
            site,
          ) => `<article class="status-site"><div class="status-site-heading"><div class="status-site-identity"><h3>${e(site.name)}</h3>${site.providerName ? `<small class="muted">${e(site.providerName)}</small>` : ""}</div><span>${kind === "analysis" ? percent(site.analysis.percent) : number(kind === "network" ? site.counts.submissions : kind === "checks" && this.filter !== "all" ? site.checks[this.filter] : site.counts[kind])}</span>${["network", "analysis"].includes(kind) ? sparkline(site[kind === "network" ? "submissionHours" : "analysisHours"], kind === "analysis" ? 100 : Math.max(1, ...sites.flatMap((s) => s.submissionHours))) : ""}</div>
      ${kind === "analysis" ? `<p>${e(t("admin.status.analysisCounts", { succeeded: site.succeeded, failed: site.failed, pending: site.pending }))}</p>` : ""}
      ${
        kind === "checks"
          ? `<p>${["unfinished", "finished"]
              .filter((state) => this.filter === "all" || this.filter === state)
              .map((state) => `${label(state)}: ${site.checks[state]}`)
              .join(" · ")}</p>`
          : ""
      }
      ${["issues", "actions", "deletions"].includes(kind) ? this.groups(site.groups[kind], kind) : ""}
      ${["submissions", "duplicates"].includes(kind) ? this.entries(site) : ""}</article>`,
        )
        .join("") || `<p>${label("noSites")}</p>`
    }</div>`;
  }
  groups(groups, kind) {
    const entries = Object.entries(groups);
    return entries.length
      ? `<ul>${entries.map(([category, count]) => `<li>${e(t(`admin.status.category.${category.replaceAll("_", "-")}`) === `admin.status.category.${category.replaceAll("_", "-")}` ? rulebookText(category, "rulebook.category") : t(`admin.status.category.${category.replaceAll("_", "-")}`))} <strong>${count}</strong></li>`).join("")}</ul>`
      : `<p>${label(`empty.${kind}`)}</p>`;
  }
  entries(site) {
    if (!site.counts[this.kind]) return `<p>${label(`empty.${this.kind}`)}</p>`;
    const page = this.pages.get(site.siteId);
    return `<div class="status-filmstrip" data-site="${e(site.siteId)}" tabindex="0" aria-label="${label(this.kind)}">${(page?.entries || []).map((row, i) => `<button class="btn-secondary status-tile" id="status-entry-${e(site.siteId)}-${i}" data-preview="${e(row.id)}" data-site="${e(site.siteId)}" type="button">${this.kind === "duplicates" ? label("duplicatePair") : row.url ? `<img loading="lazy" src="${e(row.url)}" alt="${label("photo")}">` : `<span>${row.unavailable ? label("mediaUnavailable") : e(row.text)}</span>`}<small>${e(formatTime(row.at))}</small></button>`).join("")}${!page?.complete ? `<button class="btn-secondary" type="button" data-load="${e(site.siteId)}" ${page?.error ? "" : "data-autoload"}>${label(page?.error ? "retry" : "loadMore")}</button>` : ""}</div>`;
  }
}
customElements.define("system-status-view", SystemStatus);
