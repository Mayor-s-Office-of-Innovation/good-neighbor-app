import { isUsPhoneValid } from "../../../../backend/src/lib/us-phone.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";

export function bindNewSitePublicPhone(form) {
  const phone = form.querySelector('wa-input[name="public-contact-phone"]');
  if (!phone) return;
  const validate = () => {
    const valid = isUsPhoneValid(String(phone.value ?? "").trim());
    const hint = valid ? "" : t("common.invalidUsPhone");
    phone.setCustomValidity?.(hint);
    phone.setAttribute("aria-invalid", String(!valid));
    phone.toggleAttribute("data-public-phone-invalid", !valid);
    if (hint) phone.setAttribute("hint", hint);
    else phone.removeAttribute("hint");
    return valid;
  };
  phone.addEventListener("input", validate);
  phone.addEventListener("change", validate);
  form.addEventListener(
    "submit",
    (event) => {
      if (validate()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      phone.focus();
    },
    { capture: true },
  );
}
