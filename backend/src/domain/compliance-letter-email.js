import { queryAllItems } from "../lib/query-all-items.js";
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { getDynamoTableName } from "../config.js";

const departmentNames = {
  DPH: "Department of Public Health",
  HSH: "Department of Homelessness and Supportive Housing",
};

/** @param {string} department */
function departmentLabels(department) {
  const label = department.trim();
  const suffix = /\s+\(([A-Z][A-Z0-9]+)\)$/.exec(label);
  if (suffix) {
    const [, abbreviation] = suffix;
    return {
      name:
        Object.entries(departmentNames).find(
          ([key]) => key === abbreviation,
        )?.[1] || label.slice(0, suffix.index),
      abbreviation,
    };
  }

  const known = Object.entries(departmentNames).find(
    ([abbreviation, name]) =>
      abbreviation === label.toUpperCase() ||
      name.toLowerCase() === label.toLowerCase() ||
      name.replace(/^Department of /, "").toLowerCase() === label.toLowerCase(),
  );
  return known
    ? { name: known[1], abbreviation: known[0] }
    : { name: label, abbreviation: label };
}

/** Shared sign-off and support links for perimeter check notices. */
export function complianceEmailClosing(programManagerEmail = "") {
  const email = programManagerEmail.trim();
  const contact = email ? ` at ${email}` : "";
  return `Thank you for partnering with us to keep San Francisco's streets clean and safe for everyone.

- Good Neighbor app team

- For more on the Good Neighbor policy, please visit: https://www.sf.gov/citywide-good-neighbor-policy
- For Good Neighbor compliance support for your site, please contact your City program manager${contact}.
- If you don't already have access to the Good Neighbor app, contact your site manager.`;
}

/** Snapshot recipients and copy so a resend uses the original message.
 * @param {Record<string, any>} site
 * @param {Record<string, any>} manager
 * @param {Record<string, any>} generator
 * @param {string} department
 */
export async function complianceLetterEmail(
  site,
  manager,
  generator,
  department,
) {
  const providerEmails = [];
  const providerManagerNames = [];
  /** @type {Record<string, any> | undefined} */
  let cursor;
  do {
    const result = await ddb.send(
      new QueryCommand({
        TableName: getDynamoTableName(),
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: {
          ":pk": `PROVIDER#${site.providerId}`,
          ":prefix": "PROVIDER_MANAGER#",
        },
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
        ConsistentRead: true,
      }),
    );
    providerManagerNames.push(
      ...(result.Items || [])
        .filter((m) => m.status === "active")
        .map(
          (m) =>
            [m.firstName, m.lastName].filter(Boolean).join(" ") ||
            m.name ||
            m.email,
        )
        .filter(Boolean),
    );
    providerEmails.push(
      ...(result.Items || [])
        .filter((m) => m.status === "active")
        .map((m) => String(m.email || "")),
    );
    cursor = result.LastEvaluatedKey;
  } while (cursor);
  const siteEmails = [];
  if (site.siteId) {
    const { Items } = await queryAllItems({
      TableName: getDynamoTableName(),
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": `SITE#${site.siteId}` },
      ConsistentRead: true,
    });
    const members = Items.filter(
      (item) =>
        (item.sk.startsWith("MANAGER_MEMBERSHIP#") ||
          item.sk.startsWith("ASSIGNED_USER#")) &&
        item.status === "active",
    );
    for (const member of members) {
      if (member.userId && member.programId) {
        const result = await ddb.send(
          new GetCommand({
            TableName: getDynamoTableName(),
            Key: {
              pk: `PROGRAM#${member.programId}`,
              sk: `USER#${member.userId}`,
            },
            ConsistentRead: true,
          }),
        );
        if (result.Item?.status === "active")
          siteEmails.push(String(result.Item.email || ""));
      } else if (member.email) siteEmails.push(String(member.email));
    }
  }
  const to = String(manager.email).trim().toLowerCase();
  const programManagerEmail = String(generator.email).trim();
  const cc = [
    ...new Set(
      [programManagerEmail, ...providerEmails, ...siteEmails]
        .map((email) => email.trim().toLowerCase())
        .filter((email) => email && email !== to),
    ),
  ];
  const labels = departmentLabels(department);
  const text = `The ${labels.name} has updated the perimeter check requirements for your site under the Good Neighbor Policy. The update was issued by ${generator.firstName} ${generator.lastName} at ${labels.abbreviation}.

Please review the attached letter. It explains why the requirements changed and what is expected of your site.

${complianceEmailClosing(programManagerEmail)}`;
  return {
    providerManagerNames: [...new Set(providerManagerNames)],
    to,
    cc,
    subject: `${process.env.SETUP_CODE_EMAIL_SUBJECT_PREFIX || ""}Good Neighbor perimeter check requirements — ${site.name}`,
    text,
  };
}
