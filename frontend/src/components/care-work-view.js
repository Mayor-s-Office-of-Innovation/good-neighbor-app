import { loadError } from "./load-error.js";
import "./care-work.css";
import { announceScreenHeading } from "../screen-focus.js";
import {
  currentRoute,
  navigate,
  replaceRoute,
  backOrNavigate,
  setPopstateGuard,
  captureRouteReturn,
} from "../router.js";
import { getSite, listCareSubmissions, deleteCareSubmission } from "../db.js";
import { t } from "../i18n/i18n.js";
import { escapeHtml } from "../lib/html.js";
import { CARE_WORK_TYPES, MAX_CARE_PHOTOS } from "../domain/care-work.js";
import {
  careHeader,
  careList,
  careOptions,
  careCompose,
  careDetail,
} from "./care-work.templates.js";
import {
  listCareWork,
  getCareWork,
  getCarePhoto,
  deleteCareWork,
} from "../services/api.js";
import {
  enqueueCareSubmission,
  retryCareSubmission,
  recoverCareSubmissions,
} from "../services/care-submissions.js";
import { showToast } from "../state/toasts.js";

/** @type {any} Live-only, Site-bound draft; never an offline queue. */
let draft = null;
function clearDraft() {
  for (const entry of draft?.files || []) URL.revokeObjectURL(entry.url);
  draft = null;
}
/** @param {string} siteId */
function freshDraft(siteId) {
  return {
    siteId,
    workId: crypto.randomUUID(),
    kind: "",
    note: "",
    files: [],
    error: "",
    payload: null,
    returnToList: null,
  };
}

export class CareWorkView extends HTMLElement {
  _busy = false;
  _route = "";
  _siteId = "";
  /** @type {(() => void) | undefined} */
  _removeGuard;
  /** @type {AbortController | undefined} */
  _controller;
  _beforeUnload = (event) => {
    if (this._busy || draft?.files.length || draft?.note) {
      event.preventDefault();
      event.returnValue = "";
    }
  };
  async connectedCallback() {
    this._route = currentRoute();
    this.classList.add("care-work");
    this.innerHTML = `${careHeader(t("care.title"), true)}<p role="status">${escapeHtml(t("care.loading"))}</p>`;
    let site;
    try {
      site = await getSite();
    } catch {
      if (this.isConnected) this._loadError(() => this.connectedCallback());
      return;
    }
    if (!this.isConnected) return;
    this._siteId = site?.siteId || "";
    if (draft && draft.siteId !== this._siteId) clearDraft();

    if (this._route === "/care-work/new") {
      draft ||= freshDraft(this._siteId);
      this.innerHTML = careOptions();
      this._bindBack("/care-work");
      this.querySelectorAll("[data-kind]").forEach((button) =>
        button.addEventListener("click", () => {
          if (draft.payload) {
            navigate(`/care-work/new/${draft.payload.kind}`);
            return;
          }
          draft.kind = button.getAttribute("data-kind");
          draft.error = "";
          navigate(`/care-work/new/${draft.kind}`);
        }),
      );
    } else if (this._route.startsWith("/care-work/new/")) {
      const kind = this._route.split("/").pop();
      if (![...CARE_WORK_TYPES, "other"].includes(kind)) {
        replaceRoute("/care-work");
        return;
      }
      draft ||= freshDraft(this._siteId);
      draft.kind = kind;
      this._removeGuard = setPopstateGuard(() => !this._busy);
      window.addEventListener("beforeunload", this._beforeUnload);
      this._renderCompose();
    } else if (this._route === "/care-work") {
      clearDraft();
      window.addEventListener("caresubmissionschange", this._refreshPending);
      window.addEventListener("online", this._refreshPending);
      window.addEventListener("offline", this._refreshPending);
      void recoverCareSubmissions();
      await this._loadList();
    } else {
      await this._loadDetail(this._route.split("/").pop());
    }
    announceScreenHeading(this, "h1");
  }
  _refreshPending = () => {
    void this._loadList();
  };
  _listVersion = 0;
  _remoteWork = new Map();
  _remoteSiteId = "";
  disconnectedCallback() {
    window.removeEventListener("caresubmissionschange", this._refreshPending);
    window.removeEventListener("online", this._refreshPending);
    window.removeEventListener("offline", this._refreshPending);
    this._controller?.abort();
    this._removeGuard?.();
    window.removeEventListener("beforeunload", this._beforeUnload);
  }
  _bindBack(fallback) {
    this.querySelector("[data-back]")?.addEventListener("click", () => {
      if (!this._busy) backOrNavigate(fallback);
    });
  }
  _bindList() {
    this._bindBack("/today");
    this.querySelector("[data-new]")?.addEventListener("click", () => {
      clearDraft();
      draft = freshDraft(this._siteId);
      draft.returnToList = captureRouteReturn("/care-work");
      navigate("/care-work/new");
    });
    this.querySelectorAll("[data-edit-work]").forEach((button) =>
      button.addEventListener("click", async () => {
        const record = (await listCareSubmissions(this._siteId)).find(
          (r) => r.workId === button.getAttribute("data-edit-work"),
        );
        if (
          !this.isConnected ||
          !record?.editable ||
          record.status !== "failed"
        )
          return;
        clearDraft();
        const files = Array.isArray(record.files) ? record.files : null;
        draft = {
          ...record,
          editing: true,
          error: files ? "" : t("care.photo.restoreError"),
          payload: null,
          files: (files ?? []).map((entry) => ({
            ...entry,
            url: URL.createObjectURL(entry.file),
          })),
          returnToList: captureRouteReturn("/care-work"),
        };
        navigate(`/care-work/new/${record.kind}`);
      }),
    );
    this.querySelectorAll("[data-retry-work]").forEach((button) =>
      button.addEventListener(
        "click",
        () => void retryCareSubmission(button.getAttribute("data-retry-work")),
      ),
    );
    this.querySelectorAll("[data-work]").forEach((button) =>
      button.addEventListener("click", () =>
        navigate(`/care-work/${button.getAttribute("data-work")}`),
      ),
    );
    this.querySelectorAll("[data-delete-work]").forEach((button) =>
      button.addEventListener("click", () =>
        this._confirmDelete(button.getAttribute("data-delete-work")),
      ),
    );
  }
  _deletedWork = new Set();
  _deletingWork = false;
  _confirmDelete(workId) {
    const dialog = this.querySelector("#care-delete");
    if (!(dialog instanceof HTMLDialogElement)) return;
    const error = dialog.querySelector("[data-delete-error]");
    const button = dialog.querySelector("#care-delete-confirm");
    if (
      !(error instanceof HTMLElement) ||
      !(button instanceof HTMLButtonElement)
    )
      return;
    const siteId = this._siteId;
    error.hidden = true;
    dialog.oncancel = (event) => {
      if (this._deletingWork) event.preventDefault();
    };
    dialog.showModal();
    button.onclick = async () => {
      if (this._deletingWork) return;
      this._deletingWork = true;
      ++this._listVersion;
      button.disabled = true;
      const cancel = dialog.querySelector('button[type="submit"]');
      if (cancel instanceof HTMLButtonElement) cancel.disabled = true;
      error.hidden = true;
      try {
        await deleteCareWork(workId);
        this._deletedWork.add(workId);
        this._remoteWork.delete(workId);
        // Remove any saved local receipt as well as the server snapshot.
        await deleteCareSubmission(siteId, workId).catch(() => {});
        dialog.close();
        this._deletingWork = false;
        if (this.isConnected && this._siteId === siteId) {
          await this._loadList();
          this.querySelector("h1")?.focus();
        }
      } catch {
        error.textContent = t("care.delete.error");
        error.hidden = false;
      } finally {
        this._deletingWork = false;
        button.disabled = false;
        if (cancel instanceof HTMLButtonElement) cancel.disabled = false;
      }
    };
  }
  async _loadList() {
    if (this._deletingWork) return;
    const version = ++this._listVersion;
    if (this._remoteSiteId !== this._siteId) {
      this._remoteWork.clear();
      this._deletedWork.clear();
      this._remoteSiteId = this._siteId;
    }
    const items = new Map(this._remoteWork);
    const remoteIds = new Set(this._remoteWork.keys());
    let failed = false;
    let storageFailed = false;
    let remoteLoaded = false;
    const render = async () => {
      items.clear();
      for (const [id, work] of this._remoteWork)
        if (!this._deletedWork.has(id)) items.set(id, work);
      try {
        for (const record of await listCareSubmissions(this._siteId)) {
          if (
            record.status === "saved" &&
            remoteLoaded &&
            !remoteIds.has(record.workId) &&
            !this._deletedWork.has(record.workId)
          ) {
            try {
              // A missing index row may only be index lag. Confirm against the
              // strongly consistent detail read before discarding a receipt.
              await getCareWork(record.workId);
            } catch (error) {
              if (!this.isConnected || version !== this._listVersion) return;
              if (error?.status === 404) this._deletedWork.add(record.workId);
            }
          }
          if (this._deletedWork.has(record.workId)) {
            try {
              await deleteCareSubmission(this._siteId, record.workId);
            } catch {
              storageFailed = true;
            }
            continue;
          }
          if (record.status === "saved" && remoteIds.has(record.workId)) {
            try {
              await deleteCareSubmission(this._siteId, record.workId);
            } catch {
              storageFailed = true;
            }
          } else
            items.set(record.workId, record.work || { ...record, photos: [] });
        }
      } catch {
        storageFailed = true;
      }
      if (!this.isConnected || version !== this._listVersion) return;
      this.innerHTML = careList(
        [...items.values()],
        false,
        navigator.onLine === false,
      );
      if (failed || storageFailed)
        this.insertAdjacentHTML(
          "beforeend",
          `${[
            storageFailed && "care.queueLoadError",
            failed && "care.loadError",
          ]
            .filter(Boolean)
            .map((key) => `<p role="alert">${escapeHtml(t(key))}</p>`)
            .join(
              "",
            )}<button type="button" class="btn-outline" data-retry>${escapeHtml(t("care.retry"))}</button>`,
        );
      this._bindList();
      this.querySelector("[data-retry]")?.addEventListener(
        "click",
        () => void this._loadList(),
      );
    };
    await render();
    // Connectivity changes still refresh local queue labels, but retain the
    // last complete server snapshot while the network is unavailable.
    if (navigator.onLine === false) return;
    try {
      const nextItems = new Map();
      let nextToken = "";
      do {
        const page = await listCareWork(nextToken);
        if (!this.isConnected || version !== this._listVersion) return;
        page.work.forEach((item) => {
          if (!this._deletedWork.has(item.workId))
            nextItems.set(item.workId, item);
        });
        nextToken = page.nextToken || "";
      } while (nextToken);
      remoteLoaded = true;
      this._remoteWork = nextItems;
      remoteIds.clear();
      for (const id of nextItems.keys()) remoteIds.add(id);
    } catch {
      failed = true;
    }
    await render();
  }
  _loadError(retry) {
    this.innerHTML = `${careHeader(t("care.title"))}${loadError(t("care.loadError"), { retryAttribute: "data-retry" })}`;
    this._bindBack("/care-work");
    this.querySelector("[data-retry]")?.addEventListener("click", retry);
  }
  _renderCompose() {
    this.innerHTML = careCompose(draft, this._busy);
    this._bindBack("/care-work/new");
    const note = /** @type {any} */ (this.querySelector("#care-note"));
    note.value = draft.note;
    note.disabled = this._busy || Boolean(draft.payload);
    note.addEventListener("input", () => {
      draft.note = note.value;
      const save = /** @type {HTMLButtonElement} */ (
        this.querySelector("[data-save]")
      );
      save.disabled =
        this._busy || (draft.kind === "other" && !draft.note.trim());
    });
    const input = /** @type {HTMLInputElement} */ (
      this.querySelector("#care-photo-input")
    );
    this.querySelector("[data-capture-camera]")?.addEventListener(
      "click",
      () => {
        if (!draft.payload) input.click();
      },
    );
    input.addEventListener("change", () => this._addFiles([...input.files]));
    const gallery = /** @type {HTMLInputElement} */ (
      this.querySelector("#care-gallery-input")
    );
    this.querySelector("[data-capture-upload]").addEventListener(
      "click",
      () => {
        if (draft.payload || this._busy) return;
        gallery.value = "";
        gallery.click();
      },
    );
    gallery.addEventListener("change", () =>
      this._addFiles([...gallery.files]),
    );

    this.querySelectorAll("[data-remove]").forEach((button) =>
      button.addEventListener("click", () => {
        if (draft.payload || this._busy) return;
        const index = Number(button.getAttribute("data-remove"));
        URL.revokeObjectURL(draft.files[index].url);
        draft.files.splice(index, 1);
        this._renderCompose();
      }),
    );
    this.querySelector("[data-save]")?.addEventListener(
      "click",
      () => void this._save(),
    );
  }
  _addFiles(files) {
    if (draft.payload || this._busy || !files.length) return;
    const selected = [...draft.files.map((entry) => entry.file), ...files];
    if (
      selected.length > MAX_CARE_PHOTOS ||
      selected.some(
        (file) =>
          !["image/jpeg", "image/png", "image/webp"].includes(file.type) ||
          !file.size ||
          file.size > 10 * 1024 * 1024,
      ) ||
      selected.reduce((sum, file) => sum + file.size, 0) > 25 * 1024 * 1024
    ) {
      draft.error = t("care.photo.limit");
    } else {
      draft.error = "";
      draft.files.push(
        ...files.map((file) => ({
          file,
          photoId: crypto.randomUUID(),
          url: URL.createObjectURL(file),
          reservation: null,
          uploaded: false,
        })),
      );
    }
    this._renderCompose();
  }
  async _save() {
    if (this._busy || (draft.kind === "other" && !draft.note.trim())) return;
    this._busy = true;
    draft.error = "";
    this._renderCompose();
    const saving = draft;
    try {
      await enqueueCareSubmission(saving);
      const returnToList = saving.returnToList;
      clearDraft();
      this._busy = false;
      if (returnToList) returnToList();
      else replaceRoute("/care-work");
      // Back on the list the new entry is at the top; the toast is the
      // explicit receipt (close-the-loop: the effort got recorded).
      showToast({ title: t("care.success"), message: "" });
    } catch (error) {
      saving.error = t(
        error?.code === "care_conflict"
          ? "care.editConflict"
          : "care.saveError",
      );
      this._busy = false;
      if (this.isConnected) this._renderCompose();
    }
  }
  async _loadDetail(workId) {
    try {
      const { work } = await getCareWork(workId);
      work.photos = await Promise.all(
        work.photos.map(async (photo) => {
          if (photo.expiresAt <= Date.now() / 1000) return photo;
          try {
            const { downloadUrl, thumbnailUrl } = await getCarePhoto(
              workId,
              photo.photoId,
            );
            return { ...photo, url: downloadUrl, thumbnailUrl };
          } catch (error) {
            return { ...photo, unavailable: error?.status !== 410 };
          }
        }),
      );
      if (!this.isConnected) return;
      this.innerHTML = careDetail(work);
      this._bindBack("/care-work");
      this.querySelectorAll(".care-detail-photos img").forEach((image) =>
        image.addEventListener("error", () => {
          // Fall back once, so a missing thumbnail never leaves a broken image.
          const original = image.closest("button")?.dataset.fullSrc;
          if (original && image.getAttribute("src") !== original) {
            image.setAttribute("src", original);
            return;
          }
          image.closest("button")?.remove();
          if (!this.querySelector(".care-photo-unavailable")) {
            const message = document.createElement("p");
            message.className = "care-photo-unavailable";
            message.textContent = t("care.photo.unavailable");
            this.append(message);
          }
        }),
      );
    } catch {
      if (this.isConnected) this._loadError(() => this._loadDetail(workId));
    }
  }
}
customElements.define("care-work-view", CareWorkView);
