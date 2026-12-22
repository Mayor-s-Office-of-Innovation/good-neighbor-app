import { returnAfterSave } from "../../management-return.js";
// Admin user and My profile actions, mixed into <admin-users-page> so tests can mount it alone.
import { actionFeedback } from "../../action-feedback.js";
import { adminApi } from "../../services/admin-api.js";
import { profilePhoneUpdate } from "../../admin-save-state.js";
import { asForm, dataAttr } from "../../dom.js";
import {
  formValue,
  showFormSaveError,
  syncDirtyForm,
} from "../../form-state.js";
import { currentRoute, navigate } from "../../router.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { upsertRecord } from "../../save-feedback.js";

export const adminUserActions = {
  async inviteAdministrator(form) {
    const feedback = actionFeedback("admin.toast.invitationSent");
    const visit = this.visit;
    try {
      const data = new FormData(form);
      const values = Object.fromEntries(
        [
          "firstName",
          "lastName",
          "email",
          "phone",
          "phoneExtension",
          "departmentId",
          "role",
        ].map((name) => [name, String(data.get(name) || "").trim()]),
      );
      if (values.departmentId) {
        const option = [
          ...form.querySelectorAll('[name="departmentId"] wa-option'),
        ].find(
          (item) =>
            item.value === values.departmentId ||
            item.getAttribute("value") === values.departmentId,
        );
        if (option) values.departmentName = option.textContent.trim();
      }
      const result = await adminApi.inviteAdminUser({
        ...values,
        editDirectoryProfile: true,
      });
      this.catalog.invalidate("programManagers");
      this.state.adminUsers = upsertRecord(
        this.state.adminUsers,
        result.user,
        "username",
      );
      this.state.adminUserMessage = "";
      syncDirtyForm(form, true);
      delete form.dataset.saving;
      feedback.success(
        result.invitationStatus === "active"
          ? "admin.toast.accountActive"
          : "admin.toast.invitationSent",
      );
      if (visit !== this.visit) return;
      this.state.adminUserStatusFilter = "all";
      this.state.adminUserRoleFilter = "all";
      this.state.adminUserSearch = "";
      navigate("/administrators", { state: { filtersApplied: true } });
    } catch (error) {
      feedback.failure(error);
      throw error;
    }
  },
  /**
   * After a change worked: reread the list, or redraw the old one if the reread fails.
   * @param {{ failure: (error: any) => void }} feedback the change's own, so a failure reads as refresh-failed
   */
  rereadAfterChange(feedback) {
    // open() restores the query from the URL, even on a fast action response.
    this.searchDebounce.flush();
    const reread = this.reloadAdminUsers();
    // Read after the reread starts, since its open() bumps visit; a later bump means the user left.
    const visit = this.visit;
    return reread.catch((error) => {
      if (error?.name === "AbortError" || visit !== this.visit) return;
      // Render the saved account even if refreshing the full list failed.
      this.render();
      feedback.failure(error);
    });
  },
  /**
   * Put a changed account in the list, so a failed reread still shows the change.
   * @param {any} user
   */
  keepChangedUser(user) {
    if (!user?.username) return;
    // Suspend and Reinstate answer with an empty role, which mustn't blank the row's role.
    const { role, ...rest } = user;
    this.state.adminUsers = upsertRecord(
      this.state.adminUsers,
      role ? user : rest,
      "username",
    );
  },
  /** Reread the list after a change, as a fresh visit would. */
  async reloadAdminUsers() {
    // <admin-app> reloads whatever route is now on screen, even if the user moved on.
    if (this.reopenRoute) return this.reopenRoute();
    if (!(await this.open(currentRoute()))) return;
    this.render();
    this.focusOnOpen();
  },
  // Keep each account locked through its write and the subsequent list refresh.
  async saveUserChange(username, action, request, feedback) {
    if (this.pendingUserActions.has(username)) return;
    // Another account's successful refresh increments visit while this write
    // is pending. Only refresh if the list is still on screen.
    const onList = () => this.route?.name === "administrators";
    this.pendingUserActions.set(username, action);
    this.syncPendingUserActions();
    try {
      const result = await request();
      this.keepChangedUser(result?.user);
      if (action !== "role") this.catalog.invalidate("programManagers");
      feedback.success();
      this.state.adminUserMessage = "";
      if (onList()) await this.rereadAfterChange(feedback);
    } catch (error) {
      feedback.failure(error);
      this.reportError(error);
      // Restore the saved role after a failed change.
      if (action === "role" && onList()) this.render();
    } finally {
      this.pendingUserActions.delete(username);
      this.syncPendingUserActions();
    }
  },
  /** @param {HTMLButtonElement} button */
  runAdminUserAction(button) {
    const username = dataAttr(button, "data-username");
    const action = dataAttr(button, "data-admin-user-action");
    const requests = {
      suspend: () => adminApi.suspendAdminUser(username),
      reinstate: () => adminApi.reinstateAdminUser(username),
      reinvite: () => adminApi.reinviteAdminUser(username),
      reset: () => adminApi.resetAdminUserPassword(username),
    };
    const feedback = actionFeedback(
      {
        suspend: "admin.toast.adminSuspended",
        reinstate: "admin.toast.adminReinstated",
        reinvite: "admin.toast.invitationSent",
        reset: "admin.toast.passwordReset",
      }[action],
    );
    if (requests[action])
      void this.saveUserChange(username, action, requests[action], feedback);
  },
  /** @param {HTMLElement & { value: string }} select */
  changeAdminRole(select) {
    const username = dataAttr(select, "data-username");
    const role = String(select.value);
    void this.saveUserChange(
      username,
      "role",
      () => adminApi.updateAdminUserRole(username, role),
      actionFeedback("admin.toast.roleUpdated"),
    );
  },
  /** @param {HTMLFormElement} profileForm */
  async saveMyProfile(profileForm) {
    if (profileForm.dataset.saving === "true") return;
    const feedback = actionFeedback("admin.profile.saved");
    profileForm.dataset.saving = "true";
    const save = profileForm.querySelector("[data-save-button]");
    save.disabled = true;
    try {
      const data = new FormData(asForm(profileForm));
      const result = await adminApi.updateMyProfile({
        firstName: formValue(data, "firstName"),
        lastName: formValue(data, "lastName"),
        phoneExtension: formValue(data, "phoneExtension"),
        ...profilePhoneUpdate(
          formValue(data, "phone"),
          this.session.profile.phone,
        ),
      });
      feedback.success();
      this.session.setProfile(result.profile);
      const managerId = result.profile.directoryUserId;
      if (managerId) {
        const name = `${result.profile.firstName} ${result.profile.lastName}`;
        this.catalog.updateProgramManager(managerId, {
          firstName: result.profile.firstName,
          lastName: result.profile.lastName,
          phone: result.profile.phone,
          phoneExtension: result.profile.phoneExtension,
          name,
        });
        this.catalog.updateSites((site) =>
          site.oversight?.cityProgramManagerId === managerId
            ? {
                ...site,
                oversight: { ...site.oversight, cityProgramManager: name },
              }
            : site,
        );
      }
      this.state.profileMessage = "";
      if (profileForm.isConnected) {
        const draft = this.complianceDraft();
        if (
          draft?.phase === "profile" &&
          result.profile.firstName?.trim() &&
          result.profile.lastName?.trim() &&
          result.profile.phone?.trim()
        ) {
          syncDirtyForm(profileForm, true);
          navigate(
            `/sites/${encodeURIComponent(draft.siteId)}?section=compliance`,
          );
        } else {
          syncDirtyForm(profileForm, true);
          if (returnAfterSave(this)) return;
          this.render();
          this.querySelector("h1")?.focus();
        }
      }
    } catch (error) {
      feedback.failure(error);
      if (profileForm.isConnected)
        showFormSaveError(
          profileForm,
          t(
            error instanceof Error && error.message === "valid_phone_required"
              ? "admin.profile.invalidPhone"
              : "admin.profile.saveError",
          ),
        );
    } finally {
      delete profileForm.dataset.saving;
      if (profileForm.isConnected) syncDirtyForm(profileForm);
    }
  },
};
