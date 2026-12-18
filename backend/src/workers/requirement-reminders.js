import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  DeleteCommand,
} from "@aws-sdk/lib-dynamodb";
import { URL } from "node:url";
import { ddb } from "../db.js";
import { getDynamoTableName } from "../config.js";
import { notificationKey } from "../handlers/admin-notifications.js";
import { COMPLIANCE_TERMS_OPEN_PK, GSI3_NAME } from "../handlers/keys.js";
import {
  addDays,
  pacificToday,
  PACIFIC_TIME_ZONE,
} from "../lib/pacific-dates.js";
import { queryAllItems } from "../lib/query-all-items.js";
import { sendEmail } from "../integrations/email-transport.js";

/** @typedef {Record<string,any>} Row */
/**
 * @param {string} table
 * @param {Row} Key
 */
async function read(table, Key) {
  return (
    await ddb.send(
      new GetCommand({ TableName: table, Key, ConsistentRead: true }),
    )
  ).Item;
}

/**
 * @param {Row} site
 * @param {Row} term
 * @param {Row} manager
 * @param {string} base
 */
export function reminderMessage(site, term, manager, base) {
  const name = String(site.name).replace(/[\r\n]/g, " ");
  const title = term.resume
    ? "Perimeter check requirement changes in 7 days"
    : "Perimeter check requirement expires in 7 days";
  const subject = title + " — " + name;
  const link = new URL(
    "/sites/" +
      encodeURIComponent(site.siteId) +
      "?section=compliance&change=1",
    base,
  );
  const preferences = new URL("/notifications", base);
  const next = term.resume
    ? `On ${term.resume.effectiveStart}, the requirement will automatically return to ${term.resume.requiredChecksPerDay} ${term.resume.requiredChecksPerDay === 1 ? "check" : "checks"} per day. No action is needed unless you want to change these settings.`
    : "If checks should continue, use Change requirement to update the end date before the current requirement expires. Otherwise, it will end automatically.";
  const text = [
    manager.firstName ? "Hi " + manager.firstName + "," : "Hello,",
    `The requirement of ${term.requiredChecksPerDay} perimeter ${term.requiredChecksPerDay === 1 ? "check" : "checks"} per day for ${name} runs from ${term.effectiveStart} through ${term.periodEnd}.`,
    next,
    `Review requirement: ${link}`,
    "You’re receiving this reminder because you’re a City program manager associated with this site.",
    `Manage notification preferences: ${preferences}`,
  ].join("\n\n");
  const escape = (/** @type {string} */ v) =>
    v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return {
    subject,
    text,
    html: escape(text)
      .replaceAll("\n", "<br>")
      .replace(
        escape(String(link)),
        `<a href="${escape(String(link))}">Review requirement</a>`,
      )
      .replace(
        escape(String(preferences)),
        `<a href="${escape(String(preferences))}">Manage notification preferences</a>`,
      ),
  };
}

/**
 * @param {Row} site
 * @param {Row} term
 * @param {Row} assignment
 * @param {{operation:string}} context
 */
async function remind(site, term, assignment, context) {
  const TableName = getDynamoTableName();
  const email = String(assignment.email || "")
    .trim()
    .toLowerCase();
  if (!email || assignment.status !== "active") return;
  const key = {
    pk: "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
    sk: "MANAGER#" + email,
  };
  const manager = await read(TableName, key);
  if (
    !manager ||
    manager.status !== "active" ||
    manager.userId !== assignment.managerId
  )
    return;
  const subject = manager.cognitoSubject;
  const version = term.scheduleVersionId ?? term.termsVersionId;
  const Key = {
    pk: term.pk,
    sk: `REQUIREMENT_REMINDER#${term.periodEnd}#${manager.userId}`,
  };
  context.operation = "prepareEmail";
  const message = reminderMessage(
    site,
    term,
    manager,
    String(process.env.ADMIN_APP_URL),
  );
  const from = process.env.SETUP_CODE_EMAIL_FROM;
  if (!from) throw new Error("Missing reminder sender");
  context.operation = "claimReminder";
  // A single claim gates the transport. An ambiguous submission stays claimed to avoid duplicates.
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName,
              Key: { pk: term.pk, sk: "#META" },
              ConditionExpression:
                "latestComplianceTermsVersionId = :v AND (attribute_not_exists(#s) OR #s <> :inactive)",
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: {
                ":v": version,
                ":inactive": "inactive",
              },
            },
          },
          {
            ConditionCheck: {
              TableName,
              Key: { pk: term.pk, sk: term.sk },
              ConditionExpression:
                "periodEnd = :end AND expiresOnExclusive = :expiry AND attribute_not_exists(endedAt) AND #s <> :cancelled",
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: {
                ":end": term.periodEnd,
                ":expiry": term.expiresOnExclusive,
                ":cancelled": "cancelled",
              },
            },
          },
          {
            ConditionCheck: {
              TableName,
              Key: { pk: assignment.pk, sk: assignment.sk },
              ConditionExpression:
                "#s = :active AND managerId = :id AND email = :email",
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: {
                ":active": "active",
                ":id": manager.userId,
                ":email": assignment.email,
              },
            },
          },
          {
            ConditionCheck: {
              TableName,
              Key: key,
              ConditionExpression:
                "#s = :active AND userId = :id AND " +
                (subject
                  ? "cognitoSubject = :sub"
                  : "attribute_not_exists(cognitoSubject)"),
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: {
                ":active": "active",
                ":id": manager.userId,
                ...(subject ? { ":sub": subject } : {}),
              },
            },
          },
          ...(subject
            ? [
                {
                  ConditionCheck: {
                    TableName,
                    Key: notificationKey(subject),
                    ConditionExpression:
                      "attribute_not_exists(expiryReminders) OR expiryReminders = :on",
                    ExpressionAttributeValues: { ":on": true },
                  },
                },
              ]
            : []),
          {
            Put: {
              TableName,
              Item: {
                ...Key,
                deliveryState: "claimed",
                termsVersionId: term.termsVersionId,
                createdAt: new Date().toISOString(),
              },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
        ],
      }),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "TransactionCanceledException" &&
      "CancellationReasons" in error &&
      Array.isArray(error.CancellationReasons) &&
      error.CancellationReasons.some((r) => r.Code === "ConditionalCheckFailed")
    )
      return;
    throw error;
  }
  try {
    context.operation = "sendEmail";
    const receipt = await sendEmail({
      ...message,
      from,
      replyTo: process.env.SETUP_CODE_EMAIL_REPLY_TO,
      to: email,
      singleAttempt: true,
    });
    context.operation = "recordDelivery";
    await ddb.send(
      new UpdateCommand({
        TableName,
        Key,
        UpdateExpression: "SET deliveryState = :sent, messageId = :id",
        ExpressionAttributeValues: {
          ":sent": "sent",
          ":id": receipt.messageId,
        },
      }),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      "emailNotSubmitted" in error &&
      error.emailNotSubmitted === true
    ) {
      try {
        await ddb.send(
          new DeleteCommand({
            TableName,
            Key,
            ConditionExpression: "deliveryState = :claimed",
            ExpressionAttributeValues: { ":claimed": "claimed" },
          }),
        );
      } catch (cleanupError) {
        logReminderFailure(
          site,
          term,
          assignment,
          "releaseClaim",
          cleanupError,
        );
      }
    }
    throw error;
  }
}

// Transport messages and stacks can include addresses, credentials or request content.
/** @param {unknown} value */
function diagnosticId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
    ? value
    : undefined;
}

/**
 * @param {Row} site
 * @param {Row} term
 * @param {Row} assignment
 * @param {string} operation
 * @param {unknown} error
 */
function logReminderFailure(site, term, assignment, operation, error) {
  const cause = error instanceof Error ? error : null;
  console.error("Requirement reminder failed", {
    siteId: diagnosticId(site.siteId),
    termsVersionId: diagnosticId(term.termsVersionId),
    periodEnd: term.periodEnd,
    managerId: diagnosticId(assignment.managerId),
    operation,
    error: {
      name: diagnosticId(cause?.name) ?? "UnknownError",
      code: diagnosticId(cause && "code" in cause ? cause.code : undefined),
      requestId: diagnosticId(
        cause && "$metadata" in cause
          ? /** @type {Row} */ (cause.$metadata)?.requestId
          : undefined,
      ),
    },
  });
}

/** The UTC schedule fires twice so both daylight and standard time land at 08:00.
 * @param {Date} [now] */
export async function sendRequirementReminders(now = new Date()) {
  if (
    new Intl.DateTimeFormat("en-US", {
      timeZone: PACIFIC_TIME_ZONE,
      hourCycle: "h23",
      hour: "2-digit",
    }).format(now) !== "08"
  )
    return;
  const TableName = getDynamoTableName(),
    today = pacificToday(now);
  const expiry = addDays(today, 8);
  let failed = false;
  /** @type {Record<string,any>|undefined} */
  let ExclusiveStartKey;
  do {
    /** @type {import("@aws-sdk/lib-dynamodb").QueryCommandOutput} */
    const page = await ddb.send(
      new QueryCommand({
        TableName,
        IndexName: GSI3_NAME,
        KeyConditionExpression: "gsi3pk = :open AND begins_with(gsi3sk, :date)",
        ExpressionAttributeValues: {
          ":open": COMPLIANCE_TERMS_OPEN_PK,
          ":date": expiry + "#",
        },
        ExclusiveStartKey,
      }),
    );
    for (const candidate of page.Items ?? []) {
      const { pk, sk } = candidate;
      const [site, term] = await Promise.all([
        read(TableName, { pk, sk: "#META" }),
        read(TableName, { pk, sk }),
      ]);
      if (
        !site ||
        !term ||
        site.status === "inactive" ||
        term.status === "cancelled" ||
        term.endedAt ||
        term.periodEnd !== addDays(today, 7) ||
        term.expiresOnExclusive !== expiry ||
        site.latestComplianceTermsVersionId !==
          (term.scheduleVersionId ?? term.termsVersionId)
      )
        continue;
      const { Items } = await queryAllItems({
        TableName,
        ConsistentRead: true,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: {
          ":pk": pk,
          ":prefix": "COMPLIANCE_MANAGER#",
        },
      });
      for (const assignment of Items) {
        const context = { operation: "readManager" };
        try {
          await remind(site, term, assignment, context);
        } catch (error) {
          logReminderFailure(site, term, assignment, context.operation, error);
          failed = true;
        }
      }
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  if (failed) throw new Error("Requirement reminder processing failed");
}
