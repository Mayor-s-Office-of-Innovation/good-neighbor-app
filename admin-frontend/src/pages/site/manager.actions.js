import { returnAfterSave, correctionLink } from "../../management-return.js";
// The manager directory read, plus the manager page's and Site Access tab's actions,
// since all three change the same Site manager records.
import {
  DIRECTORY_REQUEST_CONCURRENCY,
  createDirectoryLoader,
  loadManagerDirectory,
} from "../../manager-directory.js";
import { actionFeedback, notifyAdmin } from "../../action-feedback.js";
import { adminApi } from "../../services/admin-api.js";
import {
  adminErrorMessage,
  appMessageError,
} from "../../admin-error-messages.js";
import { attachCreatedEnrollmentUrl } from "../../enrollment-links.js";
import { beginEnrollmentRequest } from "../../enrollment-request.js";
import { personRequestId } from "./person-create-request.js";
import { navigate } from "../../router.js";
import { copyEnrollmentLink } from "../enrollment-code.actions.js";
import { formValue, showFormSaveError } from "../../form-state.js";
import { managerSaveErrorMessage } from "./save-error-messages.js";
import { peopleDirectory, personDirectoryRow } from "./people-directory.js";
import { t } from "../../../../frontend/src/i18n/i18n.js";
import { saveWithFeedback, upsertRecord } from "../../save-feedback.js";

async function sendNewAssignmentInvites(page, assignments, previousSites) {
  for (const { siteId, siteName, membershipId } of assignments) {
    if (previousSites.has(siteId) || !membershipId) continue;
    const release = beginEnrollmentRequest(page, "site", siteId);
    try {
      if (!release) throw new Error("enrollment_request_pending");
      const { grant } = await adminApi.createManagerGrant(
        siteId,
        membershipId,
        "link",
      );
      if (grant?.deliveryStatus !== "accepted")
        throw new Error("enrollment_email_failed");
    } catch {
      notifyAdmin("admin.managers.assignmentInviteFailed", "error", {
        site: siteName || siteId,
      });
    } finally {
      release?.();
    }
  }
}

export const siteManagerActions = {
  async loadSiteManagers(force = false) {
    this.managerDirectoryLoader ||= createDirectoryLoader(() =>
      this.fetchSiteManagers(),
    );
    if (
      this.catalog.managersLoaded &&
      !force &&
      !this.managerDirectoryLoader.pending
    )
      return;
    return this.managerDirectoryLoader.load(
      force ||
        (this.managerDirectoryLoader.pending &&
          this.managerFetchVersion !== this.catalog.managersVersion),
    );
  },
  async fetchSiteManagers() {
    const version = (this.managerFetchVersion = this.catalog.managersVersion);
    const activePrograms = this.state.programs.filter(
      (program) => program.status !== "inactive",
    );
    const activeSites = this.state.sites.filter(
      (site) => site.status !== "inactive",
    );
    const { programDetails, siteMemberships } = await loadManagerDirectory(
      activePrograms,
      activeSites,
      adminApi,
      DIRECTORY_REQUEST_CONCURRENCY,
    );
    if (version !== this.catalog.managersVersion) return;
    const memberships = siteMemberships.flatMap(({ site, memberships }) =>
      (memberships || []).map((membership) => ({
        ...membership,
        siteId: site.siteId,
        siteName: site.name,
        leadProgramId: site.leadProgramId,
      })),
    );
    const legacyManagers = programDetails
      .flatMap((detail) =>
        (detail.users || []).flatMap((user) => {
          if (user.status === "inactive") return [];
          const assignedSites = memberships.filter((membership) =>
            membership.personId
              ? membership.personId === user.personId
              : membership.userId === user.userId ||
                (!membership.userId &&
                  membership.leadProgramId === detail.program.programId &&
                  String(membership.email || "").toLowerCase() ===
                    String(user.email || "").toLowerCase()),
          );
          if (user.siteManager !== true && !assignedSites.length) return [];
          return [
            {
              ...user,
              programId: detail.program.programId,
              programName: detail.program.name,
              providerId: detail.program.providerId,
              assignedSites,
            },
          ];
        }),
      )
      .sort((a, b) =>
        `${a.firstName} ${a.lastName}`.localeCompare(
          `${b.firstName} ${b.lastName}`,
        ),
      );
    const { people = [], providerManagerAssignments = [] } =
      await adminApi.listPeople();
    if (version !== this.catalog.managersVersion) return;
    this.state.people = people;
    this.catalog.setManagers(
      peopleDirectory(
        people,
        memberships,
        this.state.programs,
        this.state.providers,
        legacyManagers,
      ),
    );
    this.catalog.setDirectoryProviderManagers(providerManagerAssignments);
    this.catalog.markManagersLoaded(version);
    this.state.managerSearchFailed = false;
  },
};

/** The manager page's reads and saves, for /managers/:id and /managers/new. */
export const siteManagerRecordActions = {
  /**
   * Put the manager's own record at the address, and in this.route, which render() draws.
   * @param {string} userId
   * @param {string} [search]
   */
  moveToManager(userId, search = "") {
    window.history.replaceState(
      history.state,
      "",
      `/managers/${encodeURIComponent(userId)}${search}`,
    );
    this.route = { name: "manager", id: userId };
  },
  /**
   * Find the manager in the shared directory; false when the user left first.
   * @param {string} userId
   * @returns {Promise<boolean>}
   */
  async openSiteManager(userId) {
    const visit = this.visit;
    await this.loadSiteManagers();
    if (visit !== this.visit) return false;
    this.state.siteSaveMessage = "";
    this.state.siteSaveError = "";
    this.state.siteManager =
      this.catalog.managers.find(
        (manager) =>
          manager.userId === userId || manager.legacyUserIds?.includes(userId),
      ) || null;
    if (!this.state.siteManager && this.state.capabilities.createEntities) {
      const { people = [] } = await adminApi.listPeople();
      if (visit !== this.visit) return false;
      const person = people.find((candidate) => candidate.personId === userId);
      if (person) {
        this.state.siteManager = personDirectoryRow(
          person,
          [],
          this.state.programs,
          this.state.providers,
        );
      }
    }
    // focusOnOpen() shows the not-found error once <admin-app>, which draws it, holds the page.
    this.managerMissing = !this.state.siteManager;
    if (this.state.siteManager && this.state.siteManager.userId !== userId)
      this.moveToManager(this.state.siteManager.userId, location.search);
    return true;
  },
  async saveSiteManager(form) {
    return saveWithFeedback(form, () => this.persistSiteManager(form));
  },
  async persistSiteManager(form) {
    const feedback = actionFeedback("admin.toast.managerSaved");
    try {
      const visit = this.visit;
      const data = new FormData(form);
      const current = this.state.siteManager;
      if (!current || current.personId)
        return this.persistPersonManager(form, current, feedback);
      const canManageAssignments =
        this.state.capabilities.createEntities === true;
      const programId = canManageAssignments
        ? formValue(data, "manager-program-id")
        : current?.programId || "";
      const programChanged = Boolean(
        current && current.programId !== programId,
      );
      const values = {
        firstName: formValue(data, "manager-first-name"),
        lastName: formValue(data, "manager-last-name"),
        phone: formValue(data, "manager-phone"),
        phoneExtension: formValue(data, "manager-phone-extension"),
        email: canManageAssignments
          ? formValue(data, "manager-email")
          : current?.email || "",
        siteManager: true,
      };
      const siteIds = canManageAssignments
        ? data.getAll("manager-site-id").map(String)
        : (current?.assignedSites || []).map((site) => site.siteId);
      const fullName = `${values.firstName} ${values.lastName}`.trim();
      try {
        let response;
        if (programChanged) {
          const targetProgram = await adminApi.getProgram(programId);
          const targetUser = (targetProgram.users || []).find(
            (user) =>
              user.status !== "inactive" &&
              String(user.email || "").toLowerCase() ===
                values.email.toLowerCase(),
          );
          response = targetUser
            ? await adminApi.updateProgramUser(
                programId,
                targetUser.userId,
                values,
              )
            : await adminApi.createProgramUser(programId, values);
        } else {
          response = current
            ? await adminApi.updateProgramUser(
                programId,
                current.userId,
                values,
              )
            : await adminApi.createProgramUser(programId, values);
        }
        feedback.changed();
        const user = response.user;
        const existing = new Map(
          (current?.assignedSites || []).map((site) => [site.siteId, site]),
        );
        const selected = new Set(siteIds);
        const savedAssignments = new Map(existing);
        // Assignment counts belong to this one staff record. Apply Site changes
        // serially so each transaction observes the count written by the last.
        for (const siteId of siteIds) {
          const membership = existing.get(siteId);
          if (membership?.legacyAssignment && !canManageAssignments) continue;
          if (membership && !membership.legacyAssignment) {
            const result = await adminApi.updateManagerMembership(
              siteId,
              membership.membershipId,
              fullName,
              values.email,
            );
            savedAssignments.set(siteId, {
              ...membership,
              ...result.membership,
            });
          } else {
            const result = await adminApi.createManagerMembership(
              siteId,
              fullName,
              values.email,
              programId,
              user.userId,
            );
            savedAssignments.set(siteId, { ...result.membership, siteId });
          }
        }
        for (const [siteId, membership] of existing) {
          if (selected.has(siteId)) continue;
          if (membership.legacyAssignment)
            await adminApi.unassignSiteUser(siteId, membership.userId);
          else
            await adminApi.deactivateManagerMembership(
              siteId,
              membership.membershipId,
            );
        }
        if (programChanged) {
          await adminApi.updateProgramUser(current.programId, current.userId, {
            ...values,
            siteManager: false,
          });
        }
        const program = this.state.programs.find(
          (item) => item.programId === programId,
        );
        const savedManager = {
          ...user,
          programId,
          programName: program?.name || "",
          providerId: program?.providerId || "",
          assignedSites: siteIds.map((siteId) => ({
            ...savedAssignments.get(siteId),
            siteId,
            siteName:
              this.state.sites.find((site) => site.siteId === siteId)?.name ||
              "",
          })),
        };
        this.catalog.setManagers(
          upsertRecord(
            this.catalog.managers.filter(
              (manager) => !programChanged || manager.userId !== current.userId,
            ),
            savedManager,
            "userId",
          ),
        );
        await sendNewAssignmentInvites(
          this,
          savedManager.assignedSites,
          existing,
        );
        feedback.success();
        this.catalog.invalidate("managers");
        if (visit !== this.visit) return true;
        this.state.siteManager = savedManager;
        this.state.siteSaveMessage = "";
        this.state.siteSaveError = "";
        form.dataset.isDirty = "false";
        if (returnAfterSave(this)) return true;
        if (form.dataset?.returnSite) {
          form.dataset.isDirty = "false";
          navigate(
            `/sites/${encodeURIComponent(form.dataset.returnSite)}?section=details`,
          );
          return true;
        }
        if (!current || user.userId !== current.userId)
          this.moveToManager(user.userId);
        this.render();
        return true;
      } catch (error) {
        feedback.failure(error);
        const message = showFormSaveError(form, managerSaveErrorMessage(error));
        if (error.message === "edit_person_contact") {
          const person = current?.assignedSites?.find(
            (site) => site.personId,
          )?.personId;
          if (person)
            correctionLink(
              message,
              "staff",
              "/managers/" + encodeURIComponent(person) + "?fix=first",
            );
        }
        return false;
      }
    } catch (error) {
      feedback.failure(error);
      throw error;
    }
  },
  async persistPersonManager(form, current, feedback) {
    const visit = this.visit;
    const data = new FormData(form);
    const supervisor = this.state.capabilities.createEntities;
    const values = {
      firstName: formValue(data, "manager-first-name"),
      lastName: formValue(data, "manager-last-name"),
      email: supervisor ? formValue(data, "manager-email") : current.email,
      phone: formValue(data, "manager-phone"),
      phoneExtension: formValue(data, "manager-phone-extension"),
      ...(supervisor
        ? {
            primaryProviderId: formValue(data, "manager-provider-id"),
            primaryProgramId: formValue(data, "manager-program-id"),
          }
        : {}),
    };
    const selected = supervisor
      ? data.getAll("manager-site-id").map(String)
      : (current?.assignedSites || []).map((s) => s.siteId);
    const existing = (form.confirmedAssignments ||= new Map(
      (current?.assignedSites || []).map((s) => [s.siteId, s]),
    ));
    const id = current?.personId || form.dataset.createdPersonId;
    const firstSite = selected[0];
    const saved = id
      ? await adminApi.updatePerson(id, values)
      : firstSite
        ? await adminApi.createPersonAtSite(
            firstSite,
            values,
            personRequestId(form, firstSite, values),
          )
        : await adminApi.createPerson({
            ...values,
            requestId: personRequestId(form, "", values),
          });
    const { person } = saved;
    if (saved.membership) {
      const site = this.state.sites.find((s) => s.siteId === firstSite);
      existing.set(firstSite, {
        ...saved.membership,
        siteId: firstSite,
        siteName: site?.name,
        leadProgramId: site?.leadProgramId,
      });
    }
    form.dataset.createdPersonId = person.personId;
    feedback.changed();
    for (const siteId of selected) {
      if (existing.has(siteId)) continue;
      // Reconcile a prior uncertain write before retrying; never create twice.
      const { memberships = [] } =
        await adminApi.listManagerMemberships(siteId);
      let membership = memberships.find(
        (m) => m.personId === person.personId && m.status !== "inactive",
      );
      if (!membership)
        membership = (await adminApi.assignPersonToSite(siteId, person))
          .membership;
      const site = this.state.sites.find((s) => s.siteId === siteId);
      existing.set(siteId, {
        ...membership,
        siteId,
        siteName: site?.name,
        leadProgramId: site?.leadProgramId,
      });
    }
    for (const [siteId, membership] of existing) {
      if (selected.includes(siteId)) continue;
      try {
        await adminApi.deactivateManagerMembership(
          siteId,
          membership.membershipId,
        );
      } catch (error) {
        // Another editor may already have completed this exact removal.
        if (
          error.status !== 404 ||
          error.message !== "manager_membership_not_found"
        )
          throw error;
      }
      existing.delete(siteId);
    }
    this.catalog.supersedeManagersLoad();
    const assignedSites = [...existing.values()];
    const manager = {
      ...current,
      ...person,
      userId: person.personId,
      programId: person.primaryProgramId || "",
      providerId: person.primaryProviderId || "",
      programName:
        this.state.programs.find((p) => p.programId === person.primaryProgramId)
          ?.name || "",
      assignedSites,
    };
    this.state.people = upsertRecord(
      this.state.people || [],
      person,
      "personId",
    );
    this.catalog.setManagers(
      upsertRecord(this.catalog.managers, manager, "userId"),
    );
    this.catalog.updateSites((site) => ({
      ...site,
      managerMemberships: [
        ...(site.managerMemberships || []).filter(
          (m) =>
            m.personId !== person.personId &&
            m.userId !== person.personId &&
            !(current?.legacyUserIds || []).includes(m.userId),
        ),
        ...assignedSites
          .filter((m) => m.siteId === site.siteId)
          .map((m) => ({ ...m, ...person, userId: person.personId })),
      ],
    }));
    await sendNewAssignmentInvites(
      this,
      assignedSites,
      new Set((current?.assignedSites || []).map((site) => site.siteId)),
    );
    feedback.success();
    form.dataset.isDirty = "false";
    if (visit !== this.visit) return true;
    if (returnAfterSave(this)) return true;
    if (form.dataset.returnSite) {
      navigate(
        `/sites/${encodeURIComponent(form.dataset.returnSite)}?section=details`,
      );
      return true;
    }
    this.moveToManager(person.personId);
    this.state.siteManager = manager;
    this.render();
    return true;
  },
  async archivePerson() {
    const manager = this.state.siteManager;
    const button = this.querySelector("[data-archive-person]");
    if (
      !manager?.personId ||
      !(button instanceof HTMLButtonElement) ||
      button.disabled
    )
      return;
    const visit = this.visit;
    button.disabled = true;
    try {
      await adminApi.archivePerson(manager.personId, manager.revision);
      this.catalog.invalidate("managers");
      if (visit !== this.visit) return;
      const form = this.querySelector("#site-manager-record-form");
      if (form) form.dataset.isDirty = "false";
      navigate("/managers");
    } catch (error) {
      if (visit !== this.visit) return;
      if (error.message === "person_has_active_assignments") {
        correctionLink(
          button,
          "assignments",
          location.pathname + "?fix=assignments",
        );
      }
      this.reportError(
        appMessageError(
          t(
            error instanceof Error &&
              error.message === "person_has_active_assignments"
              ? "admin.managers.archiveActiveAssignments"
              : "admin.managers.archiveFailed",
          ),
        ),
      );
    } finally {
      button.disabled = false;
    }
  },
  async removeSiteManager() {
    const feedback = actionFeedback("admin.toast.managerDeleted");
    try {
      const manager = this.state.siteManager;
      const returnSite = new URLSearchParams(window.location.search).get(
        "returnSite",
      );
      if (!manager) return;
      try {
        await adminApi.removeSiteManager(manager.programId, manager.userId);
        feedback.success();
        this.catalog.invalidate("managers");
        this.state.siteManager = null;
        const form = this.querySelector("#site-manager-record-form");
        if (form) form.dataset.isDirty = "false";
        const affected = new Set(
          (manager.assignedSites || []).map((site) => site.siteId),
        );
        this.catalog.updateSites((site) => {
          if (!affected.has(site.siteId)) return site;
          const { managerMemberships, ...rest } = site;
          return rest;
        });
        await this.loadSiteManagers(true);
        navigate(
          returnSite
            ? `/sites/${encodeURIComponent(returnSite)}?section=details`
            : "/managers",
        );
      } catch (error) {
        feedback.failure(error);
        if (
          [
            "program_primary_contact_in_use",
            "site_primary_contact_in_use",
          ].includes(error.message)
        ) {
          const button = this.querySelector("[data-remove-site-manager]");
          correctionLink(
            button,
            "primary",
            manager.programId
              ? "/programs/" +
                  encodeURIComponent(manager.programId) +
                  "?fix=primary"
              : "",
            (manager.assignedSites ?? []).map((site) => ({
              label: site.siteName || site.name || site.siteId,
              path:
                "/sites/" +
                encodeURIComponent(site.siteId) +
                "?section=details&fix=contact",
            })),
          );
        }
        this.reportError(
          appMessageError(
            error instanceof Error &&
              [
                "site_primary_contact_in_use",
                "program_primary_contact_in_use",
              ].includes(error.message)
              ? t("admin.programs.reassignPrimaryBeforeRemoval")
              : error instanceof Error &&
                  error.message === "manager_removal_conflict"
                ? "The manager or one of their Site assignments changed. Reload and try again."
                : "The manager could not be removed. Try again.",
          ),
        );
      }
    } catch (error) {
      feedback.failure(error);
      throw error;
    }
  },
};

/** The Site Access tab's manager forms, mixed into the Site page. */
export const siteManagerAccessActions = {
  /** @param {HTMLFormElement} form */
  async createSiteManagerFromAccess(form) {
    const feedback = actionFeedback("admin.toast.managerAssigned");
    try {
      if (form.dataset.saving) return;
      form.dataset.saving = "true";
      const save = form.querySelector('button[type="submit"]');
      const cancel = form.querySelector("[data-cancel-new-site-manager]");
      save.disabled = true;
      cancel.disabled = true;
      const siteId = this.state.site.siteId;
      const visit = this.visit;
      let assignedMembership;
      let emailRequested = false;
      try {
        const data = new FormData(form);
        emailRequested = Boolean(data.get("email-enrollment-link"));
        const values = {
          firstName: formValue(data, "new-manager-first-name"),
          lastName: formValue(data, "new-manager-last-name"),
          phone: formValue(data, "new-manager-phone"),
          phoneExtension: formValue(data, "new-manager-extension"),
          email: formValue(data, "new-manager-email"),
          siteManager: true,
        };
        const result = await adminApi.createPersonAtSite(
          siteId,
          values,
          personRequestId(form, siteId, values),
        );
        assignedMembership = result.membership;
        feedback.changed();
        feedback.success();
        this.catalog.invalidate("managers");
      } catch (error) {
        feedback.failure(error);
        showFormSaveError(
          form,
          adminErrorMessage(error, t, t("admin.programs.staffSaveError")),
        );
        delete form.dataset.saving;
        save.disabled = false;
        cancel.disabled = false;
        return;
      }
      if (emailRequested && assignedMembership) {
        const release = beginEnrollmentRequest(this, "site", siteId);
        try {
          if (!release) throw new Error("enrollment_request_pending");
          const sent = await adminApi.createManagerGrant(
            siteId,
            assignedMembership.membershipId,
            "link",
          );
          if (sent.grant?.deliveryStatus !== "accepted")
            throw new Error("enrollment_email_failed");
          notifyAdmin("admin.enrollment.emailed", "success");
        } catch {
          notifyAdmin("admin.enrollment.createdEmailFailed", "error");
        } finally {
          release?.();
        }
      }
      form.closest("dialog")?.close();
      if (visit !== this.visit) return;
      try {
        if (
          (await this.reloadSite(siteId, visit)) &&
          !this.hasUnsavedChanges() &&
          returnAfterSave(this)
        )
          return;
        this.querySelector(
          "#manager-membership-form [data-manager-search]",
        )?.focus();
      } catch (error) {
        feedback.failure(error);
        this.reportError(error);
      }
    } catch (error) {
      feedback.failure(error);
      throw error;
    }
  },
  async addManagerMembership(form) {
    const feedback = actionFeedback("admin.toast.managerAssigned");
    try {
      if (!this.state.site) return;
      const { siteId, leadProgramId } = this.state.site;
      const visit = this.visit;
      const data = new FormData(form);
      const user = this.state.availableSiteUsers.find(
        (item) => item.userId === formValue(data, "manager-user-id"),
      );
      if (!user?.email)
        throw appMessageError(t("admin.relationships.chooseManager"));
      if (user.personId) await adminApi.assignPersonToSite(siteId, user);
      else
        await adminApi.createManagerMembership(
          siteId,
          `${user.firstName} ${user.lastName}`.trim(),
          user.email,
          leadProgramId,
          user.userId,
        );
      feedback.success();
      this.catalog.invalidate("managers");
      form.reset();
      if ((await this.reloadSite(siteId, visit)) && !this.hasUnsavedChanges())
        returnAfterSave(this);
    } catch (error) {
      feedback.failure(error);
      throw error;
    }
  },
  /** @param {string} membershipId */
  async deactivateManagerMembership(membershipId) {
    const feedback = actionFeedback("admin.toast.managerRemoved");
    try {
      if (!this.state.site) return;
      const siteId = this.state.site.siteId;
      const visit = this.visit;
      const membership = this.state.managerMemberships.find(
        (item) => item.membershipId === membershipId,
      );
      const result = membership?.legacyAssignment
        ? {
            ...(await adminApi.unassignSiteUser(siteId, membership.userId)),
            revokedBindingCount: 0,
          }
        : await adminApi.deactivateManagerMembership(siteId, membershipId);
      feedback.success();
      this.catalog.invalidate("managers");
      if (!(await this.reloadSite(siteId, visit))) return;
      this.state.revocationMessage = `${membership?.name || "Site Manager"} removed; ${result.revokedBindingCount} Manager binding${result.revokedBindingCount === 1 ? "" : "s"} revoked at this Site.`;
      this.render();
    } catch (error) {
      feedback.failure(error);
      throw error;
    }
  },
  /** @param {string} membershipId */
  openManagerMembershipRemoval(membershipId) {
    const membership = this.state.managerMemberships.find(
      (item) => item.membershipId === membershipId,
    );
    if (!membership) return;
    this.state.managerMembershipRemovalTarget = membership;
    this.render();
    this.querySelector("#remove-manager-membership-dialog")?.showModal();
  },

  async issueManagerGrant(membershipId, deliveryMode = "link") {
    const release = beginEnrollmentRequest(
      this,
      "site",
      this.state.site?.siteId,
    );
    if (!release) return;
    this.clearError();
    const feedback = actionFeedback("admin.enrollment.emailed");
    const visit = this.visit;
    const siteId = this.state.site?.siteId;
    try {
      if (!this.state.site) return;
      const { leadProgramId } = this.state.site;
      const membership = this.state.managerMemberships.find(
        (item) => item.membershipId === membershipId,
      );
      if (membership?.legacyAssignment) {
        const linked = await adminApi.createManagerMembership(
          siteId,
          membership.name,
          membership.email,
          leadProgramId,
          membership.userId,
        );
        feedback.changed();
        membershipId = linked.membership.membershipId;
        // The link still goes out; only the page the user left skips the redraw.
        if (visit === this.visit) {
          this.state.managerMemberships = this.state.managerMemberships.map(
            (item) => (item === membership ? linked.membership : item),
          );
          this.render();
        }
      }
      const created = await adminApi.createManagerGrant(
        siteId,
        membershipId,
        deliveryMode,
      );
      feedback.success(
        created.grant?.deliveryStatus === "accepted"
          ? deliveryMode === "code"
            ? "admin.enrollment.codeEmailed"
            : "admin.enrollment.emailed"
          : "admin.toast.enrollmentEmailFailed",
        created.grant?.deliveryStatus === "accepted" ? "success" : "error",
      );
      if ((await this.refreshSiteAccess(siteId, false, visit)) === false)
        return;
      this.state.managerGrants = attachCreatedEnrollmentUrl(
        this.state.managerGrants,
        created,
      );
      this.render();
    } catch (error) {
      let translated = false;
      if (error.message === "provider_manager_grant_already_active") {
        if (
          visit === this.visit &&
          this.querySelector(".site-enrollment-history")
        )
          correctionLink(
            this.querySelector(
              `[data-issue-manager-grant="${CSS.escape(membershipId)}"]`,
            )?.closest("li"),
            "history",
            "/sites/" +
              encodeURIComponent(siteId) +
              "?section=access&fix=history",
          );
        error.message = t("admin.enrollment.alreadyActive");
        translated = true;
      } else if (
        ["provider_manager_grant_conflict", "manager_grant_conflict"].includes(
          error.message,
        )
      ) {
        error.message = t("admin.enrollment.conflict");
        translated = true;
      }
      // Only these two translated messages; other server text stays out of the toast.
      feedback.failure(error, {
        message: translated ? error.message : undefined,
      });
      // The toast already told the user; manager.bindings.js ignores this rejection.
      throw error;
    } finally {
      release();
    }
  },

  copyManagerGrant: copyEnrollmentLink,
  /** @param {string} grantId */
  async cancelManagerGrant(grantId) {
    const feedback = actionFeedback("admin.toast.linkCancelled");
    try {
      if (!this.state.site) return;
      const siteId = this.state.site.siteId;
      const visit = this.visit;
      await adminApi.cancelManagerGrant(siteId, grantId);
      feedback.success();
      await this.refreshSiteAccess(siteId, true, visit);
    } catch (error) {
      feedback.failure(error);
      throw error;
    }
  },
};
