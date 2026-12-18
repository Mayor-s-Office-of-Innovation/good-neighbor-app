import { actionRequired } from "../../action-required.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import {
  normalizeTrainingValue,
  sameTrainingProvider,
  requiresTrainingSite,
} from "../../../../backend/src/lib/training-details.js";
import { escapeHtml as h } from "../../dom.js";
import { controlValue, showFormSaveError } from "../../form-state.js";
import { addExtension, removeExtension } from "../../phone-extension.js";
import { adminApi } from "../../services/admin-api.js";
import { upsertRecord, withSaveFeedback } from "../../save-feedback.js";
import { providerNameField } from "../provider/provider.templates.js";
import { adminErrorMessage } from "../../admin-error-messages.js";
import { bindAddressLookup } from "../site/address-lookup.js";
import { bindNewSitePublicPhone } from "../site/new-site-public-phone.js";
import { newSiteRecordValues } from "../site/new.actions.js";
import { formatAddressParts } from "../site/site-address.js";
import { newSiteRecordFields } from "../site/new.templates.js";
import { createSiteProgramDialog } from "../site/record.templates.js";
import { siteSaveErrorMessage } from "../site/save-error-messages.js";

import { possibleRecordMatches } from "./attendee-search.js";

const fields = ["siteName", "provider", "program"];
const key = { provider: "providers", program: "programs", siteName: "sites" };
const labels = {
  provider: "training.createProvider",
  program: "admin.programs.createNew",
  siteName: "training.createSite",
};

export function walkInFields() {
  return fields
    .map(
      (field) => `<div data-walk-in-record="${field}" hidden>
    <wa-input type="search" label="${h(t(`training.${field}`))}" autocomplete="off"
      aria-controls="walk-in-${field}-results" data-record-search></wa-input>
    <div role="status" class="muted" data-record-status></div>
    <ul class="training-list" id="walk-in-${field}-results" data-record-results></ul>
    <div class="training-actions" data-record-actions>
      <button type="button" class="btn-secondary" aria-haspopup="dialog" data-record-browse>${h(t("training.browseRecords"))}</button>
      <span data-record-create></span>
    </div>
  </div>`,
    )
    .join("");
}

export function bindWalkInRecords(
  page,
  form,
  directory,
  selected,
  onChange,
  original = {},
) {
  const control = (field) =>
    form.querySelector(`[data-walk-in-record="${field}"] [data-record-search]`);
  const canCreate = () => page.session?.capabilities.createEntities;
  const address = form.querySelector('[name="site"]');
  let siteLookup;
  let siteLookupFailed = false;
  let affiliationSite = selected.siteName;
  function setRecord(field, record) {
    if (record) selected[field] = record;
    else delete selected[field];
    control(field).value = record?.name ?? "";
    render(field);
  }

  const siteStatus = () =>
    control("siteName")
      .closest("[data-walk-in-record]")
      .querySelector("[data-record-status]");
  function cancelSiteLookup() {
    if (!siteLookup) return;
    siteLookup = null;
    siteStatus().textContent = "";
  }

  function choose(field, record) {
    if (field === "program" && !selected.provider) {
      const provider = directory.providers.find(
        (entry) => entry.providerId === record.providerId,
      );
      if (provider) setRecord("provider", provider);
    }
    if (
      field === "provider" &&
      selected.program?.providerId &&
      selected.program.providerId !== record.providerId
    ) {
      setRecord("program", null);
    }
    if (field === "siteName") {
      cancelSiteLookup();
      siteLookupFailed = false;
      affiliationSite = record;
      siteStatus().textContent = "";
      if (address) address.value = "";
    }
    setRecord(field, record);
    control(field).focus();
    if (field === "siteName") void fillSiteAffiliations(record);
    renderDependentActions(field);
    onChange();
  }

  async function fillSiteAffiliations(record) {
    const fillParents = (site, canFill = () => true) => {
      const provider = directory.providers.find(
        (entry) => entry.providerId === site.providerId,
      );
      const program = directory.programs.find(
        (entry) => entry.programId === site.leadProgramId,
      );
      if (site.providerId && canFill("provider"))
        setRecord("provider", provider);
      if (site.leadProgramId && canFill("program"))
        setRecord("program", program);
    };
    fillParents(record);
    if (!address && record.providerId && record.leadProgramId) return;
    const lookup = {
      provider: control("provider").value,
      program: control("program").value,
    };
    siteLookup = lookup;
    const status = siteStatus();
    status.textContent = t(
      address
        ? "training.loadingSiteDetails"
        : "training.loadingSiteAffiliations",
    );
    try {
      // A newly created Site already includes both relationship IDs.
      const site =
        record.providerId &&
        record.leadProgramId &&
        (!address || record.address || record.addressParts)
          ? record
          : (
              await adminApi.getSite(record.siteId, false, "settings")
            ).items.find((item) => item.sk === "#META");
      if (siteLookup !== lookup || !form.isConnected) return;
      if (!site) throw new Error("site_not_found");
      affiliationSite = site;
      if (address)
        address.value = site.addressParts
          ? formatAddressParts(site.addressParts) || site.address || ""
          : site.address || "";
      if (
        (!record.providerId || !record.leadProgramId) &&
        requiresTrainingSite(role.value)
      )
        fillParents(site, (field) => control(field).value === lookup[field]);
    } catch {
      if (siteLookup === lookup) siteLookupFailed = true;
    } finally {
      if (siteLookup === lookup) {
        siteLookup = null;
        status.textContent = siteLookupFailed
          ? t(
              address
                ? "training.siteDetailsUnavailable"
                : "training.siteAffiliationsUnavailable",
            )
          : address && !address.value
            ? t("training.siteAddressMissing")
            : "";
        if (form.isConnected) onChange();
      }
    }
  }

  function matchingRecords(field, query) {
    const records =
      field === "program" && selected.provider
        ? directory.programs.filter(
            (item) => item.providerId === selected.provider.providerId,
          )
        : directory[key[field]];
    const direct = records.filter((item) =>
      normalizeTrainingValue(item.name).includes(query),
    );
    if (!query) return direct;
    const aliases =
      field === "provider"
        ? records.filter((item) => sameTrainingProvider(item.name, query))
        : [];
    return [
      ...new Set([
        ...direct,
        ...aliases,
        ...possibleRecordMatches(records, query),
      ]),
    ];
  }

  function recordLabel(field, item, showProgramProvider = false) {
    const providerName =
      item.providerName ??
      directory.providers.find(
        (provider) => provider.providerId === item.providerId,
      )?.name;
    return [
      item.name,
      (field === "siteName" ||
        showProgramProvider ||
        (field === "program" && !selected.provider)) &&
        providerName,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  function missingCreateParent(field) {
    if (field === "provider") return "";
    if (
      !selected.provider ||
      (field === "siteName" &&
        (!selected.program ||
          selected.program.providerId !== selected.provider.providerId))
    )
      return field === "program"
        ? "training.pickProviderFirst"
        : "training.pickSiteParents";
    return "";
  }

  function renderDependentActions(field) {
    for (const dependent of field === "provider"
      ? ["program", "siteName"]
      : field === "program"
        ? ["siteName"]
        : []) {
      if (!selected[dependent]) render(dependent);
    }
  }

  function offerCreate(field, list, status, query, create, hasMatches) {
    if (!query || !canCreate()) return;
    const missingParent = missingCreateParent(field);
    if (missingParent) {
      if (!hasMatches) status.innerHTML = actionRequired(t(missingParent));
      return;
    }
    appendButton(list, t(labels[field]), create);
  }

  const exactMatch = (field, item, query) =>
    normalizeTrainingValue(item.name) === query &&
    (field !== "siteName" ||
      !selected.provider ||
      item.providerId === selected.provider.providerId);

  function render(field) {
    const wrapper = control(field).closest("[data-walk-in-record]");
    const list = wrapper.querySelector("[data-record-results]");
    const status = wrapper.querySelector("[data-record-status]");
    const createAction = wrapper.querySelector("[data-record-create]");
    createAction.replaceChildren();
    status.textContent = "";
    list.replaceChildren();
    const value = control(field).value.trim();
    const query = normalizeTrainingValue(value);
    if (!query || selected[field]) return;
    const matches = matchingRecords(field, query);
    for (const item of matches.slice(0, 12))
      appendButton(
        list,
        recordLabel(field, item),
        () => choose(field, item),
        "btn-training-row",
      );
    status.textContent = t(
      matches.length
        ? "training.chooseDirectoryRecord"
        : "training.noRecordMatch",
    );
    if (!matches.some((item) => exactMatch(field, item, query)))
      offerCreate(
        field,
        createAction,
        status,
        query,
        () => openCreate(field, value),
        matches.length > 0,
      );
  }

  function openBrowse(field, trigger) {
    const template = document.createElement("template");
    const title = t(`training.browseTitle.${field}`);
    template.innerHTML = `<dialog class="places-modal" aria-labelledby="walk-in-browse-title" data-walk-in-browse-dialog>
      <div class="places-modal__card">
        <div class="training-browse-heading"><h2 id="walk-in-browse-title">${h(title)}</h2>
        <button type="button" class="btn-secondary training-icon-action" data-browse-close aria-label="${h(t("common.cancel"))}"><wa-icon name="xmark" aria-hidden="true"></wa-icon></button></div>
        <wa-input type="search" with-clear aria-label="${h(title)}" autocomplete="off" aria-controls="walk-in-browse-results"></wa-input>
        <p class="muted" role="status" data-browse-status></p>
        <ul id="walk-in-browse-results" class="training-list" data-browse-results></ul>

      </div>
    </dialog>`;
    const dialog = template.content.firstElementChild;
    const search = dialog.querySelector("wa-input");
    if (!selected[field]) search.value = control(field).value ?? "";
    const list = dialog.querySelector("[data-browse-results]");
    const status = dialog.querySelector("[data-browse-status]");
    let focusAfterClose = () => trigger.focus();
    const refresh = () => {
      const value = String(search.value ?? "").trim();
      const query = normalizeTrainingValue(value);
      const matches = matchingRecords(field, query);
      status.textContent = "";
      list.replaceChildren();
      for (const record of matches) {
        appendButton(
          list,
          recordLabel(field, record),
          () => {
            focusAfterClose = () => choose(field, record);
            dialog.close();
          },
          "btn-training-row",
        );
      }
      if (query)
        status.textContent = t(
          matches.length
            ? "training.chooseDirectoryRecord"
            : "training.noRecordMatch",
        );
      if (query && !matches.some((item) => exactMatch(field, item, query)))
        offerCreate(
          field,
          list,
          status,
          query,
          () => {
            focusAfterClose = () => openCreate(field, value);
            dialog.close();
          },
          matches.length > 0,
        );
      list.scrollTop = 0;
    };
    search.addEventListener("input", refresh);
    search.addEventListener("wa-clear", refresh);
    dialog
      .querySelector("[data-browse-close]")
      .addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (form.isConnected) focusAfterClose();
    });
    page.append(dialog);
    dialog.showModal();
    refresh();
    void Promise.resolve(search.updateComplete).then(() => {
      if (dialog.open && dialog.isConnected) search.focus();
    });
  }

  async function reviewDuplicateRecords(field, name) {
    const records =
      field === "program"
        ? (await adminApi.listPrograms()).programs.filter(
            (item) => item.status !== "inactive",
          )
        : (await adminApi.trainingTargets(page.route.id))[key[field]];
    directory[key[field]] = records;
    const matches = possibleRecordMatches(
      field === "program"
        ? records.filter(
            (item) => item.providerId === selected.provider.providerId,
          )
        : records,
      name,
    );
    if (!matches.length) return null;
    if (!form.isConnected) return false;

    const duplicate = matches.some((record) =>
      exactMatch(field, record, normalizeTrainingValue(name)),
    );
    const template = document.createElement("template");
    template.innerHTML = `<dialog class="places-modal" aria-labelledby="training-record-match-title">
      <form class="places-modal__card" method="dialog">
        <h2 id="training-record-match-title">${h(t("training.possibleRecordDuplicate"))}</h2>
        <p>${h(t("training.chooseExistingRecord"))}</p>
        <div class="places-modal__actions">
          ${matches.map((record, index) => `<button type="submit" class="btn-secondary" value="${index}">${h(recordLabel(field, record, true))}</button>`).join("")}
          ${duplicate ? "" : `<button type="submit" class="btn-primary" value="create">${h(t("training.createDifferentRecord"))}</button>`}
          <button type="submit" class="btn-outline" value="cancel">${h(t("common.cancel"))}</button>
        </div>
      </form>
    </dialog>`;
    const confirmation = template.content.firstElementChild;
    page.append(confirmation);
    return new Promise((resolve) => {
      confirmation.addEventListener(
        "close",
        () => {
          const choice = confirmation.returnValue;
          confirmation.remove();
          resolve(choice === "create" ? null : (matches[choice] ?? false));
        },
        { once: true },
      );
      confirmation.showModal();
    });
  }

  function openCreate(field, value) {
    if (!canCreate() || missingCreateParent(field)) {
      render(field);
      return;
    }
    const template = document.createElement("template");
    template.innerHTML =
      field === "program"
        ? createSiteProgramDialog(value)
        : `<dialog class="places-modal" aria-labelledby="training-create-record-title">
        <form class="places-modal__card site-details-form ${field === "siteName" ? "new-record-form" : ""}">
          <h2 id="training-create-record-title">${h(t(labels[field]))}</h2>
          ${field === "provider" ? providerNameField(value) : newSiteRecordFields(selected.provider, selected.program, value)}
          <div class="places-modal__actions">
            <button class="btn-primary" type="submit" ${field === "siteName" ? "data-address-dependent disabled" : ""}>${h(t(labels[field]))}</button>
            <button class="btn-outline" type="button" data-close-dialog>${h(t("common.cancel"))}</button>
          </div>
        </form>
      </dialog>`;
    const dialog = template.content.firstElementChild;
    const create = dialog.querySelector("form");
    page.append(dialog);
    if (field === "siteName") {
      bindAddressLookup(dialog);
      bindNewSitePublicPhone(create);
    }
    dialog.addEventListener("click", (event) => {
      const close = event.target.closest("[data-close-dialog]");
      if (close && create.dataset.saving !== "true") dialog.close();
      const add = event.target.closest("[data-add-extension]");
      if (add) addExtension(add);
      const remove = event.target.closest("[data-remove-extension]");
      if (remove) removeExtension(remove);
    });
    dialog.addEventListener("cancel", (event) => {
      if (create.dataset.saving === "true") event.preventDefault();
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      control(field)?.focus();
    });
    for (const event of ["input", "change"])
      create.addEventListener(event, () =>
        create.querySelector("[data-form-save-error]")?.remove(),
      );
    create.addEventListener("submit", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!create.reportValidity()) return;
      void withSaveFeedback(
        create,
        async () => {
          const siteValues =
            field === "siteName" ? newSiteRecordValues(create) : null;
          const name =
            siteValues?.name ?? controlValue(create, `${field}-name`);
          const existing = await reviewDuplicateRecords(field, name);
          if (existing === false || !form.isConnected) return;
          if (existing) {
            dialog.close();
            choose(field, existing);
            return;
          }
          const result =
            field === "provider"
              ? (await adminApi.createProvider(name)).provider
              : field === "program"
                ? (
                    await adminApi.createProgram({
                      name,
                      providerId: selected.provider.providerId,
                    })
                  ).program
                : (
                    await adminApi.createSite(
                      selected.provider.providerId,
                      siteValues,
                    )
                  ).site;
          const record =
            field === "siteName"
              ? { ...result, providerName: selected.provider.name }
              : result;
          directory[key[field]] = upsertRecord(
            directory[key[field]],
            record,
            {
              siteName: "siteId",
              program: "programId",
              provider: "providerId",
            }[field],
          );
          page.catalog?.invalidate();
          dialog.close();
          if (form.isConnected) choose(field, record);
        },
        {
          savingLabel: t("siteAdmin.edit.saving"),
          onError: (error) =>
            showFormSaveError(
              create,
              field === "siteName"
                ? siteSaveErrorMessage(error)
                : adminErrorMessage(error, t, t("training.saveError")),
            ),
        },
      );
    });
    dialog.showModal();
  }

  for (const field of fields) {
    const input = control(field);
    input.value = selected[field]?.name || original[field] || "";
    const browse = input
      .closest("[data-walk-in-record]")
      .querySelector("[data-record-browse]");
    browse.addEventListener("click", () => openBrowse(field, browse));
    input.addEventListener("input", () => {
      if (selected[field]?.name !== input.value) {
        delete selected[field];
        if (field === "siteName") {
          cancelSiteLookup();
          siteLookupFailed = false;
          affiliationSite = undefined;
          siteStatus().textContent = "";
          if (address)
            address.value =
              input.value === (original.siteName ?? "")
                ? (original.site ?? "")
                : "";
        }
      }
      render(field);
      renderDependentActions(field);
      onChange();
    });
    render(field);
  }
  const role = form.querySelector('[name="role"]');
  const unresolvedField = (field) => !selected[field];
  const syncRequired = () => {
    for (const field of fields) {
      const input = control(field);
      const required =
        field === "provider"
          ? Boolean(role.value)
          : requiresTrainingSite(role.value);
      input.toggleAttribute("required", required);
      input.closest("[data-walk-in-record]").hidden = !required;
      const missing = required && unresolvedField(field);
      input.toggleAttribute("data-training-invalid", missing);
      input.setAttribute("aria-invalid", String(missing));
    }
  };
  const mismatch = document.createElement("p");
  mismatch.className = "muted";
  mismatch.setAttribute("role", "status");
  mismatch.hidden = true;
  mismatch.textContent = t("training.affiliationsInvalid");
  control("siteName").closest("[data-walk-in-record]").append(mismatch);
  if (selected.siteName && requiresTrainingSite(role.value)) {
    void fillSiteAffiliations(selected.siteName);
  }
  return ({ focus = true } = {}) => {
    syncRequired();
    const needsSite = requiresTrainingSite(role.value);
    const conflict = Boolean(
      needsSite &&
        selected.siteName &&
        selected.provider &&
        selected.program &&
        ((affiliationSite?.providerId &&
          affiliationSite.providerId !== selected.provider.providerId) ||
          (affiliationSite?.leadProgramId &&
            affiliationSite.leadProgramId !== selected.program.programId) ||
          (selected.program.providerId &&
            selected.program.providerId !== selected.provider.providerId)),
    );
    mismatch.hidden = !conflict;
    if (conflict) return null;
    if (
      needsSite &&
      siteLookup &&
      (!affiliationSite?.providerId || !affiliationSite?.leadProgramId)
    )
      return null;
    if (address) address.hidden = !needsSite;
    const requiredFields = needsSite ? fields : ["provider"];
    const unresolved = requiredFields.find(unresolvedField);
    if (unresolved) {
      if (focus) control(unresolved).focus();
      return null;
    }
    if (!needsSite)
      return {
        provider: selected.provider.name,
        providerId: selected.provider.providerId,
        program: "",
        programId: "",
        siteName: "",
        siteId: "",
        site: "",
      };
    return {
      ...Object.fromEntries(
        fields.map((field) => [
          field,
          selected[field]?.name ?? control(field).value,
        ]),
      ),
      providerId: selected.provider?.providerId || "",
      programId: selected.program?.programId || "",
      siteId: selected.siteName?.siteId || "",
      ...(address ? { site: address.value } : {}),
    };
  };
}

function appendButton(container, text, onClick, className = "btn-secondary") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = text;
  button.addEventListener("click", onClick);
  if (container.matches("ul")) {
    const item = document.createElement("li");
    item.append(button);
    container.append(item);
  } else container.append(button);
}
