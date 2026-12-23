import { t } from "../../../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "../../dom.js";
import { phoneInput, formInput } from "../../form-fields.js";
import { formValue } from "../../form-state.js";

/** @param {HTMLFormElement} form @param {FormData} data */
export function providerManagerValues(form, data) {
  return {
    ...(form.dataset.personId ? { personId: form.dataset.personId } : {}),
    firstName: formValue(data, "provider-manager-first-name"),
    lastName: formValue(data, "provider-manager-last-name"),
    email: formValue(data, "provider-manager-email"),
    phone: formValue(data, "provider-manager-phone"),
    phoneExtension: formValue(data, "provider-manager-extension"),
  };
}

/** @param {import("../../admin-types.js").AdminProvider[]} [providers] */
export function providerManagerDialog(providers) {
  return `<dialog id="add-provider-manager-dialog" class="places-modal" data-provider-manager-dialog aria-labelledby="add-provider-manager-title">
      <form class="places-modal__card site-details-form" data-provider-manager-form>
        <h2 id="add-provider-manager-title">${escapeHtml(t("admin.providers.addManager"))}</h2>
        ${
          providers
            ? `<wa-select name="provider-id" required label="${escapeHtml(t("admin.breadcrumb.provider"))}" placeholder="${escapeHtml(t("admin.programs.chooseProvider"))}">${providers
                .filter((p) => p.status !== "inactive")
                .map(
                  (p) =>
                    `<wa-option value="${escapeHtml(p.providerId)}">${escapeHtml(p.name)}</wa-option>`,
                )
                .join("")}</wa-select>`
            : ""
        }
        <div class="form-grid">
          ${formInput("provider-manager-first-name", t("admin.programs.firstName"), "", { required: true, autocomplete: "given-name" })}
          ${formInput("provider-manager-last-name", t("admin.programs.lastName"), "", { required: true, autocomplete: "family-name" })}
          ${formInput("provider-manager-email", t("admin.programs.email"), "", { required: true, type: "email", autocomplete: "email" })}
          ${phoneInput("provider-manager-phone", t("admin.programs.phone"), "", { required: true, type: "tel", autocomplete: "tel" })}
        </div>
        <div class="places-modal__actions">
          <button class="btn-primary" type="submit">${escapeHtml(t("admin.providers.addManager"))}</button>
          <button class="btn-outline" type="button" data-close-dialog>${escapeHtml(t("common.cancel"))}</button>
        </div>
      </form>
    </dialog>`;
}
