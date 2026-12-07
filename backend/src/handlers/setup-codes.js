import { createHmac, randomInt } from "node:crypto";
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { getDynamoTableName } from "../config.js";
import { ddb } from "../db.js";
import { normalizeSiteCode } from "./site-code.js";

const CODE_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const SETUP_CODE_TTL_MS = 72 * 60 * 60 * 1000;
const SETUP_CODE_MAX_USES = 3;
const SETUP_CODE_GENERATION_ATTEMPTS = 5;
const SETUP_CODE_ISSUANCE_ATTEMPTS = 5;
const GENERIC_REQUEST_MESSAGE =
  "If that email is authorized for this site, we will send a new setup code.";

/** @type {SecretsManagerClient | undefined} */
let secretsClient;

/** @type {Map<string, string>} */
const setupCodeSecretCache = new Map();

/**
 * @typedef {object} SetupCodeItem
 * @property {string} pk
 * @property {string} sk
 * @property {"setupCode"} type
 * @property {string} codeId
 * @property {string} codeVerifier
 * @property {"pending"|"used"|"revoked"|"expired"} status
 * @property {string} expiresAt
 * @property {number} maxUses
 * @property {number} uses
 * @property {string} siteId
 * @property {string} siteName
 * @property {"general"|"manager"|"admin"} [accessLevel]
 * @property {number} [siteCredentialGeneration]
 * @property {string} [providerId]
 * @property {string} [providerName]
 * @property {string} [providerSiteId]
 * @property {string} [issuedTo]
 * @property {string} [issuedBy]
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {object} LegacySiteCodeItem
 * @property {string} pk
 * @property {string} sk
 * @property {"providerSiteCode"} type
 * @property {string} code
 * @property {boolean} active
 * @property {string} providerSiteId
 * @property {string} siteId
 * @property {string} siteName
 * @property {"general"|"manager"|"admin"} [accessLevel]
 */

/**
 * @typedef {object} ValidSetupCode
 * @property {"setupCode"|"legacy"} kind
 * @property {string} code
 * @property {SetupCodeItem|LegacySiteCodeItem} item
 * @property {string} siteId
 * @property {string} siteName
 * @property {string|undefined} providerSiteId
 * @property {"general"|"manager"} [accessLevel]
 * @property {number} [siteCredentialGeneration]
 */

/**
 * Validate a setup code without consuming one of its allowed bindings.
 * @param {string} rawCode
 * @param {{ now?: Date }} [options]
 * @returns {Promise<ValidSetupCode | null>}
 */
export async function validateSetupCode(rawCode, options = {}) {
  const code = normalizeSiteCode(rawCode);
  if (code.length !== 6) return null;

  const tableName = getDynamoTableName();
  const now = options.now ?? new Date();
  const setup = await getSetupCode(code, tableName);
  if (setup) {
    if (!isSetupCodeUsable(setup, now)) return null;
    const site = await getActiveSite(setup.siteId, tableName);
    if (!site) return null;
    if (
      setup.siteCredentialGeneration !== undefined &&
      Number(setup.siteCredentialGeneration) !==
        Number(site.siteCredentialGeneration ?? 0)
    ) {
      return null;
    }
    if (!(await isCurrentSetupCode(setup, tableName))) return null;
    return {
      kind: "setupCode",
      code,
      item: setup,
      siteId: setup.siteId,
      siteName: setup.siteName,
      providerSiteId: setup.providerSiteId,
      accessLevel: normalizeAccessLevel(setup.accessLevel),
      siteCredentialGeneration: Number(site.siteCredentialGeneration ?? 0),
    };
  }

  // Compatibility path for current local/dev seeds while dynamic issuance rolls
  // out. New production codes should use SETUP_CODE# verifier records.
  const legacy = await getLegacySiteCode(code, tableName);
  if (legacy?.active && legacy.siteId && legacy.siteName) {
    const site = await getActiveSite(legacy.siteId, tableName);
    if (!site) return null;
    return {
      kind: "legacy",
      code,
      item: legacy,
      siteId: legacy.siteId,
      siteName: legacy.siteName,
      providerSiteId: legacy.providerSiteId,
      accessLevel: normalizeAccessLevel(legacy.accessLevel),
      siteCredentialGeneration: Number(site.siteCredentialGeneration ?? 0),
    };
  }

  return null;
}

/**
 * Create a transaction item that consumes one allowed binding from a setup code.
 * Legacy fixed dev codes return null because they do not carry lifecycle state.
 * @param {ValidSetupCode} valid
 * @param {string} nowIso
 * @returns {any}
 */
export function consumeSetupCodeTransactItem(valid, nowIso) {
  if (valid.kind !== "setupCode") return null;
  return {
    Update: {
      TableName: getDynamoTableName(),
      Key: { pk: valid.item.pk, sk: valid.item.sk },
      UpdateExpression:
        "SET uses = uses + :one, updatedAt = :now, lastUsedAt = :now",
      ConditionExpression:
        "#status = :pending AND expiresAt > :now AND uses < maxUses",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":one": 1,
        ":now": nowIso,
        ":pending": "pending",
      },
    },
  };
}

/**
 * Issue a setup code for a site/contact, invalidating any pending code for the
 * same pair before writing the replacement.
 * @param {{ siteId: string, siteName: string, providerId?: string, providerName?: string, providerSiteId?: string, issuedTo: string, issuedBy: string, accessLevel?: "general"|"manager"|"admin", siteCredentialGeneration?: number, now?: Date, generateCode?: () => string }} input
 * @returns {Promise<{ code: string, item: SetupCodeItem }>}
 */
export async function issueSetupCode(input) {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const contactHash = await emailHash(input.issuedTo);
  for (let attempt = 1; attempt <= SETUP_CODE_ISSUANCE_ATTEMPTS; attempt += 1) {
    const current = await getCurrentSetupCodeReference({
      siteId: input.siteId,
      contactHash,
    });
    try {
      return await reserveCurrentSetupCode({
        ...input,
        now,
        nowIso,
        contactHash,
        current,
      });
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
    }
  }
  throw new Error(
    "Unable to issue setup code after bounded contention retries",
  );
}

/**
 * Unknown and legacy values fail closed to general access.
 * @param {unknown} value
 * @returns {"general"|"manager"}
 */
export function normalizeAccessLevel(value) {
  return value === "manager" || value === "admin" ? "manager" : "general";
}

/**
 * @param {string} email
 * @returns {string}
 */
export function normalizeEmail(email) {
  return email.trim().toLowerCase();
}

/**
 * @param {string} email
 * @returns {Promise<string>}
 */
export async function emailHash(email) {
  return createHmac("sha256", await verifierSecret())
    .update(normalizeEmail(email))
    .digest("hex");
}

/** @param {"request" | "invite"} purpose @param {string} value */
export async function provisioningVerifier(purpose, value) {
  return createHmac("sha256", await verifierSecret())
    .update(JSON.stringify(["good-neighbor-provisioning-v1", purpose, value]))
    .digest("hex");
}

/**
 * @returns {string}
 */
export function genericSetupCodeRequestMessage() {
  return GENERIC_REQUEST_MESSAGE;
}

/**
 * @returns {string}
 */
export function generateSetupCode() {
  let code = "";
  for (let i = 0; i < 6; i += 1) {
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

/**
 * @param {string} code
 * @returns {Promise<string>}
 */
export async function setupCodeVerifier(code) {
  return createHmac("sha256", await verifierSecret())
    .update(normalizeSiteCode(code))
    .digest("hex");
}

/**
 * @param {string} code
 * @returns {Promise<string>}
 */
export async function setupCodePk(code) {
  return setupCodePkFromVerifier(await setupCodeVerifier(code));
}

/**
 * @param {string} code
 * @param {string} tableName
 * @returns {Promise<SetupCodeItem | undefined>}
 */
async function getSetupCode(code, tableName) {
  const res = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: { pk: await setupCodePk(code), sk: "#META" },
    }),
  );
  return /** @type {SetupCodeItem | undefined} */ (res?.Item);
}

/**
 * @param {string} code
 * @param {string} tableName
 * @returns {Promise<LegacySiteCodeItem | undefined>}
 */
async function getLegacySiteCode(code, tableName) {
  const res = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: { pk: `SITE_CODE#${code}`, sk: "#META" },
    }),
  );
  return /** @type {LegacySiteCodeItem | undefined} */ (res?.Item);
}

/**
 * @param {SetupCodeItem} item
 * @param {Date} now
 * @returns {boolean}
 */
function isSetupCodeUsable(item, now) {
  return (
    item.status === "pending" &&
    Boolean(item.siteId) &&
    Boolean(item.siteName) &&
    Date.parse(item.expiresAt) > now.getTime() &&
    item.uses < item.maxUses
  );
}

/**
 * @param {{ siteId: string, contactHash: string }} input
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function queryPendingSetupCodes({ siteId, contactHash }) {
  const res = await ddb.send(
    new QueryCommand({
      TableName: getDynamoTableName(),
      IndexName: "GSI6",
      KeyConditionExpression: "gsi6pk = :pk",
      ExpressionAttributeValues: {
        ":pk": `SETUP_CODE_PENDING#${siteId}#${contactHash}`,
      },
    }),
  );
  return res.Items ?? [];
}

/**
 * @param {{ siteId: string, contactHash: string, reason?: string, now?: Date }} input
 * @returns {Promise<void>}
 */
export async function revokePendingSetupCodes({
  siteId,
  contactHash,
  reason = "revoked",
  now = new Date(),
}) {
  const items = await queryPendingSetupCodes({ siteId, contactHash });
  await revokePendingSetupCodeItems(items, now.toISOString(), reason);
}

/**
 * @param {{ siteId: string, reason?: string, now?: Date }} input
 * @returns {Promise<void>}
 */
export async function revokePendingSetupCodesForSite({
  siteId,
  reason = "site_deactivated",
  now = new Date(),
}) {
  const items = await queryPendingSetupCodesForSite(siteId);
  await revokePendingSetupCodeItems(items, now.toISOString(), reason);
}

/**
 * @param {Record<string, unknown>[]} items
 * @param {string} nowIso
 * @param {string} reason
 */
async function revokePendingSetupCodeItems(items, nowIso, reason) {
  await Promise.all(
    items.map((item) =>
      ddb.send(
        new PutCommand({
          TableName: getDynamoTableName(),
          Item: {
            ...item,
            status: "revoked",
            revokedReason: reason,
            updatedAt: nowIso,
            gsi6pk: undefined,
            gsi6sk: undefined,
            gsi7pk: undefined,
            gsi7sk: undefined,
          },
        }),
      ),
    ),
  );
}

/**
 * @typedef {object} CurrentSetupCodeReference
 * @property {string} pk
 * @property {string} sk
 * @property {string | undefined} [currentCodePk]
 */

/**
 * @param {{ siteId: string, contactHash: string }} input
 * @returns {Promise<CurrentSetupCodeReference | undefined>}
 */
async function getCurrentSetupCodeReference({ siteId, contactHash }) {
  const res = await ddb.send(
    new GetCommand({
      TableName: getDynamoTableName(),
      Key: currentSetupCodeKey(siteId, contactHash),
      ConsistentRead: true,
    }),
  );
  return /** @type {CurrentSetupCodeReference | undefined} */ (res.Item);
}

/**
 * @param {{ siteId: string, siteName: string, providerId?: string, providerName?: string, providerSiteId?: string, issuedTo: string, issuedBy: string, accessLevel?: "general"|"manager"|"admin", now: Date, nowIso: string, contactHash: string, current?: CurrentSetupCodeReference, generateCode?: () => string }} input
 * @returns {Promise<{ code: string, item: SetupCodeItem }>}
 */
async function reserveCurrentSetupCode(input) {
  for (
    let attempt = 1;
    attempt <= SETUP_CODE_GENERATION_ATTEMPTS;
    attempt += 1
  ) {
    const code = input.generateCode?.() ?? generateSetupCode();
    const codeVerifier = await setupCodeVerifier(code);
    const item = setupCodeItem({ ...input, code, codeVerifier });
    await writeCurrentSetupCode(input, item);
    return { code, item };
  }
  throw new Error("Unable to issue a unique setup code after bounded retries");
}

/**
 * @param {{ siteId: string, contactHash: string, issuedTo: string, nowIso: string, current?: CurrentSetupCodeReference }} input
 * @param {SetupCodeItem} item
 * @returns {Promise<void>}
 */
function writeCurrentSetupCode(input, item) {
  const tableName = getDynamoTableName();
  /** @type {NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>} */
  const transactItems = [
    {
      Put: {
        TableName: tableName,
        Item: item,
        ConditionExpression: "attribute_not_exists(pk)",
      },
    },
    {
      Put: {
        TableName: tableName,
        Item: currentSetupCodeReferenceItem(input, item),
        ConditionExpression: input.current?.currentCodePk
          ? "currentCodePk = :expectedCodePk"
          : "attribute_not_exists(pk)",
        ExpressionAttributeValues: input.current?.currentCodePk
          ? { ":expectedCodePk": input.current.currentCodePk }
          : undefined,
      },
    },
  ];

  if (input.current?.currentCodePk) {
    transactItems.splice(1, 0, {
      Update: {
        TableName: tableName,
        Key: { pk: input.current.currentCodePk, sk: "#META" },
        UpdateExpression:
          "SET #status = :revoked, revokedReason = :reason, updatedAt = :now REMOVE gsi6pk, gsi6sk, gsi7pk, gsi7sk",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":revoked": "revoked",
          ":reason": "superseded",
          ":now": input.nowIso,
        },
      },
    });
  }

  return ddb
    .send(
      new TransactWriteCommand({
        TransactItems: transactItems,
      }),
    )
    .then(() => undefined);
}

/**
 * @param {{ siteId: string, siteName: string, providerId?: string, providerName?: string, providerSiteId?: string, issuedTo: string, issuedBy: string, accessLevel?: "general"|"manager"|"admin", siteCredentialGeneration?: number, now: Date, nowIso: string, contactHash: string, code: string, codeVerifier: string }} input
 * @returns {SetupCodeItem}
 */
function setupCodeItem(input) {
  return /** @type {SetupCodeItem} */ ({
    pk: setupCodePkFromVerifier(input.codeVerifier),
    sk: "#META",
    type: "setupCode",
    codeId: randomCodeId(),
    codeVerifier: input.codeVerifier,
    status: "pending",
    expiresAt: new Date(input.now.getTime() + SETUP_CODE_TTL_MS).toISOString(),
    maxUses: SETUP_CODE_MAX_USES,
    uses: 0,
    siteId: input.siteId,
    siteName: input.siteName,
    accessLevel: normalizeAccessLevel(input.accessLevel),
    ...(input.siteCredentialGeneration !== undefined
      ? { siteCredentialGeneration: Number(input.siteCredentialGeneration) }
      : {}),
    providerId: input.providerId,
    providerName: input.providerName,
    providerSiteId: input.providerSiteId,
    issuedTo: normalizeEmail(input.issuedTo),
    issuedBy: input.issuedBy,
    createdAt: input.nowIso,
    updatedAt: input.nowIso,
    gsi6pk: `SETUP_CODE_PENDING#${input.siteId}#${input.contactHash}`,
    gsi6sk: input.nowIso,
    gsi7pk: `SETUP_CODE_PENDING_SITE#${input.siteId}`,
    gsi7sk: input.nowIso,
  });
}

/**
 * @param {string} siteId
 * @param {string} contactHash
 * @returns {{ pk: string, sk: string }}
 */
function currentSetupCodeKey(siteId, contactHash) {
  return {
    pk: `SETUP_CODE_CURRENT#${siteId}#${contactHash}`,
    sk: "#META",
  };
}

/**
 * @param {{ siteId: string, contactHash: string, issuedTo: string, nowIso: string }} input
 * @param {SetupCodeItem} item
 * @returns {Record<string, unknown>}
 */
function currentSetupCodeReferenceItem(input, item) {
  return {
    ...currentSetupCodeKey(input.siteId, input.contactHash),
    type: "setupCodeCurrent",
    siteId: input.siteId,
    contactHash: input.contactHash,
    issuedTo: normalizeEmail(input.issuedTo),
    currentCodePk: item.pk,
    currentCodeId: item.codeId,
    updatedAt: input.nowIso,
  };
}

/**
 * @param {string} siteId
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function queryPendingSetupCodesForSite(siteId) {
  /** @type {Record<string, unknown>[]} */
  const items = [];
  /** @type {Record<string, unknown> | undefined} */
  let exclusiveStartKey;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: getDynamoTableName(),
        IndexName: "GSI7",
        KeyConditionExpression: "gsi7pk = :pk",
        ExpressionAttributeValues: {
          ":pk": `SETUP_CODE_PENDING_SITE#${siteId}`,
        },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    items.push(...(res.Items ?? []));
    exclusiveStartKey = res.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return items;
}

/**
 * @param {string} siteId
 * @param {string} tableName
 * @returns {Promise<Record<string, any> | null>}
 */
async function getActiveSite(siteId, tableName) {
  const res = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: { pk: `SITE#${siteId}`, sk: "#META" },
    }),
  );
  const site = /** @type {Record<string, any> | undefined} */ (res.Item);
  return site && site.status !== "inactive" ? site : null;
}

/**
 * @param {SetupCodeItem} item
 * @param {string} tableName
 * @returns {Promise<boolean>}
 */
async function isCurrentSetupCode(item, tableName) {
  if (!item.issuedTo) return false;
  const contactHash = await emailHash(item.issuedTo);
  const res = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: currentSetupCodeKey(item.siteId, contactHash),
      ConsistentRead: true,
    }),
  );
  const current = /** @type {CurrentSetupCodeReference | undefined} */ (
    res.Item
  );
  return current?.currentCodePk === item.pk;
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isConditionalCheckFailed(err) {
  return err instanceof Error && err.name === "ConditionalCheckFailedException";
}

/**
 * @returns {string}
 */
function randomCodeId() {
  return cryptoRandomFallback();
}

/**
 * @returns {string}
 */
function cryptoRandomFallback() {
  return Array.from(
    { length: 16 },
    () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)],
  ).join("");
}

/**
 * @param {string} verifier
 * @returns {string}
 */
function setupCodePkFromVerifier(verifier) {
  return `SETUP_CODE#${verifier}`;
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<string>}
 */
export async function verifierSecret(env = process.env) {
  if (env.SETUP_CODE_VERIFIER_SECRET) return env.SETUP_CODE_VERIFIER_SECRET;
  if (env.DEVICE_TOKEN_SECRET) return env.DEVICE_TOKEN_SECRET;

  const secretArn = env.DEVICE_TOKEN_SECRET_SECRET_ARN;
  if (secretArn) {
    const cached = setupCodeSecretCache.get(secretArn);
    if (cached) return cached;

    secretsClient ??= new SecretsManagerClient({});
    const res = await secretsClient.send(
      new GetSecretValueCommand({ SecretId: secretArn }),
    );
    const value = res.SecretString;
    if (!value) {
      throw new Error(
        `Setup-code verifier secret ${secretArn} has no SecretString value`,
      );
    }
    setupCodeSecretCache.set(secretArn, value);
    return value;
  }

  throw new Error(
    "No setup-code verifier secret configured: set SETUP_CODE_VERIFIER_SECRET (local) or DEVICE_TOKEN_SECRET_SECRET_ARN (deployed)",
  );
}

/** Drop the cached setup-code verifier secret so a subsequent call re-fetches. */
export function resetSetupCodeSecretCache() {
  setupCodeSecretCache.clear();
}
