import {
  activeEnrollment,
  canAddProviderSite,
  providerDiscoverySites,
  providerSiteState,
  enrollmentCheck,
  providerBindingId,
  providerSelectionPartition,
} from "../lib/provider-enrollment.js";
import { boundedReads } from "../lib/admin-site-reads.js";
import { providerInvitationAuthority } from "../lib/provider-invitation-authority.js";
import { queryAllItems } from "../lib/query-all-items.js";
import { deviceLivenessProblem } from "../lib/device-liveness.js";
import { withMediaCookies } from "../lib/media-cookie.js";
import { bindingLifecycleValid } from "./devices.js";
import { randomUUID } from "node:crypto";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { getDynamoTableName } from "../config.js";
import { ddb } from "../db.js";
import { jsonResponse, readJsonBody } from "../http.js";
import { sessionRotationItem } from "../lib/device-session.js";
import {
  contextSession,
  contextSessionWrite,
  deviceSessionMatches,
} from "../lib/device-context-sessions.js";
import {
  canonicalAccessLevel,
  mintAccessToken,
  mintRefreshToken,
} from "../lib/device-token.js";
import {
  deriveActorId,
  deriveSiteId,
  deriveSessionId,
  deriveDeviceGeneration,
} from "../lib/principal.js";

const ACCESS_TTL_SECONDS = 15 * 60;
const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Derive choices only from live bindings on this physical device. The original
 * site list also serves as a deny list for removed legacy bindings.
 * @param {string} physicalDeviceId */
async function discover(physicalDeviceId) {
  const result = await queryAllItems({
    TableName: getDynamoTableName(),
    KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
    ExpressionAttributeValues: {
      ":pk": "PHYSICAL_DEVICE#" + physicalDeviceId,
      ":prefix": "BINDING#",
    },
    ConsistentRead: true,
  });
  const authorities = new Map();
  const resolved = await boundedReads(result.Items, (pointer) =>
    resolveBinding(pointer, physicalDeviceId, true, authorities, true),
  );
  const bindings = [];
  const known = new Set(result.Items.map((row) => row.bindingId));
  const seen = new Set();
  const choices = new Map();
  for (const source of resolved) {
    if (!source || source.renewable) continue;
    bindings.push(source.publicBinding);
    const { binding, enrollment } = source;
    if (!enrollment || seen.has(binding.providerEnrollmentId)) continue;
    seen.add(binding.providerEnrollmentId);
    const original = new Set(
      (enrollment.siteBindings || []).map(
        (/** @type {any} */ entry) => entry.siteId,
      ),
    );
    const sites = await providerDiscoverySites(binding.providerId);
    for (const site of sites) {
      const bindingId = providerBindingId(
        binding.providerEnrollmentId,
        site.siteId,
      );
      if (
        original.has(site.siteId) ||
        known.has(bindingId) ||
        !canAddProviderSite(enrollment, site)
      )
        continue;
      const publicBinding = {
        ...source.publicBinding,
        bindingId,
        siteId: site.siteId,
        siteName: site.name,
      };
      bindings.push(publicBinding);
      choices.set(bindingId, { source, site });
    }
  }
  for (const target of resolved) {
    if (!target?.renewable) continue;
    const source = resolved.find(
      (r) =>
        r &&
        !r.renewable &&
        r.binding.providerEnrollmentId === target.binding.providerEnrollmentId,
    );
    if (!source) continue;
    bindings.push(target.publicBinding);
    choices.set(target.binding.bindingId, {
      source,
      site: target.site,
      previous: target,
    });
  }
  return { bindings, choices };
}

/** Prepare a first selection under the same authority and expiry as the
 * existing enrollment. Conditional puts preserve per-site revocations.
 * @param {string} physicalDeviceId @param {string} bindingId */
async function prepareProviderBinding(physicalDeviceId, bindingId) {
  const choice = (await discover(physicalDeviceId)).choices.get(bindingId);
  if (!choice) return;
  const { source, site, previous } = choice;
  const parent = source.binding;
  const tableName = getDynamoTableName();
  const authority = await providerInvitationAuthority(
    tableName,
    source.site,
    parent,
  );
  if (!authority) return;
  const now = new Date().toISOString();
  // Fence every prior browser and Home Screen generation, including recovery receipts.
  const floor = previous
    ? Math.max(
        previous.binding.tokenGeneration,
        previous.device.tokenGeneration,
        ...Object.values(previous.device.sessions ?? {}).map(
          (/** @type {any} */ session) => session.tokenGeneration,
        ),
      ) + 1
    : 1;
  const common = {
    physicalDeviceId,
    bindingId,
    siteId: site.siteId,
    status: "active",
    accessLevel: "manager",
    authorityScope: "provider",
    providerId: parent.providerId,
    providerEnrollmentId: parent.providerEnrollmentId,
    providerMembershipId: parent.providerMembershipId,
    providerMembershipGeneration: parent.providerMembershipGeneration,
    providerAccessGeneration: Number(site.providerAccessGeneration ?? 0),
    siteCredentialGeneration: Number(site.siteCredentialGeneration ?? 0),
    enrolledAt: parent.enrolledAt,
    enrolledByGrantId: parent.enrolledByGrantId,
    label: parent.label,
    absoluteExpiresAt: previous
      ? [
          parent.absoluteExpiresAt,
          previous.binding.absoluteExpiresAt,
          previous.device.absoluteExpiresAt,
        ].sort()[0]
      : parent.absoluteExpiresAt,
    inactivityLimitDays: parent.inactivityLimitDays,
    lastSeenAt: now,
    tokenGeneration: floor,
    ...(previous ? { sessionStartGeneration: floor } : {}),
    refreshJti: "",
  };
  const pk = "SITE#" + site.siteId;
  const pointer = {
    pk: "PHYSICAL_DEVICE#" + physicalDeviceId,
    sk: "BINDING#" + bindingId,
    type: "physicalDeviceBindingPointer",
    physicalDeviceId,
    bindingId,
    siteId: site.siteId,
    status: "active",
    accessLevel: "manager",
    createdAt: now,
  };
  const binding = {
    ...common,
    pk,
    sk: "DEVICE_BINDING#" + bindingId,
    type: "deviceBinding",
    entityType: "DEVICE_BINDING",
  };
  /** @type {Record<string, any>} */
  const device = {
    ...common,
    pk,
    sk: "DEVICE#" + bindingId,
    type: "device",
    deviceId: bindingId,
    siteName: site.name,
    registeredAt: now,
    primarySessionKind: "browser",
  };
  return {
    binding,
    device,
    site,
    pointer,
    previous,
    checks: [
      ...authority.checks,
      { ConditionCheck: authority.siteCheck },
      {
        ConditionCheck: {
          ...authority.siteCheck,
          Key: { pk, sk: "#META" },
          ExpressionAttributeValues: {
            ...authority.siteCheck.ExpressionAttributeValues,
            ":authProviderGeneration": common.providerAccessGeneration,
            ":authSiteGeneration": common.siteCredentialGeneration,
          },
        },
      },
      {
        ConditionCheck: {
          TableName: tableName,
          Key: { pk: pointer.pk, sk: "#META" },
          ConditionExpression: "#status = :active",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":active": "active" },
        },
      },
    ],
  };
}

/** @param {NonNullable<Awaited<ReturnType<typeof prepareProviderBinding>>>} pending @param {string} TableName */
function providerSessionWrites(pending, TableName) {
  const { binding, device, pointer, previous } = pending;
  if (!previous) {
    // Keep the cleanup index in the same transaction as first selection.
    // It never grants access and does not grow the enrollment root.
    const selection = {
      pk: providerSelectionPartition(binding.providerEnrollmentId),
      sk: "SITE#" + binding.siteId,
      type: "providerEnrollmentSelection",
      siteId: binding.siteId,
    };
    return [binding, device, pointer, selection].map((Item) => ({
      Put: { TableName, Item, ConditionExpression: "attribute_not_exists(pk)" },
    }));
  }
  // A concurrent refresh, suspension, or site switch must win over a stale read.
  return [
    {
      ConditionCheck: {
        TableName,
        Key: { pk: pointer.pk, sk: pointer.sk },
        ConditionExpression: "#s = :active AND siteId = :site",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":active": "active",
          ":site": pointer.siteId,
        },
      },
    },
    ...[binding, device].map((Item) => {
      const old = Item === binding ? previous.binding : previous.device;
      return {
        Put: {
          TableName,
          Item,
          ConditionExpression:
            "#s = :active AND providerEnrollmentId = :id AND tokenGeneration = :generation AND lastSeenAt = :seen AND " +
            (old.sessions
              ? "#sessions = :sessions"
              : "attribute_not_exists(#sessions)"),
          ExpressionAttributeNames: { "#s": "status", "#sessions": "sessions" },
          ExpressionAttributeValues: {
            ":active": "active",
            ":id": old.providerEnrollmentId,
            ":generation": old.tokenGeneration,
            ":seen": old.lastSeenAt,
            ...(old.sessions ? { ":sessions": old.sessions } : {}),
          },
        },
      };
    }),
  ];
}

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const listDeviceBindings = async (event) => {
  const current = await currentDevice(event);
  if (!current) return jsonResponse(401, { error: "invalid_device_binding" });
  const { bindings } = await discover(current.physicalDeviceId);
  return jsonResponse(200, {
    physicalDeviceId: current.physicalDeviceId,
    currentBindingId: current.deviceId,
    bindings,
  });
};

/** @type {import("aws-lambda").APIGatewayProxyHandlerV2} */
export const selectDeviceBinding = async (event) => {
  let body;
  try {
    body = readJsonBody(event);
  } catch {
    return jsonResponse(400, { error: "invalid_json" });
  }
  const bindingId = String(
    /** @type {Record<string, unknown>} */ (body ?? {}).bindingId ?? "",
  ).trim();
  if (!bindingId) return jsonResponse(400, { error: "binding_required" });
  const current = await currentDevice(event);
  if (!current) return jsonResponse(401, { error: "invalid_device_binding" });
  const tableName = getDynamoTableName();
  const pointerResult = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: {
        pk: `PHYSICAL_DEVICE#${current.physicalDeviceId}`,
        sk: `BINDING#${bindingId}`,
      },
      ConsistentRead: true,
    }),
  );
  const existing = await resolveBinding(
    pointerResult.Item,
    current.physicalDeviceId,
    true,
    new Map(),
    true,
  );
  const pending =
    existing?.renewable || (!pointerResult.Item && bindingId.startsWith("pm-"))
      ? await prepareProviderBinding(current.physicalDeviceId, bindingId)
      : null;
  const resolved = pending ?? (existing?.renewable ? null : existing);
  if (!resolved) return jsonResponse(404, { error: "binding_not_found" });
  const { device, binding, site } = resolved;
  const sessionId = deriveSessionId(event);
  const generation = pending
    ? pending.device.tokenGeneration
    : sessionId
      ? Number(
          device.sessions?.[sessionId]?.tokenGeneration ??
            device.sessionStartGeneration ??
            0,
        ) + 1
      : Number(device.tokenGeneration ?? 0) + 1;
  const [access, refresh] = await Promise.all([
    mintAccessToken(
      {
        siteId: binding.siteId,
        deviceId: binding.bindingId,
        tokenGeneration: generation,
        accessLevel: binding.accessLevel,
        ...(sessionId ? { sessionId } : {}),
      },
      { expiresIn: ACCESS_TTL_SECONDS },
    ),
    mintRefreshToken(
      {
        siteId: binding.siteId,
        deviceId: binding.bindingId,
        tokenGeneration: generation,
        accessLevel: binding.accessLevel,
        ...(sessionId ? { sessionId } : {}),
      },
      { expiresIn: REFRESH_TTL_SECONDS },
    ),
  ]);
  const now = new Date().toISOString();
  const rotation = { generation, refreshJti: refresh.jti, now };
  // Commit the new site, its first session, the source session check and
  // audit together. Racing selections cannot overwrite an existing binding.
  if (pending) {
    if (sessionId) {
      Object.assign(pending.device, {
        sessions: {
          [sessionId]: contextSession(
            device,
            sessionId,
            refresh.jti,
            generation,
            now,
          ),
        },
        primarySessionStatus: "signed_out",
      });
    } else {
      for (const row of [pending.binding, pending.device])
        Object.assign(row, {
          tokenGeneration: generation,
          refreshJti: refresh.jti,
        });
    }
  }
  const sessionWrite =
    sessionId && !pending
      ? contextSessionWrite(
          tableName,
          device,
          sessionId,
          contextSession(device, sessionId, refresh.jti, generation, now),
        )
      : null;
  if (sessionId && !pending && !sessionWrite)
    return jsonResponse(409, { error: "session_limit" });
  const targetWrites = pending
    ? [...pending.checks, ...providerSessionWrites(pending, tableName)]
    : [
        ...(binding.providerEnrollmentId ? [enrollmentCheck(binding)] : []),
        ...(sessionWrite
          ? [
              sessionWrite,
              {
                ConditionCheck: {
                  TableName: tableName,
                  Key: { pk: binding.pk, sk: binding.sk },
                  ConditionExpression: "#status = :active",
                  ExpressionAttributeNames: { "#status": "status" },
                  ExpressionAttributeValues: { ":active": "active" },
                },
              },
            ]
          : [
              sessionRotationItem(tableName, device, rotation),
              sessionRotationItem(tableName, binding, rotation),
            ]),
      ];
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          ...targetWrites,
          ...(binding.bindingId !== current.deviceId &&
          deriveDeviceGeneration(event) !== undefined
            ? [
                {
                  ConditionCheck: {
                    TableName: tableName,
                    Key: { pk: current.pk, sk: current.sk },
                    ConditionExpression:
                      "(attribute_not_exists(#status) OR #status = :active) AND " +
                      (sessionId
                        ? "#sessions.#sid.#status = :active AND #sessions.#sid.tokenGeneration = :generation"
                        : "tokenGeneration = :generation AND (attribute_not_exists(primarySessionStatus) OR primarySessionStatus = :active)"),
                    ExpressionAttributeNames: {
                      "#status": "status",
                      ...(sessionId
                        ? { "#sessions": "sessions", "#sid": sessionId }
                        : {}),
                    },
                    ExpressionAttributeValues: {
                      ":active": "active",
                      ":generation": sessionId
                        ? current.sessions[sessionId].tokenGeneration
                        : current.tokenGeneration,
                    },
                  },
                },
              ]
            : []),
          {
            Put: {
              TableName: tableName,
              Item: {
                pk: `SITE#${binding.siteId}`,
                sk: `AUDIT#${now}#${randomUUID()}`,
                type: "siteAuditEvent",
                eventType: "device_binding_selected",
                siteId: binding.siteId,
                bindingId: binding.bindingId,
                previousBindingId: current.deviceId,
                physicalDeviceId: current.physicalDeviceId,
                actor: `physical-device:${current.physicalDeviceId}`,
                createdAt: now,
              },
            },
          },
        ],
      }),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "TransactionCanceledException"
    ) {
      return jsonResponse(409, { error: "binding_selection_conflict" });
    }
    throw error;
  }
  // A site switch reloads onto Home at once; the new site's media cookie has
  // to be in place before that first paint.
  return withMediaCookies(
    jsonResponse(200, {
      physicalDeviceId: current.physicalDeviceId,
      bindingId: binding.bindingId,
      deviceId: binding.bindingId,
      site: { siteId: binding.siteId, name: site.name },
      accessLevel: binding.accessLevel,
      token: access.token,
      refreshToken: refresh.token,
      expiresIn: access.expiresIn,
      refreshExpiresIn: refresh.expiresIn,
      tokenGeneration: generation,
      absoluteExpiresAt: binding.absoluteExpiresAt,
    }),
    binding.siteId,
  );
};

/**
 * Load the authenticated binding's compatibility record.
 * @param {import("aws-lambda").APIGatewayProxyEventV2} event
 * @returns {Promise<Record<string, any> | null>}
 */
async function currentDevice(event) {
  const authorizedEvent =
    /** @type {import("aws-lambda").APIGatewayProxyEventV2WithJWTAuthorizer} */ (
      /** @type {unknown} */ (event)
    );
  const siteId = deriveSiteId(authorizedEvent);
  const deviceId = deriveActorId(authorizedEvent);
  const result = await ddb.send(
    new GetCommand({
      TableName: getDynamoTableName(),
      Key: { pk: `SITE#${siteId}`, sk: `DEVICE#${deviceId}` },
      ConsistentRead: true,
    }),
  );
  const device = result.Item;
  if (
    !device?.physicalDeviceId ||
    (device.status && device.status !== "active") ||
    deviceLivenessProblem(device, new Date())
  )
    return null;
  const sid = deriveSessionId(event);
  const generation = deriveDeviceGeneration(event);
  if (
    sid
      ? device.sessions?.[sid]?.status !== "active" ||
        Date.parse(device.sessions[sid].expiresAt) <= Date.now()
      : device.primarySessionStatus === "signed_out"
  )
    return null;
  if (
    generation !== undefined &&
    (!deviceSessionMatches(device, {
      sid: sid || undefined,
      ver: generation,
    }) ||
      !(await bindingLifecycleValid(
        /** @type {import('./devices.js').DeviceItem} */ (device),
        canonicalAccessLevel(device.accessLevel),
        undefined,
        true,
      )))
  )
    return null;
  return device;
}

/** @param {Record<string,any>} binding */
async function resolveProviderAuthority(binding) {
  const TableName = getDynamoTableName();
  const pk = "PROVIDER#" + binding.providerId;
  const [enrollment, provider, memberships] = await Promise.all([
    activeEnrollment(binding),
    ddb.send(
      new GetCommand({
        TableName,
        Key: { pk, sk: "#META" },
        ConsistentRead: true,
      }),
    ),
    queryAllItems({
      TableName,
      ConsistentRead: true,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: { ":pk": pk, ":prefix": "PROVIDER_MANAGER#" },
    }),
  ]);
  const member = memberships.Items.find(
    (m) => m.membershipId === binding.providerMembershipId,
  );
  return provider.Item?.status === "active" &&
    member?.status === "active" &&
    member.generation === binding.providerMembershipGeneration
    ? enrollment
    : null;
}

/**
 * Resolve an ownership pointer into a currently usable Site binding.
 * @param {Record<string, any> | undefined} pointer
 * @param {string} physicalDeviceId
 * @param {boolean} [consistentRead] read current authority before minting credentials
 * @param {Map<string,ReturnType<typeof resolveProviderAuthority>>} [authorities] shared only within one device discovery request
 * @param {boolean} [includeRenewable] allow discovery to match an idle site with a live sibling
 * @returns {Promise<null | {renewable:boolean, enrollment: Record<string, any> | null, binding: Record<string, any>, device: Record<string, any>, site: Record<string, any>, publicBinding: Record<string, any>} >}
 */
export async function resolveBinding(
  pointer,
  physicalDeviceId,
  consistentRead = false,
  authorities = new Map(),
  includeRenewable = false,
) {
  if (
    !pointer ||
    pointer.physicalDeviceId !== physicalDeviceId ||
    pointer.status !== "active"
  ) {
    return null;
  }
  const tableName = getDynamoTableName();
  const [bindingResult, deviceResult, siteResult] = await Promise.all([
    ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: {
          pk: `SITE#${pointer.siteId}`,
          sk: `DEVICE_BINDING#${pointer.bindingId}`,
        },
        ...(consistentRead ? { ConsistentRead: true } : {}),
      }),
    ),
    ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: {
          pk: `SITE#${pointer.siteId}`,
          sk: `DEVICE#${pointer.bindingId}`,
        },
        ...(consistentRead ? { ConsistentRead: true } : {}),
      }),
    ),
    ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: `SITE#${pointer.siteId}`, sk: "#META" },
        ...(consistentRead ? { ConsistentRead: true } : {}),
      }),
    ),
  ]);
  const binding = bindingResult.Item;
  const device = deviceResult.Item;
  const site = siteResult.Item;
  const now = new Date().toISOString();
  const inactivityLimitMs =
    Number(binding?.inactivityLimitDays ?? 60) * 24 * 60 * 60 * 1000;
  const lastSeenAt = Date.parse(String(device?.lastSeenAt ?? ""));
  if (
    !binding ||
    binding.physicalDeviceId !== physicalDeviceId ||
    binding.status !== "active" ||
    !["general", "manager"].includes(binding.accessLevel) ||
    binding.absoluteExpiresAt <= now ||
    !device ||
    device.status !== "active" ||
    !Number.isFinite(lastSeenAt) ||
    (binding.authorityScope !== "provider" &&
      Date.now() - lastSeenAt > inactivityLimitMs) ||
    !site ||
    site.status === "inactive" ||
    Number(binding.siteCredentialGeneration ?? 0) !==
      Number(site.siteCredentialGeneration ?? 0)
  ) {
    return null;
  }
  let enrollment = null;
  let renewable = false;
  if (binding.accessLevel === "manager") {
    if (binding.authorityScope === "provider") {
      if (!binding.providerId || site.providerId !== binding.providerId) {
        return null;
      }
      const key = JSON.stringify([
        binding.providerId,
        binding.providerEnrollmentId,
        binding.providerMembershipId,
        binding.providerMembershipGeneration,
      ]);
      if (!authorities.has(key))
        authorities.set(key, resolveProviderAuthority(binding));
      enrollment = (await authorities.get(key)) ?? null;
      if (!enrollment) return null;
      const state = providerSiteState(
        enrollment,
        site,
        binding,
        device,
        pointer,
      );
      renewable = state === "renewable";
      if (state === "blocked" || (renewable && !includeRenewable)) return null;
    } else {
      const membershipResult = await ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: {
            pk: `SITE#${binding.siteId}`,
            sk: `MANAGER_MEMBERSHIP#${binding.membershipId}`,
          },
          ...(consistentRead ? { ConsistentRead: true } : {}),
        }),
      );
      if (
        membershipResult.Item?.status !== "active" ||
        Number(membershipResult.Item?.generation ?? 0) !==
          Number(binding.membershipGeneration ?? -1)
      ) {
        return null;
      }
    }
  }
  return {
    renewable,
    enrollment,
    binding,
    device,
    site,
    publicBinding: {
      bindingId: binding.bindingId,
      siteId: binding.siteId,
      siteName: site.name,
      accessLevel: binding.accessLevel,
      label: binding.label,
      status: binding.status,
      enrolledAt: binding.enrolledAt,
      lastSeenAt: device.lastSeenAt,
      absoluteExpiresAt: binding.absoluteExpiresAt,
    },
  };
}

/**
 * Build one conditional rotating-session update.
 * @param {string} tableName
 * @param {Record<string, any>} item
 * @param {number} generation
 * @param {string} refreshJti
 * @param {string} now
 * @returns {Record<string, any>}
 */
