import { t } from "../../../../frontend/src/i18n/i18n.js";
import { formatDateTime } from "../../../../frontend/src/i18n/dates.js";
import { escapeHtml as h } from "../../dom.js";
import { normalizeTrainingValue } from "../../../../backend/src/lib/training-details.js";
import { adminApi } from "../../services/admin-api.js";
import "./training-attendance.css";

const tr = (key, values) => h(t(`training.${key}`, values));
const date = (value) => h(formatDateTime(value, { dateStyle: "medium" }));

function progressTable(rows, kind) {
  const sites = kind === "sites";
  return `<div data-training-progress-table><table${sites ? ` aria-label="${h(t("admin.directory.sites"))}"` : ""}>
    ${sites ? "" : `<caption>${tr("providerProgress")}</caption>`}
    <thead><tr>
      <th scope="col">${tr(sites ? "siteName" : "provider")}</th>
      <th scope="col"><button type="button" class="btn-plain" data-sort-count><span>${tr("checkInCount")}</span><span class="training-progress-sort-arrow" aria-hidden="true">↕</span></button></th>
      <th scope="col">${tr("lastCheckInDate")}</th>
    </tr></thead>
    <tbody>${rows
      .map(
        (
          row,
        ) => `<tr data-count="${row.count}" data-search="${h(normalizeTrainingValue([row.name, row.providerName].filter(Boolean).join(" ")))}">
      <th scope="row"><a href="${sites ? `/sites/${encodeURIComponent(row.siteId)}` : `/training?view=progress&amp;provider=${encodeURIComponent(row.providerId)}`}" data-route>${h(row.name)}</a>
        ${sites && row.providerName ? `<span class="muted"> · ${h(row.providerName)}</span>` : ""}</th>
      <td>${row.count}</td>
      <td>${row.latest ? date(row.latest) : `<span aria-hidden="true">—</span><span class="visually-hidden">${tr("noLinkedCheckIns")}</span>`}</td>
    </tr>`,
      )
      .join("")}</tbody>
  </table><p data-progress-no-matches role="status" hidden>${tr("noProgressMatches")}</p></div>`;
}

export function bindTrainingProgress(root) {
  for (const table of root.querySelectorAll("[data-training-progress-table]")) {
    const button = table.querySelector("[data-sort-count]");
    const header = button.closest("th");
    const body = table.querySelector("tbody");
    button.addEventListener("click", () => {
      const ascending = header.getAttribute("aria-sort") === "descending";
      header.setAttribute("aria-sort", ascending ? "ascending" : "descending");
      button.querySelector("[aria-hidden]").textContent = ascending ? "↑" : "↓";
      body.append(
        ...Array.from(body.querySelectorAll("tr")).sort(
          (a, b) =>
            (Number(a.dataset.count) - Number(b.dataset.count)) *
              (ascending ? 1 : -1) ||
            a.dataset.search.localeCompare(b.dataset.search),
        ),
      );
    });
    const search = table.previousElementSibling;
    if (!search?.matches("[data-progress-search]")) continue;
    const applySearch = () => {
      const query = normalizeTrainingValue(search.value);
      let matches = 0;
      for (const row of body.querySelectorAll("tr")) {
        row.hidden = !row.dataset.search.includes(query);
        if (!row.hidden) matches++;
      }
      table.querySelector("[data-progress-no-matches]").hidden = matches > 0;
    };
    search.value = new URLSearchParams(location.search).get("q") ?? "";
    applySearch();
    search.addEventListener("input", () => {
      applySearch();
      const query = new URLSearchParams(location.search);
      if (search.value.trim()) query.set("q", search.value.trim());
      else query.delete("q");
      history.replaceState(history.state, "", location.pathname + "?" + query);
      search.dispatchEvent(
        new CustomEvent("page-rendered", {
          bubbles: true,
          detail: location.pathname + location.search,
        }),
      );
    });
  }
}

export function trainingProgressView(progress, providerId) {
  if (!progress) return "";
  const { providers = [], sites = [] } = progress;
  const siteTable = `<wa-input data-progress-search type="search" with-clear label="${tr("searchProgressSites")}"></wa-input>
    ${progressTable(sites, "sites")}`;
  if (!providers.length && !sites.length) return `<p>${tr("noProgress")}</p>`;
  if (providerId && providers.length) {
    const [provider] = providers;
    return `<h2>${h(provider.name)}</h2>
      <p>${tr("peopleCheckedIn", { count: provider.count })}</p>
      ${
        provider.people.length
          ? `<ul>${provider.people
              .sort(
                (a, b) =>
                  b.latest.localeCompare(a.latest) ||
                  a.name.localeCompare(b.name),
              )
              .map(
                (person) =>
                  `<li><a href="/managers/${encodeURIComponent(person.personId)}" data-route>${h(person.name)}</a> · ${date(person.latest)}</li>`,
              )
              .join("")}</ul>`
          : ""
      }
      ${siteTable}`;
  }
  return `${siteTable}${providers.length ? progressTable(providers, "providers") : ""}`;
}

function trainedIndicator(trained) {
  return `<span class="training-attendance-status" data-trained="${trained}">
    <wa-icon name="${trained ? "check" : "xmark"}" aria-hidden="true"></wa-icon>
    ${tr(trained ? "trained" : "notTrained")}
  </span>`;
}

class TrainingAttendance extends HTMLElement {
  async connectedCallback() {
    if (this.firstChild) return;
    this.innerHTML = `<span role="status">${tr("loadingAttendance")}</span>`;
    try {
      const { attendance } = await adminApi.trainingAttendance(
        this.dataset.personId,
      );
      this.innerHTML = attendance.length
        ? `<details class="training-attendance-disclosure">
            <summary>${trainedIndicator(true)}<wa-icon class="training-attendance-chevron" name="chevron-right" aria-hidden="true"></wa-icon></summary>
            <ul>${attendance
              .map(
                (entry) =>
                  `<li><a href="/training/${encodeURIComponent(entry.sessionId)}?view=attendance" data-route>${h(entry.name)}</a> · ${date(entry.checkedInAt)}</li>`,
              )
              .join("")}</ul>
          </details>`
        : trainedIndicator(false);
    } catch {
      this.innerHTML = `<span role="status">${tr("loadError")}</span>`;
    }
  }
}

customElements.define("training-attendance", TrainingAttendance);

/** @param {string | undefined} personId */
export function trainingAttendancePanel(personId) {
  return personId
    ? `<training-attendance data-person-id="${h(personId)}"></training-attendance>`
    : trainedIndicator(false);
}
