// Directory actions, keyed by event type and control selector.
// <admin-directory-page> listens once per event type, so a redraw can't drop or double a handler.
import { providerManagerValues } from "../provider/provider-manager-dialog.js";
import { providerManagerPath } from "../../provider-manager-directory.js";
import { saveWithFeedback } from "../../save-feedback.js";
import { notifyAdmin } from "../../action-feedback.js";
import { navigate } from "../../router.js";
import { addExtension, removeExtension } from "../../phone-extension.js";
import { adminApi } from "../../services/admin-api.js";
import { asForm } from "../../dom.js";
import {
  change311Batch,
  click311Batch,
  reset311Preview,
} from "./site-311-batch.js";

/**
 * @typedef {import("./directory-page.js").DirectoryPageElement} DirectoryPageElement
 * @typedef {(page: DirectoryPageElement, control: HTMLElement, event: Event) => void} DirectoryAction
 */

/** @param {DirectoryPageElement} page @param {HTMLElement} button */
const click311 = (page, button) =>
  void click311Batch(page, page.view(), adminApi, page.catalog, button);

/** @type {Record<string, Record<string, DirectoryAction>>} */
export const directoryEvents = {
  cancel: {
    "[data-provider-manager-dialog]": (page, dialog, event) => {
      if (dialog.querySelector('form[data-saving="true"]'))
        event.preventDefault();
    },
  },
  close: {
    "[data-provider-manager-dialog]": (page, dialog) => {
      dialog.querySelector("form")?.reset();
      dialog.querySelector("[data-form-save-error]")?.remove();
    },
  },
  click: {
    "[data-add-provider-manager]": (page) =>
      page.querySelector("#add-provider-manager-dialog")?.showModal(),
    "[data-close-dialog]": (page, button) => button.closest("dialog")?.close(),
    "[data-add-extension]": (page, button) => addExtension(button),
    "[data-remove-extension]": (page, button) => removeExtension(button),
    "#clear-directory-search": (page) => {
      const input = /** @type {any} */ (
        page.querySelector("#directory-search-input")
      );
      input.value = "";
      input.focus();
      void page.searchDirectory();
    },
    "[data-open-311-list]": click311,
    "[data-close-311-list]": click311,
    "[data-preview-311]": click311,
    "[data-save-311]": click311,
    "[data-discard-311]": click311,
    "[data-review-311]": click311,
  },
  submit: {
    "[data-provider-manager-form]": (page, control, event) => {
      event.preventDefault();
      if (!page.session.capabilities.manageProviderManagers) return;
      const form = asForm(control);
      const data = new FormData(form);
      const providerId = String(data.get("provider-id") || "");
      if (!providerId || !form.reportValidity()) return;
      const visit = page.visit;
      void saveWithFeedback(form, async () => {
        const { manager } = await adminApi.createProviderManager(
          providerId,
          providerManagerValues(form, data),
        );
        page.catalog.invalidate("managers");
        notifyAdmin("admin.toast.providerManagerCreated");
        if (visit !== page.visit) return;
        form.closest("dialog")?.close();
        navigate(providerManagerPath(providerId, manager.membershipId));
      });
    },
    "#directory-search": (page, form, event) => {
      event.preventDefault();
      void page.searchDirectory();
    },
  },
  input: {
    "[data-311-input], [data-311-mode]": (page) => reset311Preview(page),
    "#directory-search-input": (page) => {
      if (!page.composing) page.scheduleSearch();
    },
  },
  compositionstart: {
    "#directory-search-input": (page) => {
      page.composing = true;
      page.directorySearchDebounce?.cancel();
    },
  },
  compositionend: {
    "#directory-search-input": (page) => {
      page.composing = false;
      page.scheduleSearch();
    },
  },
  change: {
    "[data-311-mode]": (page) => reset311Preview(page),
    "#site-directory-filters": (page, form) => page.filterSites(asForm(form)),
    "#manager-directory-filters": (page, form) =>
      page.filterManagers(asForm(form)),
    "[data-site-311]": (page, checkbox) =>
      change311Batch(page.view(), /** @type {any} */ (checkbox)),
  },
};
