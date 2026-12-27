import "@awesome.me/webawesome/dist/components/textarea/textarea.js";
import { homeTaskStatus, homeTabForStatus } from "../domain/home-tasks.js";
import { readTaskStatusOverrides } from "../state/task-status-overrides.js";
import { getSite } from "../db.js";
import { readSiteExceptions, saveSiteException } from "../services/api.js";
import { t } from "../i18n/i18n.js";
import { openOverlayDialog } from "../dialog-history.js";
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
  return `<div class="exception-frame"><img draggable="false" alt="${escapeAttr(t("exceptions.photo"))}" src="${escapeAttr(image)}"><span hidden aria-hidden="true"></span></div>`;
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
  const clear = root.querySelector("[data-clear-region]");
  const photo = root.querySelector(".area-editor .exception-frame");
  const launch = root.querySelector("[data-select-area]");
  const modal = root.querySelector(".area-editor");
  const done = modal.querySelector("[data-area-done]");
  const reset = modal.querySelector("[data-area-clear]");
  const preview = root.querySelector(".area-preview .exception-frame");
  const surface = modal.querySelector(".area-stage");
  const marker = photo.querySelector("span");
  const image = photo.querySelector("img");
  const fit = () =>
    surface.style.setProperty(
      "--aspect",
      String(image.naturalWidth / image.naturalHeight),
    );
  image.onload = fit;
  if (image.naturalHeight) fit();
  const markerLabel = launch.querySelector("b");
  // Only Done commits a rectangle. Null means whole photo, undefined means undecided.
  let committed;
  function commit(value) {
    committed = value;
    draw(preview, value);
    clear.disabled = value === undefined;
    whole.setAttribute("aria-pressed", String(value === null));
    markerLabel.textContent = t(
      value === undefined ? "exceptions.tap" : "exceptions.editArea",
    );
    onSelect();
  }
  const defaultBox = { x: 0.3, y: 0.3, width: 0.4, height: 0.4 };
  const discard = root.querySelector("[data-area-discard-dialog]");
  const initialBox = () => committed ?? defaultBox;
  function goBack() {
    if (discard.open) return discard.close();
    if (drag) finish({ pointerId: drag.id, type: "pointercancel" });
    const original = initialBox();
    const changed = Object.keys(original).some(
      (key) => Math.abs(box[key] - original[key]) > 1e-8,
    );
    if (!changed) return modal.close();
    discard.showModal();
    discard.querySelector("[data-area-keep]").focus();
  }
  launch.onclick = () => {
    update(initialBox());
    openOverlayDialog(modal, "select-area", goBack);
    photo.focus({ preventScroll: true });
  };
  modal.querySelector("[data-area-back]").onclick = goBack;
  modal.addEventListener("cancel", (event) => {
    event.preventDefault();
    goBack();
  });
  discard.querySelector("[data-area-keep]").onclick = () => discard.close();
  discard.querySelector("[data-area-discard]").onclick = () => {
    discard.close();
    modal.close();
  };
  reset.onclick = () => {
    if (!drag) update(defaultBox);
  };
  done.onclick = () => {
    if (drag) return;
    commit(box);
    modal.close();
  };
  modal.addEventListener("close", () => {
    cancelAnimationFrame(animation);
    drag = null;
    photo.classList.remove("is-editing");
  });

  marker.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v20M2 12h20M8 6l4-4 4 4M8 18l4 4 4-4M6 8l-4 4 4 4M18 8l4 4-4 4"/></svg>
    ${["nw", "ne", "sw", "se"].map((c) => `<i data-corner="${c}"></i>`).join("")}`;
  photo.tabIndex = 0;
  photo.setAttribute("role", "group");
  photo.setAttribute("aria-label", t("exceptions.keys"));
  let box,
    drag = null;
  const clamp = (v, max = 1) => Math.min(max, Math.max(0, v));
  function update(value) {
    box = value;
    draw(photo, box);
    photo.style.setProperty("--left", box.x * 100 + "%");
    photo.style.setProperty("--right", (box.x + box.width) * 100 + "%");
    photo.style.setProperty("--top", box.y * 100 + "%");
    photo.style.setProperty("--bottom", (box.y + box.height) * 100 + "%");
  }
  photo.onkeydown = (event) => {
    if (drag) return;
    const delta = {
      ArrowUp: [0, -0.02],
      ArrowDown: [0, 0.02],
      ArrowLeft: [-0.02, 0],
      ArrowRight: [0.02, 0],
    }[event.key];
    if (!delta) return;
    event.preventDefault();
    const [dx, dy] = delta;
    const { x, y, width, height } = box;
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
  whole.onclick = () => {
    commit(committed === null ? undefined : null);
  };
  clear.onclick = () => {
    commit(undefined);
  };
  photo.oncontextmenu = (event) => {
    if (root.classList.contains("review")) event.preventDefault();
  };

  // Leave the entire interior available for moving, except the visible handles.
  // Enlarge each handle's hit area outward into the photo and gutter.
  function hitCorner(x, y, rect) {
    const west = x < box.x + box.width / 2;
    const north = y < box.y + box.height / 2;
    const hit = (pos, edge, size) => Math.abs(pos - edge) * size <= 22;
    if (
      hit(x, box.x + (west ? 0 : box.width), rect.width) &&
      hit(y, box.y + (north ? 0 : box.height), rect.height)
    )
      return (north ? "n" : "s") + (west ? "w" : "e");
  }

  // Measure once per gesture. Coordinates stay relative to the actual photo.
  let animation = 0;
  surface.onpointerdown = (e) => {
    if (
      drag ||
      !e.isPrimary ||
      e.button !== 0 ||
      !root.classList.contains("review")
    )
      return;
    const rect = photo.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    // Hit-test before clamping so only touches near a handle can start
    // outside the photo. The surrounding stage absorbs other near misses.
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;
    const inside =
      x > box.x && x < box.x + box.width && y > box.y && y < box.y + box.height;
    const corner =
      e.target.dataset.corner || (!inside && hitCorner(x, y, rect));
    if (!corner && (x < 0 || x > 1 || y < 0 || y > 1)) return;
    e.preventDefault();
    photo.setPointerCapture(e.pointerId);
    const move = !corner && inside;
    drag = {
      id: e.pointerId,
      minPixels: e.pointerType === "touch" ? 32 : 20,
      rect,
      x,
      y,
      startX: e.clientX,
      startY: e.clientY,
      original: box,
      corner,
      move,
      moved: false,
    };
    photo.classList.add("is-editing");
    if (!move && !corner) {
      const { width, height } = box;
      update({
        x: clamp(x - width / 2, 1 - width),
        y: clamp(y - height / 2, 1 - height),
        width,
        height,
      });
    }
  };

  function track(e) {
    const { rect, original, corner, move, startX, startY } = drag;
    const dx = e.clientX - startX,
      dy = e.clientY - startY;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    drag.moved = true;
    if (move) {
      update({
        ...original,
        x: clamp(original.x + dx / rect.width, 1 - original.width),
        y: clamp(original.y + dy / rect.height, 1 - original.height),
      });
      return;
    }
    // Keep the opposite corner fixed and preserve the finger's grab offset.
    function axis(start, size, delta, length, anchor, reverse) {
      const min = Math.min(size, Math.max(0.02, drag.minPixels / length));
      if (corner) {
        const end = start + size;
        if (reverse) {
          const pos = clamp(start + delta / length, end - min);
          return [pos, end - pos];
        }
        return [start, Math.max(min, clamp(size + delta / length, 1 - start))];
      }
      const extent = Math.max(
        min,
        Math.abs(clamp(anchor + delta / length) - anchor),
      );
      return [clamp(delta < 0 ? anchor - extent : anchor, 1 - extent), extent];
    }
    const [x, width] = axis(
      original.x,
      original.width,
      dx,
      rect.width,
      drag.x,
      corner?.includes("w"),
    );
    const [y, height] = axis(
      original.y,
      original.height,
      dy,
      rect.height,
      drag.y,
      corner?.includes("n"),
    );
    update({ x, y, width, height });
  }
  photo.onpointermove = (e) => {
    if (drag?.id !== e.pointerId) return;
    cancelAnimationFrame(animation);
    animation = requestAnimationFrame(() => track(e));
  };
  function finish(e) {
    if (drag?.id !== e.pointerId) return;
    cancelAnimationFrame(animation);
    if (e.type === "pointerup") track(e);
    else update(drag.original);
    drag = null;
    photo.classList.remove("is-editing");
  }
  photo.onpointerup = finish;
  photo.onpointercancel = finish;
  photo.onlostpointercapture = finish;
  return () => committed;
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
  editor.innerHTML = `<div data-draw hidden><p>${label("definition")}</p></div>
    <div class="area-preview">${frame(result.image)}
      <button type="button" class="btn-area-launch" data-select-area hidden><strong><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M2 7V2h5m6 0h5v5m0 6v5h-5m-6 0H2v-5"/></svg><b>${label("tap")}</b></strong></button>
    </div>
    <dialog class="area-editor" aria-label="${label("selectArea")}">
      <button type="button" class="btn-circle-close" data-area-back aria-label="${esc(t("common.back"))}"><wa-icon name="chevron-left" aria-hidden="true"></wa-icon></button>
      <div class="area-content">
        <p>${label("draw")}</p>
        <div class="area-stage">${frame(result.image)}</div>
        <button type="button" class="btn-outline" data-area-clear>${label("clear")}</button>
      </div>
      <footer>
        <button type="button" class="btn-ink" data-area-done>${esc(t("common.done"))}</button>
      </footer>
    </dialog>
    <dialog class="analysis-dialog" data-area-discard-dialog aria-label="${esc(t("details.discardTitle"))}">
      <section class="analysis-dialog__card">
        <h2 class="analysis-dialog__title">${esc(t("details.discardTitle"))}</h2>
        <div class="analysis-dialog__actions">
          <button type="button" class="analysis-dialog__button analysis-dialog__button--danger" data-area-discard>${esc(t("common.discardChanges"))}</button>
          <button type="button" class="analysis-dialog__button" data-area-keep>${esc(t("common.keepEditing"))}</button>
        </div>
      </section>
    </dialog>
    <div data-review hidden>
      <div class="exception-selection-actions">
        <button type="button" class="btn-outline" aria-pressed="false" data-reset>${label("reset")}</button>
        <button type="button" class="btn-outline" data-clear-region disabled>${label("clear")}</button>
      </div>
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
    find("[data-select-area]").hidden = !next;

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
      for (const child of editor.querySelectorAll("dialog")) child.close();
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
