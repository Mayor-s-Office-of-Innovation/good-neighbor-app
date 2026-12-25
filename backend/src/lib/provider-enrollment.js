import { boundedReads } from "./admin-site-reads.js";
import { deviceLivenessProblem } from "./device-liveness.js";
import { batchGet } from "./status-batch-get.js";
import { queryAllItems } from "./query-all-items.js";
import { createHash } from "node:crypto";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { getDynamoTableName } from "../config.js";

/** Stable across discovery, first selection and retries. Never an access credential.
 * @param {string} enrollmentId @param {string} siteId */
export function providerBindingId(enrollmentId, siteId) {
  return (
    "pm-" +
    createHash("sha256")
      .update(JSON.stringify([enrollmentId, siteId]))
      .digest("hex")
  );
}

/** @param {Record<string,any>} binding */
function enrollmentKey(binding) {
  return {
    pk: "PROVIDER#" + binding.providerId,
    sk: "PROVIDER_MANAGER_ENROLLMENT#" + binding.providerEnrollmentId,
  };
}

/** The root revokes every derived session without enumerating the provider.
 * @param {Record<string,any>} binding */
export async function activeEnrollment(binding) {
  if (!binding.providerEnrollmentId) return null;
  const TableName = getDynamoTableName();
  const [{ Item }, physical] = await Promise.all([
    ddb.send(
      new GetCommand({
        TableName,
        Key: enrollmentKey(binding),
        ConsistentRead: true,
      }),
    ),
    ddb.send(
      new GetCommand({
        TableName,
        Key: { pk: "PHYSICAL_DEVICE#" + binding.physicalDeviceId, sk: "#META" },
        ConsistentRead: true,
      }),
    ),
  ]);
  return physical.Item?.status === "active" &&
    Item?.status === "active" &&
    Item.physicalDeviceId === binding.physicalDeviceId &&
    Item.membershipId === binding.providerMembershipId &&
    Item.membershipGeneration === binding.providerMembershipGeneration
    ? Item
    : null;
}

/** @param {Record<string,any>} binding */
export function enrollmentCheck(binding) {
  return {
    ConditionCheck: {
      TableName: getDynamoTableName(),
      Key: enrollmentKey(binding),
      ConditionExpression:
        "#status = :active AND physicalDeviceId = :device AND membershipId = :member AND membershipGeneration = :generation",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":active": "active",
        ":device": binding.physicalDeviceId,
        ":member": binding.providerMembershipId,
        ":generation": binding.providerMembershipGeneration,
      },
    },
  };
}

/** Check current ownership before showing even a site name.
 * @param {string} providerId */
export async function activeProviderSites(providerId) {
  const { Items } = await queryAllItems({
    TableName: getDynamoTableName(),
    ConsistentRead: true,
    KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
    ExpressionAttributeValues: {
      ":pk": "PROVIDER#" + providerId,
      ":prefix": "SITE#",
    },
  });
  const sites = await batchGet(
    Items.filter((s) => s.status === "active" && s.siteId).map((s) => ({
      pk: "SITE#" + s.siteId,
      sk: "#META",
    })),
  );
  return sites.filter(
    (s) => s.status === "active" && s.providerId === providerId && s.siteId,
  );
}

/** Older resets recorded their time only in the operation written with the generation.
 * Resolve those boundaries once per site, not once per manager.
 * @param {string} providerId */
export async function providerDiscoverySites(providerId) {
  const sites = await activeProviderSites(providerId);
  await boundedReads(
    sites.filter(
      (site) => site.siteCredentialGeneration && !site.siteCredentialResetAt,
    ),
    async (site) => {
      const { Items } = await queryAllItems({
        TableName: getDynamoTableName(),
        ConsistentRead: true,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: {
          ":pk": site.pk,
          ":prefix": "REVOCATION_OPERATION#",
        },
      });
      site.siteCredentialResetAt = Items.find(
        (row) =>
          row.siteCredentialGeneration === site.siteCredentialGeneration &&
          (row.scope === "site" || row.scope === "multi_site"),
      )?.createdAt;
    },
  );
  return sites;
}

/** An unselected site has no saved binding generation. A positive generation
 * requires proof that the enrollment was created after the last reset.
 * @param {Record<string,any>} enrollment @param {Record<string,any>} site */
export function canAddProviderSite(enrollment, site) {
  return (
    Number(site.siteCredentialGeneration ?? 0) === 0 ||
    Date.parse(enrollment.createdAt) > Date.parse(site.siteCredentialResetAt)
  );
}

/** Reflect root revocation in site-level device lists even for sessions
 * created after redemption. Only adjust the read model.
 * @param {Record<string,any>[]} bindings */
export async function reflectEnrollmentRevocations(bindings) {
  const linked = bindings.filter(
    (b) =>
      b.providerEnrollmentId &&
      (b.status === "active" || b.status === "suspended"),
  );
  if (!linked.length) return;
  const keys = new Map(
    linked.map((b) => [JSON.stringify(enrollmentKey(b)), enrollmentKey(b)]),
  );
  const roots = await batchGet([...keys.values()]);
  const active = new Set(
    roots
      .filter((r) => r.status === "active")
      .map((r) => JSON.stringify({ pk: r.pk, sk: r.sk })),
  );
  for (const binding of linked)
    if (!active.has(JSON.stringify(enrollmentKey(binding))))
      binding.status = "revoked";
}

/** A stale site can be selected again only through a separate live sibling.
 * Explicit revocations, suspensions, credential resets and absolute expiry win.
 * @param {Record<string,any>} enrollment
 * @param {Record<string,any>} site
 * @param {Record<string,any>|undefined} binding
 * @param {Record<string,any>|undefined} device
 * @param {Record<string,any>|undefined} pointer
 * @param {Date} [now]
 */
export function providerSiteState(
  enrollment,
  site,
  binding,
  device,
  pointer,
  now = new Date(),
) {
  if (
    !binding ||
    !device ||
    !pointer ||
    !binding.bindingId ||
    pointer.status !== "active" ||
    pointer.siteId !== site.siteId ||
    pointer.bindingId !== binding.bindingId ||
    pointer.physicalDeviceId !== enrollment.physicalDeviceId ||
    site.status !== "active" ||
    !Number.isFinite(Date.parse(device.lastSeenAt))
  )
    return "blocked";
  for (const row of [binding, device]) {
    if (
      row.status !== "active" ||
      row.authorityScope !== "provider" ||
      row.accessLevel !== "manager" ||
      row.siteId !== site.siteId ||
      row.bindingId !== binding.bindingId ||
      row.providerId !== site.providerId ||
      row.physicalDeviceId !== enrollment.physicalDeviceId ||
      row.providerEnrollmentId !== enrollment.enrollmentId ||
      row.providerMembershipId !== enrollment.membershipId ||
      row.providerMembershipGeneration !== enrollment.membershipGeneration ||
      !(row.absoluteExpiresAt > now.toISOString()) ||
      Number(row.siteCredentialGeneration ?? 0) !==
        Number(site.siteCredentialGeneration ?? 0)
    )
      return "blocked";
  }
  if (
    deviceLivenessProblem(device, now) === "inactive" ||
    Number(binding.providerAccessGeneration ?? 0) !==
      Number(site.providerAccessGeneration ?? 0) ||
    Number(device.providerAccessGeneration ?? 0) !==
      Number(site.providerAccessGeneration ?? 0)
  )
    return "renewable";
  return "live";
}

/** A selection survives site reassignment and loss of a physical pointer.
 * @param {string} enrollmentId */
export function providerSelectionPartition(enrollmentId) {
  return "PROVIDER_MANAGER_ENROLLMENT#" + enrollmentId;
}

/** Enumerate persisted bindings even after a site leaves its provider. The
 * physical device may have other enrollments or independent site access.
 * @param {string} providerId @param {Record<string,any>} enrollment */
export async function enrollmentBindings(providerId, enrollment) {
  const list = (/** @type {string} */ pk, /** @type {string} */ prefix) =>
    queryAllItems({
      TableName: getDynamoTableName(),
      ConsistentRead: true,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: { ":pk": pk, ":prefix": prefix },
    });
  const [pointers, selections] = await Promise.all([
    list("PHYSICAL_DEVICE#" + enrollment.physicalDeviceId, "BINDING#"),
    list(providerSelectionPartition(enrollment.enrollmentId), "SITE#"),
  ]);
  const ids = new Map();
  for (const row of pointers.Items) {
    if (row.siteId && row.bindingId) ids.set(row.bindingId, row.siteId);
  }
  for (const { siteId } of selections.Items) {
    if (siteId)
      ids.set(providerBindingId(enrollment.enrollmentId, siteId), siteId);
  }
  for (const { siteId, bindingId } of enrollment.siteBindings ?? []) {
    if (siteId && bindingId) ids.set(bindingId, siteId);
  }
  const rows = await batchGet(
    [...ids].map(([id, site]) => ({
      pk: "SITE#" + site,
      sk: "DEVICE_BINDING#" + id,
    })),
  );
  return rows.filter(
    (b) =>
      b.authorityScope === "provider" &&
      b.providerId === providerId &&
      b.providerEnrollmentId === enrollment.enrollmentId &&
      b.physicalDeviceId === enrollment.physicalDeviceId &&
      b.providerMembershipId === enrollment.membershipId &&
      b.providerMembershipGeneration === enrollment.membershipGeneration,
  );
}
