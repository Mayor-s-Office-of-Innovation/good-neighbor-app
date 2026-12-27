import "@awesome.me/webawesome/dist/components/textarea/textarea.js";
import { homeTaskStatus, homeTabForStatus } from "../domain/home-tasks.js";
import { readTaskStatusOverrides } from "../state/task-status-overrides.js";
import { getSite } from "../db.js";
import { readSiteExceptions, saveSiteException } from "../services/api.js";
import { t } from "../i18n/i18n.js";
import { navigate } from "../router.js";
import { escapeHtml as esc, escapeAttr } from "../lib/html.js";
import "./issue-exceptions.css";

const label = (key, params = {}) => esc(t("exceptions." + key, params));
const source = (p) => ({
  checkId: p.checkId,
  artifactId: p.artifactId,
  conditionId: p.conditionId,
  taskId: p.taskId || undefined,
});
export async function previewException(problem) {
  const site = (await getSite())?.siteId;
  if (!site) return null;
  return {
    ...(await saveSiteException({ ...source(problem), preview: true }, site)),
    site,
  };
}
export function frame(image) {
  return `<div class="exception-frame"><img draggable="false" alt="${escapeAttr(t("exceptions.photo"))}" src="${escapeAttr(image)}"><span hidden><i></i></span></div>`;
}
export function draw(frame, box) {
  const marker = frame.querySelector("span");
  marker.hidden = !box;
  if (box)
    Object.assign(marker.style, {
      left: box.x * 100 + "%",
      top: box.y * 100 + "%",
      width: box.width * 100 + "%",
      height: box.height * 100 + "%",
    });
}
function regionEditor(root, onSelect) {
  const whole = root.querySelector("[data-reset]");
  const frame = root.querySelector(".exception-frame");
  frame.setAttribute("role", "group");
  frame.setAttribute("aria-label", t("exceptions.keys"));
  // undefined means undecided, null explicitly selects the whole photo.
  let box,
    drag = null;
  const clamp = (v, max = 1) => Math.min(max, Math.max(0, v));
  function update(value) {
    box = value;
    draw(frame, box);
    whole.setAttribute("aria-pressed", String(box === null));
    onSelect();
  }
  frame.onkeydown = (event) => {
    const delta = {
      ArrowUp: [0, -0.02],
      ArrowDown: [0, 0.02],
      ArrowLeft: [-0.02, 0],
      ArrowRight: [0.02, 0],
    }[event.key];
    if (!delta || !root.classList.contains("review")) return;
    event.preventDefault();
    const [dx, dy] = delta;
    const { x, y, width, height } = box || {
      x: 0.25,
      y: 0.25,
      width: 0.5,
      height: 0.5,
    };
    update(
      event.shiftKey
        ? {
            x,
            y,
            width: Math.max(0.02, clamp(width + dx, 1 - x)),
            height: Math.max(0.02, clamp(height + dy, 1 - y)),
          }
        : {
            x: clamp(x + dx, 1 - width),
            y: clamp(y + dy, 1 - height),
            width,
            height,
          },
    );
  };
  whole.onclick = () => update(box === null ? undefined : null);
  function point(e) {
    const r = frame.getBoundingClientRect();
    return {
      x: clamp((e.clientX - r.left) / r.width),
      y: clamp((e.clientY - r.top) / r.height),
    };
  }
  frame.onpointerdown = (e) => {
    if (!e.isPrimary || e.button !== 0 || !root.classList.contains("review"))
      return;
    frame.setPointerCapture(e.pointerId);
    drag = {
      ...point(e),
      id: e.pointerId,
      move: e.target.matches("span") ? box : null,
    };
    if (e.target.matches("i") && box)
      Object.assign(drag, { x: box.x, y: box.y });
  };
  frame.onpointermove = (e) => {
    if (drag?.id !== e.pointerId) return;
    const { x, y } = point(e),
      b = drag.move;
    if (b)
      update({
        ...b,
        x: clamp(b.x + x - drag.x, 1 - b.width),
        y: clamp(b.y + y - drag.y, 1 - b.height),
      });
    else if (Math.abs(x - drag.x) > 0.01 && Math.abs(y - drag.y) > 0.01)
      update({
        x: Math.min(x, drag.x),
        y: Math.min(y, drag.y),
        width: Math.abs(x - drag.x),
        height: Math.abs(y - drag.y),
      });
  };
  frame.onlostpointercapture = () => {
    drag = null;
  };
  return () => box;
}

export function bindException(dialog, problem, result) {
  const find = (s) => dialog.querySelector(s);
  const confirm = find("#analysis-delete-confirm"),
    cancel = find('.analysis-dialog__actions button[type="submit"]'),
    selected = find("[data-delete-selected]"),
    copy = find("#analysis-delete-copy"),
    title = find("h2"),
    error = find("#analysis-delete-error");
  const editor = document.createElement("div");
  editor.dataset.exceptionEditor = "";
  copy.after(editor);
  if (!result.eligible) {
    if (result.imageUnavailable)
      editor.textContent = t("exceptions.unavailable");
    else editor.remove();
    return;
  }
  const initial = {
    title: title.textContent,
    button: confirm.textContent,
    hidden: confirm.hidden,
    disabled: confirm.disabled,
  };
  const fullTargets = problem.deletionTargets;
  const group = problem.scopeKind === "group";
  const fallback = selected && confirm.disabled;
  if (selected && !group && !fallback) selected.hidden = true;
  editor.innerHTML = `<div data-draw hidden><p>${label("definition")}</p><p>${label("draw")}</p></div>${frame(result.image)}
    <div data-review hidden>
      <button type="button" class="btn-outline" aria-pressed="false" data-reset>${label("reset")}</button>
      <wa-textarea rows="2" maxlength="500" label="${label("why")}" placeholder="${label("example")}"></wa-textarea>
      <p data-summary hidden></p>
    </div>${result.shadow ? `<p>${label("shadow")}</p>` : ""}`;
  const region = regionEditor(editor, () => {
    if (reviewing && !busy) confirm.disabled = region() === undefined;
  });
  const review = find("[data-review]");
  const flag = document.createElement("button");
  flag.type = "button";
  flag.className =
    "btn-outline analysis-dialog__button analysis-dialog__button--outline";
  flag.dataset.flag = "";
  flag.textContent = t("exceptions.flag");
  confirm.after(flag);
  const flagGroup =
    group && problem.canMarkGroup !== false
      ? /** @type {HTMLButtonElement} */ (flag.cloneNode(false))
      : null;
  if (flagGroup) {
    flagGroup.textContent = t("exceptions.flagGroup");
    flag.after(flagGroup);
  }
  if (group) confirm.textContent = t("exceptions.group");
  const back = document.createElement("button");
  back.type = "button";
  const header = document.createElement("header");
  header.className = "exception-review-header";
  back.className = "btn-circle-close";
  back.dataset.exceptionBack = "";
  back.setAttribute("aria-label", t("common.back"));
  back.innerHTML = '<wa-icon name="chevron-left" aria-hidden="true"></wa-icon>';
  header.append(back);
  const body = find(".analysis-dialog__copy");
  const notice = document.createElement("p");
  notice.className = "exception-review-notice";
  notice.textContent = t("exceptions.removeInfo");
  function leaveReview() {
    body.prepend(title);
    header.remove();
    notice.remove();
    body.scrollTop = 0;
  }
  const controller = new AbortController(),
    signal = controller.signal;
  // All three hosts reuse the dialog and confirm button for different cards.
  const ownsDialog = () =>
    !signal.aborted && dialog.open && dialog.contains(editor);
  let reviewing = false,
    busy = false,
    selectedOnly = false,
    attempt;
  flag.onclick = () => {
    selectedOnly = Boolean(
      group || fallback || problem.deletionMode === "selected",
    );
    step(true);
  };
  if (flagGroup)
    flagGroup.onclick = () => {
      selectedOnly = false;
      step(true);
    };
  function step(next) {
    if (next) {
      // Selected-only may have been chosen after the preview finished.
      initial.button = confirm.textContent;
      initial.disabled = confirm.disabled;
      initial.hidden = confirm.hidden;
    }
    reviewing = next;
    editor.classList.toggle("review", next);
    confirm.classList.toggle("analysis-dialog__button--danger", !next);
    confirm.classList.toggle("analysis-dialog__button--ink", next);
    flag.hidden = next;
    if (flagGroup) flagGroup.hidden = next;
    find(".exception-frame").tabIndex = next ? 0 : -1;
    review.hidden = !next;
    find("[data-draw]").hidden = !next;
    if (next) {
      body.before(header);
      header.append(title);
      if (!result.shadow) confirm.before(notice);
      body.scrollTop = 0;
    } else leaveReview();
    cancel.hidden = next;
    if (selected) selected.hidden = next || (!group && !fallback);
    confirm.hidden = next ? false : initial.hidden;
    confirm.disabled = next ? region() === undefined : initial.disabled;
    title.textContent = next ? t("exceptions.flag") : initial.title;
    copy.hidden = next;
    error.hidden = true;
    if (next) {
      confirm.textContent = t("exceptions.save");
      const targets = selectedOnly ? [] : fullTargets || [];
      find("[data-summary]").hidden = targets.length <= 1;
      if (targets.length > 1) {
        const overrides = readTaskStatusOverrides();
        const now = new Date();
        const tabs = targets.map((task) =>
          homeTabForStatus(homeTaskStatus(task, overrides[task.taskId], now)),
        );
        find("[data-summary]").textContent = t("exceptions.count", {
          count: targets.length,
          progress: tabs.filter((tab) => tab === "in_progress").length,
          history: tabs.filter((tab) => tab === "history").length,
        });
      }
    } else confirm.textContent = initial.button;
    dialog.scrollTop = 0;
    title.tabIndex = -1;
    title.focus();
  }
  back.onclick = () => step(false);
  dialog.addEventListener(
    "cancel",
    (e) => {
      if (busy) e.preventDefault();
    },
    { signal },
  );
  dialog.addEventListener(
    "close",
    () => {
      controller.abort();
      confirm.classList.replace(
        "analysis-dialog__button--ink",
        "analysis-dialog__button--danger",
      );
      editor.remove();
      leaveReview();
      flag.remove();
      flagGroup?.remove();
      cancel.hidden = false;
      copy.hidden = false;
      confirm.hidden = false;
      confirm.disabled = false;
    },
    { once: true },
  );
  dialog.addEventListener(
    "click",
    async (e) => {
      if (problem.exceptionSaved) return;
      if (busy) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (!reviewing || e.target !== confirm) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (region() === undefined) return;
      const targets = selectedOnly
        ? (problem.selectedTargets ??
          problem.deletionTargets?.filter((t) => t.taskId === problem.taskId))
        : fullTargets;
      const payload = {
        ...source(problem),
        mode: selectedOnly ? "selected" : undefined,
        expectedTaskIds: targets?.map((t) => t.taskId),
        groupVersion: selectedOnly ? undefined : problem.groupVersion,
        sourceVersion: result.sourceVersion,
        region: region(),
        explanation: find("wa-textarea").value || "",
      };
      const key = JSON.stringify(payload);
      if (attempt?.key !== key) attempt = { key, id: crypto.randomUUID() };
      busy = true;
      confirm.disabled = true;
      editor.inert = true;
      back.disabled = true;
      error.hidden = true;
      try {
        const saved = await saveSiteException(
          { ...payload, operationId: attempt.id },
          result.site,
        );
        if (!ownsDialog()) return;
        if (saved?.exceptionId !== attempt.id || saved.status !== "active")
          throw new Error("Unconfirmed save");
        problem.exceptionSaved = true;
        problem.deletionTargets = targets;
        if (selectedOnly) problem.deletionMode = "selected";
        else delete problem.deletionMode;
        confirm.disabled = false;
        confirm.click();
      } catch (err) {
        if (!ownsDialog()) return;
        error.hidden = false;
        error.textContent = t(
          err?.status === 409
            ? "analysis.deleteDialog.groupChanged"
            : "exceptions.failed",
        );
        error.scrollIntoView({ block: "nearest" });
      } finally {
        busy = false;
        if (ownsDialog()) confirm.disabled = false;
        editor.inert = false;
        back.disabled = false;
      }
    },
    { capture: true, signal },
  );
}

export async function appliedDetails(details) {
  const site = (await getSite())?.siteId;
  if (!site) return;
  for (const row of details.querySelectorAll("[data-applied-id]")) {
    const id = row.dataset.appliedId;
    row.querySelector("button").onclick = () =>
      navigate("/issue-exceptions/" + encodeURIComponent(id));
    try {
      const result = await readSiteExceptions(
        "/" + encodeURIComponent(id) + "?thumbnail=1",
        site,
      );
      if (!details.open || !details.isConnected) return;
      row.querySelector("span").textContent = result.explanation || "";
      row.querySelector("img")?.remove();
      if (result.image) {
        const img = new Image();
        img.src = result.image;
        img.alt = t("exceptions.photo");
        row.prepend(img);
      }
    } catch {
      /* Retain the historical label offline. */
    }
  }
}
