import { t } from "../../frontend/src/i18n/i18n.js";
import { escapeHtml as e } from "./dom.js";
import { adminApi } from "./services/admin-api.js";

const label = (key, values = {}) =>
  e(t("admin.status.recovery." + key, values));
const button = (id, key, variant = "secondary") =>
  `<button type="button" class="btn-${variant}" data-step="${id}">${label(key)}</button>`;
const ref = (key, value) =>
  value ? `<dt>${label(key)}</dt><dd><code>${e(value)}</code></dd>` : "";
const target = (item) =>
  `<dl>${ref("site", item.siteId)}${ref("task", item.taskId)}${ref("source", item.sourceRequestId)}${ref("sr", item.srNum)}${ref("service", item.serviceCode)}${ref("artifact", item.artifactId)}</dl>`;

/** A decision is confirmed against the exact server preview. Nothing in
 * this dialog resubmits a failed request or contacts the City directly. */
export async function openRecovery(inbox, item) {
  const dialog = document.createElement("dialog");
  dialog.className = "status-dialog recovery-dialog";
  dialog.setAttribute("aria-labelledby", "decision-heading");
  const scope = { siteId: item.siteId, taskId: item.taskId };
  let busy = false,
    options,
    draft;
  const render = (key, content, values = {}) => {
    dialog.innerHTML = `<div class="recovery-heading"><h2 id="decision-heading" tabindex="-1">${label(key, values)}</h2>
    <button type="button" class="btn-icon" data-step="dismiss" aria-label="${e(t("common.close"))}"><wa-icon name="xmark" aria-hidden="true"></wa-icon></button></div>${content}
    <p role="alert"></p>`;
    dialog.querySelector("h2").focus();
  };
  const error = (key) => {
    dialog.querySelector('[role="alert"]').textContent = t(
      "admin.status.recovery." + key,
    );
  };
  const request = async (body, done) => {
    if (busy) return;
    busy = true;
    dialog.setAttribute("aria-busy", "true");
    try {
      if (body.mode === "apply") {
        // Bind the click to the current task, action and SR before writing.
        const preview = await adminApi.recover311({
          ...scope,
          ...body,
          mode: "preview",
        });
        if (!dialog.isConnected) return;
        body.confirmation = preview.confirmation;
      }
      const data = await adminApi.recover311({ ...scope, ...body });
      if (dialog.isConnected) done(data);
    } catch (err) {
      if (!dialog.isConnected) return;
      if (err.message === "sr_identity_unconfirmed")
        return error("linkMismatch");
      if (err.message === "sr_lookup_unavailable")
        return error("linkUnavailable");
      if (body.confirmation || err.status === 409) {
        render("review", "");
        error(err.status === 409 ? "changed" : "uncertain");
      } else error("readError");
    } finally {
      busy = false;
      dialog.removeAttribute("aria-busy");
    }
  };
  const actionLabel = (action) =>
    action === "photo" && options.reconcilePhoto ? "checkPhoto" : action;
  function choose() {
    const actions = options.actions.filter((action) => action !== "defer");
    const choices = actions
      .map((action) =>
        button(
          "choose-" + action,
          "decision." + actionLabel(action),
          action === "photo" ? "danger" : "secondary",
        ),
      )
      .join("");
    render(
      "review",
      `<p>${e(item.siteName)} · ${e(t("admin.status.recovery.jobs", { count: options.jobIds.length }))}</p>
    ${target(options)}${choices ? `<div class="recovery-actions">${choices}</div>` : `<p>${label("restricted")}</p>`}`,
    );
  }
  function edit(action) {
    render(
      "confirmTitle",
      `<p>${label("effect." + actionLabel(action))}</p>
      ${target(options)}
      ${action === "link" ? `<wa-input id="decision-sr" label="${label("sr")}" required></wa-input>` : ""}
      <div class="recovery-actions"><button type="button" class="btn-secondary" data-step="cancel">${e(t("common.cancel"))}</button>${button("apply", "confirm." + actionLabel(action), "danger")}</div>`,
      { action: t("admin.status.recovery.decision." + actionLabel(action)) },
    );
    draft = { action, version: options.version };
  }
  dialog.onclick = async (event) => {
    const step = event.target.closest("[data-step]")?.dataset.step;
    if (!step || busy) return;
    if (step === "dismiss" || step === "cancel") return dialog.close();
    if (step.startsWith("choose-")) return edit(step.slice(7));
    if (step === "apply") {
      draft.srNum = (dialog.querySelector("#decision-sr")?.value || "").trim();
      if (draft.action === "link" && !/^[1-9][0-9]{5,19}$/.test(draft.srNum))
        return error("invalid");
      return request({ ...draft, mode: "apply" }, (data) => {
        dialog.close();
        inbox.decisionSaved(item, data);
      });
    }
  };
  dialog.addEventListener("cancel", (event) => {
    if (busy) event.preventDefault();
  });
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  inbox.append(dialog);
  render("review", `<p>${e(t("admin.status.loading"))}</p>`);
  dialog.showModal();
  await request({ mode: "options" }, (data) => {
    options = data;
    if (
      JSON.stringify(data.jobIds.slice().sort()) !==
      JSON.stringify(
        (item.activeJobIds || item.timeline.map((j) => j.id)).slice().sort(),
      )
    ) {
      render("review", "");
      error("changed");
      return;
    }
    choose();
  });
}
