// Pass an ordered JSON array of manager emails on stdin. Keep it out of Git.
// Default is a read-only plan. --apply adds missing fixtures, --verify reads them.
// The first run fixes the date for each portfolio. Never overwrite participant edits.
import process from "node:process";
import console from "node:console";
import { isDeepStrictEqual } from "node:util";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DescribeTableCommand,
  ListTagsOfResourceCommand,
} from "@aws-sdk/client-dynamodb";
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { ddb } from "../src/db.js";
import { siteSearchItem } from "../src/domain/site-metadata.js";
import { complianceLetterEmail } from "../src/domain/compliance-letter-email.js";
import { siteManagerProfiles } from "../src/lib/site-admin-contacts.js";
import { addDays, pacificToday } from "../src/lib/pacific-dates.js";
import {
  checkHeaderKey,
  checkTimelineGsi,
  taskKey,
  taskTimelineGsi,
  taskWorklistPk,
  complianceTermsExpiryGsi,
} from "../src/handlers/keys.js";

const TableName = "good-neighbor-app-dev-app";
const seed = "dashboard-study-v1";
const department = "Department of Homelessness and Supportive Housing (HSH)";
/**
 * Build a numbered portfolio without network access.
 * @param {number} index Zero-based roster position.
 * @param {{email:string,userId:string}} manager Existing directory identity.
 * @param {string} today Pacific seed day.
 * @returns {{items:object[],sites:object[],provider:string,program:string}} Fixture plan.
 */
export function portfolio(index, manager, today) {
  const number = String(index + 1).padStart(2, "0");
  const id = seed + "-" + number,
    providerId = id,
    programId = id + "-program",
    userId = id + "-contact";
  const providerName = "TEST " + number + " Services",
    programName = "TEST " + number + " Outreach";
  const provider = "PROVIDER#" + providerId,
    program = "PROGRAM#" + programId;
  const now = today + "T08:00:00.000Z";
  const effectiveStart = addDays(today, -90);
  const items = [],
    sites = [];
  /**
   * Collect one fixture with provenance for safe comparisons.
   * @param {string} pk Partition key.
   * @param {string} sk Sort key.
   * @param {string} type Record type.
   * @param {object} rest Record fields.
   */
  function put(pk, sk, type, rest) {
    items.push({
      pk,
      sk,
      type,
      status: "active",
      createdAt: now,
      updatedAt: now,
      ...rest,
      seed,
      seedDay: today,
    });
  }
  put(provider, "#META", "provider", {
    entityType: "PROVIDER",
    providerId,
    name: providerName,
  });
  put("PROVIDER_SEARCH#ACTIVE", providerId, "providerSearch", {
    providerId,
    name: providerName,
  });
  put(program, "#META", "program", {
    entityType: "PROGRAM",
    providerId,
    providerName,
    programId,
    name: programName,
    contact: {},
  });
  put(provider, program, "providerProgramMembership", {
    providerId,
    programId,
    programName,
  });
  put(
    "PROGRAM_SEARCH#ACTIVE",
    programName.toLowerCase() + "#" + programId,
    "programSearch",
    { providerId, providerName, programId, name: programName },
  );
  // Roster contact only. No field-app membership, device, or invitation.
  put(program, "USER#" + userId, "programUser", {
    entityType: "PROGRAM_USER",
    programId,
    userId,
    firstName: "Test",
    lastName: "Contact " + number,
    email: manager.email,
    siteManager: true,
    siteAssignmentCount: 5,
  });
  for (const [i, label] of [
    "Alder",
    "Birch",
    "Cedar",
    "Dogwood",
    "Elm",
  ].entries()) {
    const siteId = id + "-" + label.toLowerCase(),
      pk = "SITE#" + siteId,
      name = "TEST " + number + " " + label,
      providerSiteId = "provider-site-" + siteId;
    const site = {
      siteId,
      name,
      providerId,
      providerName,
      providerSiteId,
      leadProgramId: programId,
      programName,
      entityType: "SITE",
      createdAt: effectiveStart + "T08:00:00.000Z",
      perimeter: "Walk the public sidewalk around the " + label + " site.",
      address: 100 + i + " Example Street, San Francisco, CA 94103",
      deliberate311ProductionEnabled: false,
      primaryContactUserId: userId,
      oversight: {
        managingCityDepartment: department,
        managingCityDepartmentId: "homelessness-and-supportive-housing-hsh",
      },
    };
    const requiredChecksPerDay = i === 1 ? 5 : 2;
    if (i !== 3) {
      const termsVersionId = siteId + "-initial",
        periodEnd = addDays(today, 14),
        expiresOnExclusive = addDays(periodEnd, 1);
      const end =
        i === 4
          ? {
              periodEnd,
              expiresOnExclusive,
              ...complianceTermsExpiryGsi(
                siteId,
                expiresOnExclusive,
                termsVersionId,
              ),
            }
          : {};
      site.latestComplianceTermsVersionId = termsVersionId;
      site.compliance = {
        perimeterChecksRequired: true,
        periodStart: effectiveStart,
        requiredChecksPerDay,
        underEnhancedMonitoring: false,
        ...(i === 4 ? { periodEnd } : {}),
      };
      put(
        pk,
        "COMPLIANCE_TERMS#" + effectiveStart + "#" + termsVersionId,
        "complianceTerms",
        {
          entityType: "COMPLIANCE_TERMS",
          siteId,
          termsVersionId,
          effectiveStart,
          requiredChecksPerDay,
          underEnhancedMonitoring: false,
          reasons: [i === 4 ? "1" : "2"],
          createdBy: seed,
          createdAt: effectiveStart + "T15:00:00.000Z",
          ...end,
        },
      );
    }
    sites.push(site);
    put(pk, "#META", "site", site);
    const search = siteSearchItem(
      siteId,
      name,
      providerId,
      providerName,
      providerSiteId,
      now,
    );
    put(search.pk, search.sk, search.type, search);
    put(provider, pk, "providerSiteMembership", {
      providerId,
      providerName,
      siteId,
      siteName: name,
      providerSiteId,
    });
    put(program, pk, "programSiteMembership", {
      programId,
      programName,
      siteId,
      siteName: name,
    });
    put(pk, "ASSIGNED_USER#" + userId, "siteUserAssignment", {
      siteId,
      programId,
      userId,
    });
    put(
      pk,
      "COMPLIANCE_MANAGER#" + manager.userId,
      "siteComplianceManagerAssignment",
      {
        entityType: "SITE_COMPLIANCE_MANAGER_ASSIGNMENT",
        managerId: manager.userId,
        email: manager.email,
        siteId,
        createdBy: seed,
        updatedBy: seed,
      },
    );
    for (let ago = 90; ago > 0; ago--) {
      const day = addDays(today, -ago);
      const count =
        i === 1 ? (ago > 60 ? 5 : ago > 28 ? 4 : 3) : i === 3 ? 1 : 2;
      for (let slot = 0; slot < count; slot++) {
        const checkId = siteId + "-" + day + "-" + slot;
        const startedAt = day + "T" + (15 + slot * 2) + ":00:00.000Z",
          completedAt = startedAt.replace(":00:00.", ":05:00.");
        const issue = i === 2 && slot === 0 && ago <= 28 && ago % 2 === 0;
        put(pk, checkHeaderKey(siteId, checkId).sk, "check", {
          ...checkTimelineGsi(siteId, startedAt),
          siteId,
          checkId,
          status: "completed",
          flowType: "perimeter",
          createdAt: startedAt,
          updatedAt: completedAt,
          startedAt,
          completedAt,
          createdBy: seed,
          photoCount: 0,
          textCount: 1,
          issueCount: Number(issue),
          maxSeverity: Number(issue),
          summary: issue
            ? "Synthetic litter observation"
            : "Synthetic perimeter check",
        });
        if (issue) {
          const taskId = checkId + "-issue";
          put(pk, taskKey(siteId, taskId).sk, "action", {
            ...taskTimelineGsi(siteId, startedAt, taskId),
            gsi2pk: taskWorklistPk(siteId, "open"),
            gsi2sk: startedAt + "#" + taskId,
            taskId,
            checkId,
            siteId,
            shortId: "TEST-" + number + "-" + ago,
            kind: "action",
            status: "open",
            category: "Litter",
            ruleId: "LITTER-1",
            maxAcceptableResponseHours: 4,
            description: "Synthetic litter observation for dashboard training",
            createdAt: startedAt,
            updatedAt: startedAt,
          });
        }
      }
    }
  }
  return { items, sites, provider, program };
}
const get = async (pk, sk) =>
  (
    await ddb.send(
      new GetCommand({ TableName, Key: { pk, sk }, ConsistentRead: true }),
    )
  ).Item;
/**
 * Read the entire test partition before comparing or adding records.
 * @param {string} pk Partition key.
 * @returns {Promise<object[]>} Stored records.
 */
async function rows(pk) {
  const result = [];
  let cursor;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName,
        KeyConditionExpression: "pk = :p",
        ExpressionAttributeValues: { ":p": pk },
        ConsistentRead: true,
        ExclusiveStartKey: cursor,
      }),
    );
    result.push(...page.Items);
    cursor = page.LastEvaluatedKey;
  } while (cursor);
  return result;
}
const key = (r) => r.pk + "|" + r.sk;
/**
 * Validate the full roster before writing any missing records.
 * @returns {Promise<void>} Resolves after the selected operation completes.
 */
async function run() {
  const mode = process.argv[2] || "--plan";
  assert(["--plan", "--apply", "--verify", "--self-test"].includes(mode));
  if (mode === "--self-test") {
    const { items, sites } = portfolio(
      0,
      { email: "test@example.org", userId: "test" },
      "2026-12-15",
    );
    assert.equal(new Set(items.map(key)).size, items.length);
    assert.deepEqual(
      sites.map(
        (s) =>
          items.filter(
            (r) =>
              r.siteId === s.siteId &&
              r.type === "check" &&
              r.startedAt >= "2026-12-07" &&
              r.startedAt < "2026-12-14",
          ).length,
      ),
      [14, 21, 14, 7, 14],
    );
    assert.equal(
      items.filter(
        (r) =>
          r.type === "action" &&
          r.createdAt >= "2026-12-07" &&
          r.createdAt < "2026-12-14",
      ).length,
      4,
    );
    assert.equal(items.filter((r) => r.type === "complianceTerms").length, 4);
    return console.log("Portfolio checks passed");
  }
  const emails = JSON.parse(readFileSync(0, "utf8")).map((e) =>
    e.trim().toLowerCase(),
  );
  assert(
    emails.length > 0 &&
      emails.length <= 10 &&
      new Set(emails).size === emails.length,
  );
  assert(
    process.env.AWS_REGION === "us-west-2" &&
      !Object.keys(process.env).some((k) => k.startsWith("AWS_ENDPOINT_URL")),
  );
  process.env.DYNAMO_TABLE = TableName;
  const { Table } = await ddb.send(new DescribeTableCommand({ TableName }));
  assert(
    Table.TableArn === process.env.DEV_TABLE_ARN &&
      Table.TableStatus === "ACTIVE",
  );
  const { Tags } = await ddb.send(
    new ListTagsOfResourceCommand({ ResourceArn: Table.TableArn }),
  );
  assert(Tags.some((t) => t.Key === "Environment" && t.Value === "dev"));
  const plans = [];
  for (const [index, email] of emails.entries()) {
    const manager = await get(
      "ADMIN_DIRECTORY#PROGRAM_MANAGERS",
      "MANAGER#" + email,
    );
    assert(
      manager?.status === "active" &&
        manager.userId &&
        manager.email === email &&
        manager.cognitoSubject,
    );
    const base = portfolio(index, manager, pacificToday());
    const prior = await get(base.provider, "#META");
    const plan = prior ? portfolio(index, manager, prior.seedDay) : base;
    const existing = new Map();
    for (const pk of [
      plan.provider,
      plan.program,
      ...plan.sites.map((s) => "SITE#" + s.siteId),
    ]) {
      for (const r of await rows(pk)) {
        assert(
          r.seed === seed && r.seedDay === plan.items[0].seedDay,
          "Non-fixture record found. Review before continuing.",
        );
        existing.set(key(r), r);
      }
    }
    for (const r of plan.items.filter((r) => r.pk.endsWith("_SEARCH#ACTIVE"))) {
      const found = await get(r.pk, r.sk);
      if (found) existing.set(key(r), found);
    }
    const missing = plan.items.filter((r) => !existing.has(key(r)));
    for (const r of plan.items) {
      const found = existing.get(key(r));
      if (found)
        assert(
          isDeepStrictEqual(found, r),
          "Fixture changed. Refusing to overwrite.",
        );
    }
    assert(existing.size + missing.length === plan.items.length);
    console.log(
      "Portfolio",
      index + 1,
      "sites",
      plan.sites.length,
      "existing",
      existing.size,
      "missing",
      missing.length,
    );
    plans.push({ ...plan, missing, manager });
  }
  for (const { missing, sites, manager } of plans) {
    if (mode === "--plan") continue;
    if (mode === "--apply") {
      for (let n = 0; n < missing.length; n += 80) {
        await ddb.send(
          new TransactWriteCommand({
            TransactItems: missing.slice(n, n + 80).map((Item) => ({
              Put: {
                TableName,
                Item,
                ConditionExpression: "attribute_not_exists(pk)",
              },
            })),
          }),
        );
      }
    } else assert.equal(missing.length, 0);
    for (const site of sites) {
      const contacts = await siteManagerProfiles(site.siteId);
      assert(
        contacts.length === 1 && contacts[0].profile.email === manager.email,
      );
      const letter = await complianceLetterEmail(
        site,
        contacts[0].profile,
        manager,
        department,
      );
      assert(letter.to === manager.email && letter.cc.length === 0);
    }
    console.log(sites[0].providerName, "verified single-recipient routing");
  }
}
if (import.meta.main) await run();
