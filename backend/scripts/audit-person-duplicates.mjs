import { BatchGetCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../src/db.js";
import { queryAllItems } from "../src/lib/query-all-items.js";

const TableName = process.env.DYNAMO_TABLE;
if (!TableName)
  throw new Error("Set DYNAMO_TABLE to the verified environment table");

const { Items } = await queryAllItems({
  TableName,
  KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
  ExpressionAttributeValues: { ":pk": "PEOPLE", ":prefix": "PERSON#" },
  ProjectionExpression:
    "personId, email, firstName, lastName, #status, siteManager, sources",
  ExpressionAttributeNames: { "#status": "status" },
  ConsistentRead: true,
});

const normalized = (value) =>
  String(value ?? "")
    .trim()
    .toLowerCase();
const active = Items.filter((person) => person.status === "active");
const groups = new Map();
for (const person of active) {
  const email = normalized(person.email);
  if (!email) continue;
  const group = groups.get(email) ?? [];
  group.push(person);
  groups.set(email, group);
}
const duplicates = [...groups.values()].filter((group) => group.length > 1);
const managerGroups = duplicates.filter((group) =>
  group.some((person) => person.siteManager),
);
const groupByPerson = new Map();
const membershipKeys = new Map();
for (const [groupIndex, group] of managerGroups.entries()) {
  for (const person of group) {
    groupByPerson.set(person.personId, groupIndex);
    for (const { pk, sk } of person.sources ?? []) {
      if (pk.startsWith("SITE#") && sk.startsWith("MANAGER_MEMBERSHIP#"))
        membershipKeys.set(JSON.stringify([pk, sk]), { pk, sk });
    }
  }
}

const keys = [...membershipKeys.values()];
const bySiteAndGroup = new Map();
for (let offset = 0; offset < keys.length; offset += 100) {
  let RequestItems = {
    [TableName]: {
      Keys: keys.slice(offset, offset + 100),
      ProjectionExpression: "pk, personId, #status",
      ExpressionAttributeNames: { "#status": "status" },
      ConsistentRead: true,
    },
  };
  for (let attempt = 0; RequestItems[TableName]; attempt++) {
    if (attempt === 5) throw new Error("The membership read was incomplete");
    if (attempt)
      await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
    const page = await ddb.send(new BatchGetCommand({ RequestItems }));
    for (const row of page.Responses?.[TableName] ?? []) {
      const group = groupByPerson.get(row.personId);
      if (group === undefined || row.status !== "active") continue;
      const key = JSON.stringify([row.pk, group]);
      const people = bySiteAndGroup.get(key) ?? new Set();
      people.add(row.personId);
      bySiteAndGroup.set(key, people);
    }
    RequestItems = page.UnprocessedKeys ?? {};
  }
}

console.log(
  JSON.stringify(
    {
      activeProfiles: active.length,
      duplicateEmailGroups: duplicates.length,
      profilesInDuplicateEmailGroups: duplicates.flat().length,
      duplicateEmailGroupsWithSiteManagers: managerGroups.length,
      siteManagerGroupsWithOneName: managerGroups.filter(
        (group) =>
          new Set(
            group.map((person) =>
              JSON.stringify([
                normalized(person.firstName),
                normalized(person.lastName),
              ]),
            ),
          ).size === 1,
      ).length,
      sameSiteGroupsWithMultipleActiveMemberships: [
        ...bySiteAndGroup.values(),
      ].filter((people) => people.size > 1).length,
    },
    null,
    2,
  ),
);
