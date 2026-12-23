import { resolveBinding } from "./device-bindings.js";
import { randomUUID } from "node:crypto";
import { providerInvitationAuthority } from "../lib/provider-invitation-authority.js";
import { deviceLivenessProblem } from "../lib/device-liveness.js";
import { bindingLifecycleValid } from "./devices.js";
import { getDynamoTableName } from "../config.js";
import { jsonResponse } from "../http.js";
import {
  adminPrincipal,
  authorizeSiteChanges,
  isComplianceSupervisor,
} from "../lib/admin-auth.js";
import { getPerson, personPut, preparePersonUpdate } from "../lib/people.js";
import {
  assignmentPointerDelete,
  assignmentPointerPut,
} from "../lib/assignment-pointers.js";
import { sitePrimaryContactChange } from "../lib/site-primary-contact.js";
import { queryAllItems } from "../lib/query-all-items.js";
import { authorizePersonUpdate } from "./admin-people.js";
import {
  findTrainingSite,
  matchesTrainingPerson,
  normalizeTrainingValue,
  trainingAssignmentChanged,
} from "../lib/training-details.js";
import { isUsPhoneValid } from "../lib/us-phone.js";
import {
  abandonUnissuedTrainingInvitation,
  trainingProvisioning,
} from "./provisioning.js";
import {
  trainingGet,
  trainingBumpRevision,
  trainingAttendanceWrites,
  trainingPut,
  trainingRows,
  trainingWrite,
} from "../lib/training-store.js";

/** @typedef {import("aws-lambda").APIGatewayProxyEventV2} Event */
/** @typedef {Record<string, any>} Row */
/** @typedef {NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>} Writes */
/** @typedef {{siteManager: boolean, now: string}} RoleChange */
/** @param {number} status @param {string} error */
const problem = (status, error) => jsonResponse(status, { error });
const contactFields = [
  "firstName",
  "lastName",
  "email",
  "phone",
  "phoneExtension",
];
const targetPattern = /^[a-z0-9][a-z0-9_-]{0,989}$/i;
const invitationRoles = /** @type {const} */ ({
  "Site manager": "site-managers",
  "Provider manager": "provider-managers",
  "Team member": "site-team-invitations",
});

/** @param {string} siteId @param {string} bindingId @param {"general"|"manager"} access @param {Date} now */
async function activeTrainingBinding(siteId, bindingId, access, now) {
  if (!bindingId) return false;
  const binding = await trainingGet(
    `SITE#${siteId}`,
    `DEVICE_BINDING#${bindingId}`,
  );
  if (
    !binding ||
    binding.accessLevel !== access ||
    deviceLivenessProblem(binding, now)
  )
    return false;
  const device = await trainingGet(
    `PHYSICAL_DEVICE#${binding.physicalDeviceId}`,
    "#META",
  );
  return (
    !deviceLivenessProblem(device, now) &&
    (await bindingLifecycleValid(/** @type {any} */ (binding), access))
  );
}

/** @param {string} role @param {string} target @param {string} email */
async function hasUsableTrainingInviteOrAccess(role, target, email) {
  const provider = role === "Provider manager";
  const team = role === "Team member";
  const pk = `${provider ? "PROVIDER" : "SITE"}#${target}`;
  const prefix = provider
    ? "PROVIDER_MANAGER_GRANT#"
    : team
      ? "STAFF_GRANT#"
      : "MANAGER_GRANT#";
  if (!provider && !team) {
    const memberships = await trainingRows(pk, "MANAGER_MEMBERSHIP#");
    const matching = memberships.filter(
      (membership) =>
        membership.status === "active" &&
        String(membership.email ?? "")
          .trim()
          .toLowerCase() === email,
    );
    if (matching.length) {
      const bindings = await trainingRows(pk, "DEVICE_BINDING#");
      for (const binding of bindings) {
        if (
          matching.some(
            ({ membershipId }) => membershipId === binding.membershipId,
          ) &&
          (await activeTrainingBinding(
            target,
            binding.bindingId ?? binding.sk.slice("DEVICE_BINDING#".length),
            "manager",
            new Date(),
          ))
        )
          return true;
      }
    }
  }
  const grants = await trainingRows(pk, prefix);
  if (!provider && !team)
    grants.push(
      ...(await trainingRows(pk, "STAFF_GRANT#")).filter(
        (grant) => grant.accessLevel === "manager",
      ),
    );
  const now = new Date();
  const nowIso = now.toISOString();
  for (const grant of grants) {
    if (
      (team && grant.accessLevel !== "general") ||
      String(grant.issuedTo ?? "")
        .trim()
        .toLowerCase() !== email
    )
      continue;
    if (grant.status === "redeemed") {
      if (provider) {
        if (!grant.redeemedEnrollmentId) continue;
        const enrollment = await trainingGet(
          pk,
          `PROVIDER_MANAGER_ENROLLMENT#${grant.redeemedEnrollmentId}`,
        );
        if (enrollment?.status !== "active") continue;
        const physicalId = enrollment.physicalDeviceId;
        if (!physicalId) continue;
        const pointers = await trainingRows(
          "PHYSICAL_DEVICE#" + physicalId,
          "BINDING#",
        );
        const authorities = new Map();
        for (const pointer of pointers) {
          const live = await resolveBinding(
            pointer,
            physicalId,
            true,
            authorities,
          );
          if (
            live?.binding.providerId === target &&
            live.binding.providerEnrollmentId === grant.redeemedEnrollmentId &&
            live.enrollment
          )
            return true;
        }
      } else if (
        await activeTrainingBinding(
          target,
          grant.redeemedBindingId,
          team ? "general" : "manager",
          now,
        )
      )
        return true;
      continue;
    }
    if (
      grant.status !== "pending" ||
      grant.deliveryStatus !== "accepted" ||
      !grant.tokenHash ||
      !(grant.expiresAt > nowIso)
    )
      continue;
    const [destination, lookup] = await Promise.all([
      trainingGet(pk, "#META"),
      trainingGet(`ENROLLMENT_TOKEN#${grant.tokenHash}`, "#META"),
    ]);
    if (
      !destination ||
      destination.status === "inactive" ||
      lookup?.grantPk !== pk ||
      lookup?.grantSk !== grant.sk
    )
      continue;
    if (
      !provider &&
      grant.siteCredentialGeneration !== undefined &&
      Number(grant.siteCredentialGeneration) !==
        Number(destination.siteCredentialGeneration ?? 0)
    )
      continue;
    if (team && grant.issuerAuthorityScope === "provisioning") return true;
    if (grant.issuerAuthorityScope === "provider") {
      const issuer = await trainingGet(
        pk,
        `DEVICE_BINDING#${grant.issuedByBindingId}`,
      );
      if (
        !(await providerInvitationAuthority(
          getDynamoTableName(),
          destination,
          issuer,
          grant,
        ))
      )
        continue;
    }
    if (!grant.membershipId) continue;
    const membershipKey = provider ? "PROVIDER_MANAGER" : "MANAGER_MEMBERSHIP";
    const pointerKey = provider
      ? "PROVIDER_MANAGER_GRANT_CURRENT"
      : grant.issuedBy === "manager-email-recovery"
        ? "MANAGER_RECOVERY_GRANT_CURRENT"
        : "MANAGER_GRANT_CURRENT";
    const [membership, pointer] = await Promise.all([
      trainingGet(pk, `${membershipKey}#${grant.membershipId}`),
      trainingGet(pk, `${pointerKey}#${grant.membershipId}`),
    ]);
    if (
      membership?.status !== "active" ||
      Number(membership.generation ?? 0) !==
        Number(grant.membershipGeneration ?? -1) ||
      (pointer && pointer.grantId !== grant.grantId)
    )
      continue;
    if (!provider) return true;
    const sites = (await trainingRows(pk, "SITE#")).filter(
      (site) => site.status !== "inactive",
    );
    if (sites.length) return true;
  }
  return false;
}

/** Resolve only an unambiguous destination before suppressing invitation review. @param {Row} details */
export async function trainingRosterNeedsInvite(details) {
  let target = details.siteId;
  if (details.role === "Provider manager" && details.providerId) {
    target = details.providerId;
  } else if (details.role === "Provider manager") {
    if (!details.provider) return true;
    const providers = await trainingRows("PROVIDER_SEARCH#ACTIVE");
    const matches = providers.filter(
      (provider) =>
        normalizeTrainingValue(provider.name) ===
        normalizeTrainingValue(details.provider),
    );
    target = matches.length === 1 ? matches[0].providerId : "";
  } else if (!target) {
    if (!details.siteName && !details.site) return true;
    const sites = await trainingRows("SITE_SEARCH#ACTIVE");
    target = findTrainingSite(sites, details)?.siteId;
  }
  return (
    !target ||
    !(await hasUsableTrainingInviteOrAccess(
      details.role,
      target,
      details.email,
    ))
  );
}

/** @param {Event} event @param {Row} meta @param {Record<string, unknown>} body */
export async function trainingAttendeeAction(event, meta, body) {
  const id = String(body.attendeeId ?? "");
  if (!targetPattern.test(id)) return problem(400, "training_invalid_details");
  const attendee = await trainingGet(meta.pk, `LIVE#ATTENDEE#${id}`);
  if (!attendee) return problem(404, "training_not_found");
  const linkOnly = body.action === "linkAttendance";
  if (
    (body.action === "correct" || linkOnly) &&
    body.attendeeRevision !== undefined &&
    body.attendeeRevision !== attendee.revision
  )
    return problem(409, "training_conflict");
  if (body.action === "manualInvite") {
    if (!attendee.needsInvite || attendee.invitation)
      return problem(409, "training_invite_conflict");
    return saveOutcome(meta, attendee, {
      invitationStatus: "manual",
      invitedAt: new Date().toISOString(),
    });
  }
  const index = Number(body.detailIndex);
  const details = attendee.details[index];
  if (!Number.isInteger(index) || !details)
    return problem(400, "training_invalid_details");
  if (body.action === "correct" || linkOnly) {
    const person = await getPerson(String(body.personId || ""));
    if (!person || person.status !== "active")
      return problem(404, "person_not_found");
    const existing = attendee.originals?.[index] ?? (linkOnly ? details : null);
    const outcomes = attendee.corrections ?? {};
    const previous = outcomes[index];
    const linkedId = attendee.personId ?? previous?.personId;
    if (
      !existing ||
      (linkedId
        ? linkedId !== person.personId
        : !matchesTrainingPerson(existing, person))
    )
      return problem(409, "training_person_mismatch");
    if (previous?.status === "saved") return jsonResponse(200, { saved: true });
    if (body.personRevision !== person.revision)
      return problem(409, "person_update_conflict");

    if (linkOnly) {
      if (!attendee.checkedInAt)
        return problem(409, "training_invalid_details");
      if (linkedId) return jsonResponse(200, { saved: true });
      return saveOutcome(
        meta,
        attendee,
        {
          corrections: {
            ...outcomes,
            [index]: { personId: person.personId, status: "linked" },
          },
        },
        [
          ...trainingAttendanceWrites(person.personId, meta, attendee),
          {
            ConditionCheck: {
              TableName: getDynamoTableName(),
              Key: { pk: person.pk, sk: person.sk },
              ConditionExpression: "revision = :expected",
              ExpressionAttributeValues: { ":expected": person.revision },
            },
          },
        ],
      );
    }

    const contact = Object.fromEntries(
      contactFields.map((field) => [
        field,
        details[field] !== existing[field]
          ? details[field]
          : String(person[field] ?? ""),
      ]),
    );
    const contactChanged = contactFields.some(
      (field) => contact[field] !== String(person[field] ?? ""),
    );
    if (contactChanged) {
      const denied = await authorizePersonUpdate(event, person, contact);
      if (denied) return denied;
    }
    const assignment = trainingAssignmentChanged(
      existing,
      details,
      Boolean(attendee.personId),
    )
      ? await prepareAssignment(event, person, existing, details, body, contact)
      : null;
    if (assignment && "statusCode" in assignment) return assignment;

    const actor = adminPrincipal(event).subject;
    /** @type {Writes} */
    const writes = assignment?.writes ?? [];
    const role = assignment?.role;
    const move = assignment?.move;
    const sources = move
      ? person.sources.map((/** @type {{pk:string,sk:string}} */ source) =>
          source.pk === move.from && source.sk === move.sk
            ? { ...source, pk: move.to }
            : source,
        )
      : person.sources;
    if (contactChanged) {
      let contactWrites;
      try {
        ({ writes: contactWrites } = await preparePersonUpdate(
          person,
          contact,
          actor,
        ));
      } catch (error) {
        if (
          error instanceof Error &&
          [
            "invalid_person_contact",
            "affiliation_not_found",
            "person_source_conflict",
            "person_email_in_use",
          ].includes(error.message)
        )
          return problem(409, error.message);
        throw error;
      }
      const personWrite = contactWrites[0].Put;
      if (!personWrite?.Item) throw new Error("Missing prepared person update");
      personWrite.Item.sources = sources;
      if (role) personWrite.Item.siteManager = role.siteManager;
      const staffWrite =
        assignment &&
        contactWrites.find(
          ({ Put }) =>
            Put?.Item?.pk === assignment.staffGuard.Key.pk &&
            Put?.Item?.sk === assignment.staffGuard.Key.sk,
        )?.Put;
      if (staffWrite?.Item && assignment) {
        const guard = assignment.staffGuard;
        // The prepared contact update and the assignment must use the same staff revision.
        if (
          staffWrite.ExpressionAttributeValues?.[":updated"] !==
          guard.ExpressionAttributeValues[":updated"]
        )
          return problem(409, "training_conflict");
        staffWrite.ConditionExpression += " AND #status = :active";
        staffWrite.ExpressionAttributeNames = { "#status": "status" };
        staffWrite.ExpressionAttributeValues = {
          ...staffWrite.ExpressionAttributeValues,
          ":active": "active",
        };
        if (role) staffWrite.Item.siteManager = role.siteManager;
      } else if (assignment)
        writes.push(staffAssignmentWrite(assignment.staffGuard, role));
      writes.push(
        ...contactWrites.filter(
          ({ Put }) =>
            !move || Put?.Item?.pk !== move.from || Put?.Item?.sk !== move.sk,
        ),
      );
    } else {
      if (assignment)
        writes.push(staffAssignmentWrite(assignment.staffGuard, role));
      if (assignment && (role || move)) {
        writes.push(
          personPut(
            {
              ...person,
              siteManager: role?.siteManager ?? person.siteManager,
              sources,
              revision: randomUUID(),
              updatedAt: assignment.now,
              updatedBy: actor,
            },
            person.revision,
          ),
        );
      } else {
        writes.push({
          ConditionCheck: {
            TableName: getDynamoTableName(),
            Key: { pk: person.pk, sk: person.sk },
            ConditionExpression: "revision = :expected",
            ExpressionAttributeValues: { ":expected": person.revision },
          },
        });
      }
    }
    return saveOutcome(
      meta,
      attendee,
      {
        corrections: {
          ...outcomes,
          [index]: { personId: person.personId, status: "saved" },
        },
      },
      [
        ...writes,
        ...(linkedId
          ? []
          : trainingAttendanceWrites(person.personId, meta, attendee)),
      ],
    );
  }
  if (!attendee.needsInvite && !attendee.invitation)
    return problem(409, "training_invite_conflict");
  return invite(event, meta, attendee, body, details);
}

/** @param {Event} event @param {Row} person @param {Row} original @param {Row} details @param {Record<string, unknown>} body @param {Record<string,string>} contact */
async function prepareAssignment(
  event,
  person,
  original,
  details,
  body,
  contact,
) {
  const sourceId = String(original.siteId || body.originalSiteId || "");
  const targetId = String(details.siteId || body.siteId || "");
  if (!targetPattern.test(sourceId) || !targetPattern.test(targetId))
    return problem(400, "training_choose_site");
  const denied = await authorizeSiteChanges(event, [sourceId, targetId]);
  if (denied) return denied;
  const [source, target] = await Promise.all(
    [sourceId, targetId].map((id) => trainingGet(`SITE#${id}`, "#META")),
  );
  if (
    !source ||
    !target ||
    source.status !== "active" ||
    target.status !== "active"
  )
    return problem(404, "site_not_found");
  if (source.leadProgramId !== target.leadProgramId || !source.leadProgramId)
    return problem(409, "training_assignment_unsupported");
  const programId = source.leadProgramId;
  const sources = person.sources.filter(
    (/** @type {Row} */ item) =>
      item.pk === `PROGRAM#${programId}` && item.sk.startsWith("USER#"),
  );
  if (sources.length !== 1)
    return problem(409, "training_assignment_unsupported");
  const userId = sources[0].sk.slice(5);
  const sk = `ASSIGNED_USER#${userId}`;
  const [assignment, staff, existingTarget] = await Promise.all([
    trainingGet(source.pk, sk),
    trainingGet(sources[0].pk, sources[0].sk),
    sourceId === targetId ? null : trainingGet(target.pk, sk),
  ]);
  const allowedRoles = ["Site manager", "Program manager"];
  if (
    !staff ||
    staff.personId !== person.personId ||
    staff.status !== "active" ||
    !allowedRoles.includes(original.role) ||
    !allowedRoles.includes(details.role)
  )
    return problem(409, "training_assignment_unsupported");

  const siteManager = details.role === "Site manager";
  const roleChange = Boolean(staff.siteManager) !== siteManager;
  if (roleChange && !isComplianceSupervisor(event))
    return problem(403, "supervisor_required");
  if (
    roleChange &&
    (original.role === details.role ||
      staff.siteAssignmentCount !== 1 ||
      person.sources.length !== 1)
  )
    return problem(409, "training_assignment_unsupported");
  if (!assignment && existingTarget?.programId === programId && !roleChange)
    return null;
  if (
    !assignment ||
    assignment.status !== "active" ||
    assignment.programId !== programId ||
    existingTarget
  )
    return problem(409, "training_assignment_unsupported");
  if (!roleChange && sourceId === targetId) return null;
  // Direct membership and device grants have their own lifecycle. This mutation
  // only moves an existing Program staff assignment within its own Program.
  const TableName = getDynamoTableName();
  const { Items = [] } = await queryAllItems({
    TableName,
    ConsistentRead: true,
    KeyConditionExpression: "pk = :site AND begins_with(sk, :prefix)",
    ExpressionAttributeValues: {
      ":site": source.pk,
      ":prefix": "MANAGER_MEMBERSHIP#",
    },
  });
  if (
    Items.some(
      (row) =>
        row.status === "active" &&
        (row.personId === person.personId ||
          row.userId === userId ||
          row.email === person.email),
    )
  )
    return problem(409, "training_assignment_unsupported");
  const now = new Date().toISOString();
  const guardedStaff = {
    TableName,
    Key: { pk: staff.pk, sk: staff.sk },
    ConditionExpression:
      "personId = :person AND #status = :active AND " +
      (staff.updatedAt
        ? "updatedAt = :updated"
        : "attribute_not_exists(updatedAt)"),
    ExpressionAttributeNames: { "#status": "status" },
    ExpressionAttributeValues: {
      ":person": person.personId,
      ":active": "active",
      ...(staff.updatedAt ? { ":updated": staff.updatedAt } : {}),
    },
  };
  /** @type {Writes} */
  const writes = [];
  const move =
    sourceId !== targetId ? { from: source.pk, to: target.pk, sk } : null;
  if (move) {
    const next = {
      ...assignment,
      ...contact,
      name: `${contact.firstName} ${contact.lastName}`,
      pk: target.pk,
      siteId: targetId,
      updatedAt: now,
    };
    const outgoing = await sitePrimaryContactChange(TableName, sourceId, now, {
      removeUserId: userId,
    });
    const incoming = await sitePrimaryContactChange(TableName, targetId, now, {
      add: next,
    });
    if (
      outgoing.Update.ExpressionAttributeValues[":expected"] !==
        source.managerRosterRevision ||
      incoming.Update.ExpressionAttributeValues[":expected"] !==
        target.managerRosterRevision ||
      outgoing.Update.ExpressionAttributeValues[":expectedUpdatedAt"] !==
        source.updatedAt ||
      incoming.Update.ExpressionAttributeValues[":expectedUpdatedAt"] !==
        target.updatedAt
    )
      return problem(409, "training_conflict");
    const primary = incoming.Update.ExpressionAttributeValues;
    if (primary[":userId"] === userId && primary[":contact"])
      Object.assign(primary[":contact"], contact);
    writes.push(
      {
        Delete: {
          TableName,
          Key: { pk: source.pk, sk },
          ConditionExpression:
            "programId = :program AND " +
            (assignment.updatedAt
              ? "updatedAt = :updated"
              : "attribute_not_exists(updatedAt)"),
          ExpressionAttributeValues: {
            ":program": programId,
            ...(assignment.updatedAt
              ? { ":updated": assignment.updatedAt }
              : {}),
          },
        },
      },
      assignmentPointerDelete(TableName, {
        programId,
        userId,
        siteId: sourceId,
      }),
      assignmentPointerPut(TableName, {
        programId,
        userId,
        siteId: targetId,
        now,
      }),
      trainingPut(next),
      outgoing,
      incoming,
    );
  } else {
    writes.push({
      ConditionCheck: {
        TableName,
        Key: { pk: source.pk, sk: "#META" },
        ConditionExpression:
          "leadProgramId = :program AND " +
          (source.managerRosterRevision === undefined
            ? "attribute_not_exists(managerRosterRevision)"
            : "managerRosterRevision = :roster"),
        ExpressionAttributeValues: {
          ":program": programId,
          ...(source.managerRosterRevision === undefined
            ? {}
            : { ":roster": source.managerRosterRevision }),
        },
      },
    });
  }
  return {
    writes,
    move,
    now,
    staffGuard: guardedStaff,
    role: roleChange ? { siteManager, now } : null,
  };
}

/** @param {NonNullable<Writes[number]["ConditionCheck"]>} guard @param {RoleChange | null | undefined} role */
function staffAssignmentWrite(guard, role) {
  if (!role) return { ConditionCheck: guard };
  return {
    Update: {
      ...guard,
      UpdateExpression: "SET siteManager = :manager, updatedAt = :now",
      ExpressionAttributeValues: {
        ...guard.ExpressionAttributeValues,
        ":manager": role.siteManager,
        ":now": role.now,
      },
    },
  };
}

/** @param {Event} event @param {Row} meta @param {Row} attendee @param {Record<string, unknown>} body @param {Row} details */
async function invite(event, meta, attendee, body, details) {
  const resource =
    invitationRoles[/** @type {keyof typeof invitationRoles} */ (details.role)];
  if (!resource) return problem(400, "training_manual_role");
  const statusOnly = body.action === "inviteStatus";
  let invitation = attendee.invitation;
  if (!invitation && statusOnly) return problem(404, "operation_not_found");
  if (invitation && invitation.resource !== resource)
    return problem(409, "training_invite_conflict");
  const provider = resource === "provider-managers";
  const target = invitation?.target ?? String(body.targetId ?? "");
  if (!targetPattern.test(target)) return problem(400, "training_choose_site");
  if (provider || resource === "site-team-invitations") {
    if (!isComplianceSupervisor(event))
      return problem(403, "supervisor_required");
  } else {
    const denied = await authorizeSiteChanges(event, [target]);
    if (denied) return denied;
  }
  const phone = String(body.invitePhone ?? details.phone ?? "").trim();
  const repairPhone =
    provider &&
    invitation &&
    !invitation.payload.phone &&
    !["accepted", "manual", "existing"].includes(attendee.invitationStatus);
  if (
    provider &&
    !statusOnly &&
    (!invitation || repairPhone) &&
    (!phone || phone.length > 40 || !isUsPhoneValid(phone))
  )
    return problem(400, "training_invalid_details");
  if (repairPhone && !statusOnly) {
    const checkpoint = await trainingProvisioning(
      event,
      resource,
      `training:${meta.id}`,
      invitation.id,
      invitation.payload,
      true,
    );
    if (checkpoint.statusCode !== 404)
      return problem(409, "training_invite_conflict");
  }
  const targetRow = await trainingGet(
    `${provider ? "PROVIDER" : "SITE"}#${target}`,
    "#META",
  );
  if (!targetRow || targetRow.status !== "active")
    return problem(404, "training_not_found");
  if (!invitation || (repairPhone && !statusOnly)) {
    if (!repairPhone && attendee.invitationStatus)
      return problem(409, "training_invite_conflict");
    if (
      !repairPhone &&
      (await hasUsableTrainingInviteOrAccess(
        details.role,
        target,
        details.email,
      ))
    )
      return saveOutcome(meta, attendee, { invitationStatus: "existing" });
    const payload =
      resource === "site-team-invitations"
        ? { siteId: target, email: details.email }
        : {
            [provider ? "providerId" : "siteId"]: target,
            firstName: details.firstName,
            lastName: details.lastName,
            email: details.email,
            ...(resource === "site-managers" &&
            body.replaceScreenInvite === true
              ? { replaceScreenInvite: "yes" }
              : {}),
            ...(provider
              ? {
                  phone,
                  ...(details.phoneExtension
                    ? { phoneExtension: details.phoneExtension }
                    : {}),
                }
              : {}),
          };
    invitation = {
      id: randomUUID(),
      target,
      resource,
      payload,
      createdAt: new Date().toISOString(),
    };
    const saved = await saveOutcome(meta, attendee, {
      invitation,
      invitationStatus: "pending",
    });
    if (saved.statusCode !== 200) return saved;
  }
  if (
    !statusOnly &&
    Date.now() - Date.parse(invitation.createdAt) >= 30 * 86400000
  )
    return problem(409, "training_invite_expired");
  const response = await trainingProvisioning(
    event,
    resource,
    `training:${meta.id}`,
    invitation.id,
    invitation.payload,
    statusOnly,
  );
  if (statusOnly && response.statusCode === 404) {
    return jsonResponse(200, { invitationStatus: "not_submitted" });
  }
  const result = JSON.parse(response.body ?? "{}");
  const invitationStatus = result.invitationStatus ?? result.error ?? "pending";
  const responseStatus = response.statusCode ?? 500;
  const canAbandon =
    !statusOnly &&
    responseStatus >= 400 &&
    responseStatus < 500 &&
    responseStatus !== 429;
  if (invitationStatus !== "operation_not_found") {
    const persisted = await persistInvitationOutcome(
      meta,
      attendee.sk,
      invitation.id,
      invitationStatus,
      canAbandon,
    );
    if (persisted.statusCode !== 200) return persisted;
  }
  const { status, error } = result;
  return jsonResponse(response.statusCode ?? 500, {
    status,
    invitationStatus,
    error:
      error ??
      ((response.statusCode ?? 500) >= 400 ? invitationStatus : undefined),
  });
}

/** @param {Row} meta @param {string} attendeeKey @param {string} invitationId @param {string} status @param {boolean} canAbandon */
async function persistInvitationOutcome(
  meta,
  attendeeKey,
  invitationId,
  status,
  canAbandon,
) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const [current, attendee] = await Promise.all([
      trainingGet(meta.pk, "#META"),
      trainingGet(meta.pk, attendeeKey),
    ]);
    if (
      !current ||
      !attendee ||
      attendee.invitation?.id !== invitationId ||
      attendee.invitationStatus === "accepted"
    )
      return jsonResponse(200, { saved: true });

    const abandon = canAbandon
      ? await abandonUnissuedTrainingInvitation(
          `training:${meta.id}`,
          invitationId,
        )
      : null;
    const outcome = abandon
      ? await saveOutcome(
          current,
          attendee,
          { invitation: null, invitationStatus: null },
          [abandon],
        )
      : await saveOutcome(current, attendee, {
          invitationStatus: status,
          ...(status === "accepted"
            ? { invitedAt: new Date().toISOString() }
            : {}),
        });
    if (outcome.statusCode !== 409) return outcome;
    await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
  }
  return problem(409, "training_conflict");
}

/** @param {Row} meta @param {Row} attendee @param {Row} patch @param {Writes} [writes] */
async function saveOutcome(meta, attendee, patch, writes = []) {
  if (writes.length > 98) return problem(409, "person_update_limit_exceeded");
  const next = { ...attendee, ...patch, revision: attendee.revision + 1 };
  const saved = await trainingWrite([
    trainingPut(next, attendee.revision),
    trainingBumpRevision(meta.pk),
    ...writes,
  ]);
  return saved
    ? jsonResponse(200, { saved: true })
    : problem(409, "training_conflict");
}
