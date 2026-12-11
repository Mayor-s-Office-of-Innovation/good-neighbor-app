import { readFile } from "node:fs/promises";
import {
  BatchWriteCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { send, geocodeAddress } = vi.hoisted(() => ({
  send: vi.fn(),
  geocodeAddress: vi.fn(),
}));
vi.mock("../db.js", () => ({ ddb: { send } }));
vi.mock("../integrations/census-geocoder.js", () => ({
  GeocodingError: class GeocodingError extends Error {
    /** @param {string} code */ constructor(code) {
      super(code);
      this.code = code;
    }
  },
  geocodeAddress,
}));

const { applySiteImport, getSiteImportConflicts, parseCsv, previewSiteImport } =
  await import("./admin-site-imports.js");

const headers = [
  "Provider",
  "Program",
  "Site name",
  "Site address",
  "Site type",
  "Department",
  "Site manager first name",
  "Site manager last name",
  "Site manager phone",
  "Site manager extension",
  "Site manager email",
  "Program manager first name",
  "Program manager last name",
  "Program manager phone",
  "Program manager extension",
  "Program manager department",
  "Program manager email",
  "Provider manager first name",
  "Provider manager last name",
  "Provider manager phone",
  "Provider manager extension",
  "Provider manager email",
];
const baseValues = [
  "Provider One",
  "Program One",
  "Main Site",
  "1 Main St San Francisco CA 94102",
  "Shelter",
  "Department of Public Health (DPH)",
  "Sam",
  "Lee",
  "415-555-0100",
  "123",
  "sam@example.org",
  "Pat",
  "Manager",
  "415-555-0110",
  "",
  "Department of Public Health (DPH)",
  "pat.manager@sfgov.org",
  "Priya",
  "Provider",
  "415-555-0120",
  "",
  "priya@provider.org",
];

/** @param {Record<string, string>[]} rows */
function profilesForRows(rows) {
  const profiles = new Map();
  for (const row of rows) {
    for (const role of ["Site manager", "Provider manager"]) {
      const email = row[`${role} email`];
      const personId = email;
      profiles.set(email, {
        pk: "PEOPLE",
        sk: `PERSON#${personId}`,
        personId,
        email,
        firstName: row[`${role} first name`],
        lastName: row[`${role} last name`],
        phone: row[`${role} phone`],
        phoneExtension: row[`${role} extension`],
        revision: "profile-revision",
        status: "active",
        sources: [],
      });
    }
  }
  return [...profiles.values()];
}

const defaultPeople = profilesForRows(
  parseCsv(
    makeCsv([
      baseValues,
      ...[
        [
          "Taylor",
          "Jones",
          "taylor@example.org",
          "Quinn",
          "quinn@provider.org",
        ],
        ["Morgan", "Diaz", "morgan@example.org", "Casey", "casey@provider.org"],
      ].map(([first, last, email, providerFirst, providerEmail]) => {
        const row = [...baseValues];
        row[6] = first;
        row[7] = last;
        row[10] = email;
        row[17] = providerFirst;
        row[21] = providerEmail;
        return row;
      }),
    ]),
  ).rows,
);

/** @param {(command: any) => any} fallback @param {typeof defaultPeople} [people] */
function mockDatabase(fallback, people = defaultPeople) {
  send.mockImplementation(async (command) => {
    if (
      command instanceof QueryCommand &&
      command.input.ExpressionAttributeValues?.[":pk"] === "PEOPLE"
    )
      return { Items: people };
    if (command instanceof GetCommand && command.input.Key?.pk === "PEOPLE")
      return {
        Item: people.find((person) => person.sk === command.input.Key?.sk),
      };
    return fallback(command);
  });
}

beforeEach(() => {
  send.mockReset();
  mockDatabase(() => ({ Items: [] }));
  geocodeAddress.mockReset();
  vi.stubEnv("DYNAMO_TABLE", "gnp-test-app");
  vi.stubEnv("SETUP_CODE_VERIFIER_SECRET", "test-verifier-secret");
});

describe("Site CSV import", () => {
  it.each([8193, 65537, 1024 * 1024])(
    "previews a valid UTF-8 CSV of %i bytes, including JSON escape overhead",
    async (size) => {
      const values = [...baseValues];
      values[2] = 'Synthetic "quoted" café';
      const source = makeCsv([values]);
      const csv =
        source + "\n".repeat(size - Buffer.byteLength(source, "utf8"));
      expect(Buffer.byteLength(csv, "utf8")).toBe(size);
      expect(
        Buffer.byteLength(JSON.stringify({ csv }), "utf8"),
      ).toBeGreaterThan(size);
      const response = await call(
        previewSiteImport,
        event({ fileName: "synthetic.csv", csv }),
      );
      expect(response.statusCode).toBe(201);
      expect(JSON.parse(String(response.body)).rows).toHaveLength(1);
    },
  );

  it("rejects CSVs over 1 MiB before database access", async () => {
    const response = await call(
      previewSiteImport,
      event({ csv: "é".repeat(512 * 1024) + "x" }),
    );
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(String(response.body)).error).toBe("invalid_file_size");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects more than 500 rows before database access", async () => {
    const response = await call(
      previewSiteImport,
      event({ csv: makeCsv(Array.from({ length: 501 }, () => baseValues)) }),
    );
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(String(response.body)).error).toBe("invalid_row_count");
    expect(send).not.toHaveBeenCalled();
  });

  it("denies preview to non-supervisors before database access", async () => {
    const request = event({ csv: makeCsv([baseValues]) });
    request.requestContext.authorizer.jwt.claims["cognito:groups"] =
      "compliance-manager";
    const response = await call(previewSiteImport, request);
    expect(response.statusCode).toBe(403);
    expect(JSON.parse(String(response.body)).error).toBe("supervisor_required");
    expect(send).not.toHaveBeenCalled();
  });

  it("requires the revised headers and previews all relationships", async () => {
    const response = await call(
      previewSiteImport,
      event({ fileName: "sites.csv", csv: makeCsv([baseValues]) }),
    );
    expect(response.statusCode).toBe(201);
    const body = JSON.parse(String(response.body));
    expect(body.counts).toEqual({
      create: 0,
      reuse: 0,
      acceptable: 1,
      conflict: 0,
      invalid: 0,
    });
    expect(body.rows[0].source).toMatchObject({
      "Site type": "Shelter",
      "Program manager email": "pat.manager@sfgov.org",
      "Provider manager email": "priya@provider.org",
    });
    expect(send.mock.calls.at(-1)?.[0]).toBeInstanceOf(BatchWriteCommand);
  });

  it.each(["Other", " OTHER "])(
    "previews %s sites and reuses repeated program managers",
    async (siteType) => {
      const first = [...baseValues];
      first[4] = siteType;
      const second = [...first];
      second[2] = "Second Site";
      second[3] = "2 Main St San Francisco CA 94102";
      const response = await call(
        previewSiteImport,
        event({ csv: makeCsv([first, second]) }),
      );
      expect(response.statusCode).toBe(201);
      expect(JSON.parse(String(response.body)).counts).toMatchObject({
        acceptable: 2,
        conflict: 0,
        invalid: 0,
      });
      const rows = send.mock.calls
        .filter(([command]) => command instanceof BatchWriteCommand)
        .flatMap(([command]) => command.input.RequestItems["gnp-test-app"])
        .map((request) => request.PutRequest.Item)
        .filter((row) => row.plan);
      expect(rows.map((row) => row.plan.site.siteType)).toEqual([
        "other",
        "other",
      ]);
      expect(rows.map((row) => row.plan.complianceManager.action)).toEqual([
        "create",
        "reuse",
      ]);
      expect(rows[0].plan.complianceManager.id).toBe(
        rows[1].plan.complianceManager.id,
      );
    },
  );

  it("rejects the old Contact headers", async () => {
    const oldCsv = [
      "Provider,Program,Site name,Site address,Contact first name,Contact last name,Contact phone,Contact extension,Contact email",
      "Provider One,Program One,Main Site,1 Main St,Sam,Lee,,,sam@example.org",
    ].join("\n");
    const response = await call(
      previewSiteImport,
      event({ fileName: "sites.csv", csv: oldCsv }),
    );
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(String(response.body)).error).toBe("invalid_headers");
    expect(send).not.toHaveBeenCalled();
  });

  it("accepts repeated Site rows and accumulates different managers", async () => {
    const second = [...baseValues];
    second[6] = "Taylor";
    second[7] = "Jones";
    second[10] = "taylor@example.org";
    second[11] = "Alex";
    second[16] = "alex.manager@sfgov.org";
    second[17] = "Quinn";
    second[21] = "quinn@provider.org";
    const response = await call(
      previewSiteImport,
      event({ fileName: "sites.csv", csv: makeCsv([baseValues, second]) }),
    );
    const body = JSON.parse(String(response.body));
    expect(response.statusCode).toBe(201);
    expect(body.rows).toHaveLength(2);
    expect(body.counts.conflict).toBe(0);
    const storedRows = send.mock.calls
      .filter(([command]) => command instanceof BatchWriteCommand)
      .flatMap(([command]) => command.input.RequestItems["gnp-test-app"])
      .map((request) => request.PutRequest.Item)
      .filter((row) => row.plan);
    expect(storedRows.map((row) => row.plan.site.assignPrimary)).toEqual([
      true,
      false,
    ]);
  });

  it("marks unknown departments for manual resolution", async () => {
    const row = [...baseValues];
    row[5] = "DHP";
    const response = await call(
      previewSiteImport,
      event({ fileName: "sites.csv", csv: makeCsv([row]) }),
    );
    expect(JSON.parse(String(response.body)).rows[0]).toMatchObject({
      classification: "conflict",
      reasonCode: "unknown_department",
      existingValue: "DHP",
    });
  });

  it("requires Program manager phone while allowing other phone and extension blanks", async () => {
    const optionalBlank = [...baseValues];
    for (const index of [8, 9, 14, 19, 20]) optionalBlank[index] = "";
    const invalid = [...optionalBlank];
    invalid[16] = "";
    const missingProgramManagerPhone = [...optionalBlank];
    missingProgramManagerPhone[13] = "";
    const response = await call(
      previewSiteImport,
      event({
        fileName: "sites.csv",
        csv: makeCsv([optionalBlank, invalid, missingProgramManagerPhone]),
      }),
    );
    const body = JSON.parse(String(response.body));
    expect(body.rows[0]).toMatchObject({
      classification: "acceptable",
      reasonCode: "missing_optional_value",
    });
    expect(body.rows[1]).toMatchObject({
      classification: "invalid",
      reasonCode: "missing_required_value",
      existingValue: "Program manager email",
    });
    expect(body.rows[2]).toMatchObject({
      classification: "invalid",
      existingValue: "Program manager phone",
    });
  });

  it.each([
    ["missing_site_manager_person", []],
    [
      "ambiguous_site_manager_person",
      [defaultPeople[0], { ...defaultPeople[0], personId: "other-person" }],
    ],
  ])("blocks preview for %s", async (reasonCode, people) => {
    mockDatabase(() => ({ Items: [] }), people);
    const response = await call(
      previewSiteImport,
      event({ csv: makeCsv([baseValues]) }),
    );
    expect(JSON.parse(String(response.body)).rows[0]).toMatchObject({
      classification: "conflict",
      reasonCode,
    });
  });

  it("requires manual resolution when an imported manager conflicts by email", async () => {
    mockDatabase(async (command) => {
      if (
        command instanceof QueryCommand &&
        command.input.ExpressionAttributeValues?.[":pk"] ===
          "ADMIN_DIRECTORY#PROGRAM_MANAGERS"
      ) {
        return {
          Items: [
            {
              userId: "manager-1",
              email: "pat.manager@sfgov.org",
              firstName: "Different",
              lastName: "Person",
            },
          ],
        };
      }
      return { Items: [] };
    });
    const response = await call(
      previewSiteImport,
      event({ fileName: "sites.csv", csv: makeCsv([baseValues]) }),
    );
    expect(JSON.parse(String(response.body)).rows[0]).toMatchObject({
      classification: "conflict",
      reasonCode: "program_manager_exact_match_conflict",
    });
  });

  it("requires manual resolution for inactive imported managers", async () => {
    mockCatalog({
      complianceManagers: [
        {
          userId: "manager-1",
          email: "pat.manager@sfgov.org",
          firstName: "Pat",
          lastName: "Manager",
          phone: "415-555-0110",
          departmentId: "dph",
          departmentName: "Department of Public Health (DPH)",
          status: "inactive",
        },
      ],
    });
    const response = await call(
      previewSiteImport,
      event({ fileName: "sites.csv", csv: makeCsv([baseValues]) }),
    );
    expect(JSON.parse(String(response.body)).rows[0]).toMatchObject({
      classification: "conflict",
      reasonCode: "inactive_program_manager",
    });
  });

  it.each(["different-imported-membership", "provider-manager-1"])(
    "preserves existing Provider-manager keys when membershipId is %s",
    async (membershipId) => {
      mockCatalog({
        providers: [
          {
            providerId: "provider-one",
            name: "Provider One",
            status: "active",
          },
        ],
        providerManagers: [
          {
            sk: "PROVIDER_MANAGER#provider-manager-1",
            providerId: "provider-one",
            managerId: "provider-manager-1",
            personId: "priya@provider.org",
            membershipId,
            email: "priya@provider.org",
            firstName: "Priya",
            lastName: "Provider",
            phone: "415-555-0120",
            status: "active",
          },
        ],
      });
      const response = await call(
        previewSiteImport,
        event({ csv: makeCsv([baseValues]) }),
      );
      expect(response.statusCode).toBe(201);
      const rows = send.mock.calls
        .filter(([command]) => command instanceof BatchWriteCommand)
        .flatMap(([command]) => command.input.RequestItems["gnp-test-app"])
        .map((request) => request.PutRequest.Item)
        .filter((item) => item.plan);
      expect(rows[0].plan.providerManager).toMatchObject({
        action: "reuse",
        id: "provider-manager-1",
      });
    },
  );

  it("requires manual resolution for inactive Provider-manager memberships", async () => {
    mockCatalog({
      providers: [
        { providerId: "provider-one", name: "Provider One", status: "active" },
      ],
      providerManagers: [
        {
          sk: "PROVIDER_MANAGER#provider-manager-1",
          providerId: "provider-one",
          managerId: "provider-manager-1",
          personId: "priya@provider.org",
          email: "priya@provider.org",
          firstName: "Priya",
          lastName: "Provider",
          phone: "415-555-0120",
          status: "inactive",
        },
      ],
    });
    const response = await call(
      previewSiteImport,
      event({ fileName: "sites.csv", csv: makeCsv([baseValues]) }),
    );
    expect(JSON.parse(String(response.body)).rows[0]).toMatchObject({
      classification: "conflict",
      reasonCode: "inactive_provider_manager",
    });
  });

  it("does not let a conflicted row contaminate later rows for the same Site", async () => {
    mockCatalog({
      providers: [
        { providerId: "provider-one", name: "Provider One", status: "active" },
      ],
      providerManagers: [
        {
          sk: "PROVIDER_MANAGER#provider-manager-1",
          providerId: "provider-one",
          managerId: "provider-manager-1",
          personId: "priya@provider.org",
          email: "priya@provider.org",
          firstName: "Different",
          lastName: "Person",
          phone: "415-555-0120",
          status: "active",
        },
      ],
    });
    const second = [...baseValues];
    second[6] = "Taylor";
    second[7] = "Jones";
    second[10] = "taylor@example.org";
    second[11] = "Alex";
    second[16] = "alex.manager@sfgov.org";
    second[17] = "Quinn";
    second[21] = "quinn@provider.org";
    const third = [...baseValues];
    third[6] = "Morgan";
    third[7] = "Diaz";
    third[10] = "morgan@example.org";
    third[11] = "Riley";
    third[16] = "riley.manager@sfgov.org";
    third[17] = "Casey";
    third[21] = "casey@provider.org";

    const response = await call(
      previewSiteImport,
      event({
        fileName: "sites.csv",
        csv: makeCsv([baseValues, second, third]),
      }),
    );
    const body = JSON.parse(String(response.body));
    expect(body.rows[0]).toMatchObject({
      classification: "conflict",
      reasonCode: "provider_manager_exact_match_conflict",
    });
    expect(body.rows[1].classification).not.toBe("conflict");
    expect(body.rows[2].classification).not.toBe("conflict");
    const ledgerWrite = send.mock.calls
      .map(([command]) => command)
      .find((command) => command instanceof BatchWriteCommand);
    const ledgerRows =
      ledgerWrite?.input.RequestItems?.["gnp-test-app"]?.map(
        (request) => request.PutRequest?.Item,
      ) || [];
    expect(
      ledgerRows.find((row) => row?.rowNumber === 3)?.plan.site.action,
    ).toBe("create");
  });

  it.each(["shelter", "other"])(
    "applies %s Site and manager relationships atomically",
    async (siteType) => {
      const row = /** @type {any} */ (importRow());
      row.plan.site.siteType = siteType;
      let rowQueryCount = 0;
      mockDatabase(async (command) => {
        if (command instanceof GetCommand)
          return {
            Item: {
              previewVersion: "preview-1",
              previewExpiresAt: "2099-01-01T00:00:00.000Z",
              counts: { create: 1 },
              fileName: "sites.csv",
            },
          };
        if (command instanceof QueryCommand) {
          rowQueryCount += 1;
          return {
            Items:
              rowQueryCount === 1 ? [row] : [{ ...row, outcome: "applied" }],
          };
        }
        return {};
      });
      geocodeAddress.mockResolvedValueOnce({
        latitude: 37.78,
        longitude: -122.42,
        matchedAddress: "1 MAIN ST, SAN FRANCISCO, CA 94102",
      });
      const response = await call(
        applySiteImport,
        event(
          { previewVersion: "preview-1", idempotencyKey: "apply-1" },
          { importId: "import-1" },
        ),
      );
      expect(response.statusCode).toBe(200);
      const transaction = send.mock.calls
        .map(([command]) => command)
        .find((command) => command instanceof TransactWriteCommand);
      if (!(transaction instanceof TransactWriteCommand)) {
        throw new Error("Expected an import transaction");
      }
      const items = transaction.input.TransactItems;
      if (!items) throw new Error("Expected transaction items");
      expect(
        items.some(
          (item) => item.Put?.Item?.type === "siteComplianceManagerAssignment",
        ),
      ).toBe(true);
      // Every program-staff assignment the import creates gets its pointer.
      const created = items
        .map((item) => item.Put?.Item)
        .filter((item) => String(item?.sk ?? "").startsWith("ASSIGNED_USER#"));
      expect(created.length).toBeGreaterThan(0);
      for (const assignment of created ?? [])
        expect(
          items.some(
            (item) =>
              item.Put?.Item?.sk ===
              `USER_SITE#${assignment?.userId}#${assignment?.siteId}`,
          ),
        ).toBe(true);
      const peopleWrites = items.filter(
        (item) => item.Put?.Item?.pk === "PEOPLE",
      );
      expect(
        peopleWrites.map((item) => item.Put?.Item?.personId).sort(),
      ).toEqual(["priya@provider.org", "sam@example.org"]);
      expect(
        peopleWrites.every(
          (item) => item.Put?.ConditionExpression === "revision = :revision",
        ),
      ).toBe(true);
      const providerMembership = items.find(
        (item) => item.Put?.Item?.type === "providerManagerMembership",
      )?.Put?.Item;
      expect(providerMembership).toMatchObject({
        sk: "PROVIDER_MANAGER#provider-manager-1",
        membershipId: "provider-manager-1",
        managerId: "provider-manager-1",
      });
      const providerDirectory = items.find(
        (item) => item.Put?.Item?.type === "providerManagerEmailDirectory",
      )?.Put?.Item;
      expect(providerDirectory).toMatchObject({
        sk: "PROVIDER#provider-one#MEMBERSHIP#provider-manager-1",
        membershipId: "provider-manager-1",
        managerId: "provider-manager-1",
      });
      const site = items.find((item) => item.Put?.Item?.type === "site")?.Put
        ?.Item;
      if (!site) throw new Error("Expected a Site item");
      expect(site).toMatchObject({
        deliberate311ProductionEnabled: true,
        siteType,
        oversight: {
          managingCityDepartment: "Department of Public Health (DPH)",
        },
      });
      expect(site.primaryContactUserId).toBe(importRow().plan.contact.id);
      expect(site.primaryContact).toEqual({
        firstName: "Sam",
        lastName: "Lee",
        phone: "415-555-0100",
        email: "sam@example.org",
      });
    },
  );

  it.each([true, false])(
    "backfills reused Site metadata with assignPrimary=%s",
    async (assignPrimary) => {
      const row = /** @type {any} */ (importRow());
      row.plan.site = {
        ...row.plan.site,
        action: "reuse",
        expectedOversight: null,
        assignPrimary,
        oversight: {
          managingCityDepartment: "Department of Public Health (DPH)",
        },
      };
      row.plan.assignment = { action: "reuse" };
      let rowQueryCount = 0;
      mockDatabase(async (command) => {
        if (
          command instanceof GetCommand &&
          command.input.Key?.sk?.startsWith("USER#")
        )
          return {
            Item: {
              status: "active",
              firstName: "First",
              lastName: "Manager",
              email: "first@example.org",
            },
          };
        if (
          command instanceof QueryCommand &&
          ["ASSIGNED_USER#", "MANAGER_MEMBERSHIP#"].includes(
            command.input.ExpressionAttributeValues?.[":prefix"],
          )
        )
          return {
            Items:
              command.input.ExpressionAttributeValues?.[":prefix"] ===
              "ASSIGNED_USER#"
                ? [
                    {
                      sk: `ASSIGNED_USER#${row.plan.contact.id}`,
                      userId: row.plan.contact.id,
                      programId: row.plan.program.id,
                      createdAt: "2020-01-01",
                      status: "active",
                    },
                  ]
                : [],
          };
        if (command instanceof GetCommand)
          return {
            Item: {
              previewVersion: "preview-1",
              previewExpiresAt: "2099-01-01T00:00:00.000Z",
              counts: { reuse: 1 },
              fileName: "sites.csv",
            },
          };
        if (command instanceof QueryCommand) {
          rowQueryCount += 1;
          return {
            Items:
              rowQueryCount === 1 ? [row] : [{ ...row, outcome: "applied" }],
          };
        }
        return {};
      });

      const response = await call(
        applySiteImport,
        event(
          { previewVersion: "preview-1", idempotencyKey: "apply-1" },
          { importId: "import-1" },
        ),
      );
      expect(response.statusCode).toBe(200);
      const transaction = send.mock.calls
        .map(([command]) => command)
        .find((command) => command instanceof TransactWriteCommand);
      const siteUpdates = (transaction?.input.TransactItems || []).filter(
        (item) => item.Update?.Key?.sk === "#META",
      );
      expect(siteUpdates).toHaveLength(1);
      expect(
        siteUpdates[0].Update?.UpdateExpression?.includes(
          "primaryContactUserId = :userId",
        ),
      ).toBe(true);
      expect(
        siteUpdates[0].Update?.ConditionExpression?.includes(
          "attribute_not_exists(managerRosterRevision)",
        ),
      ).toBe(true);
      expect(siteUpdates[0].Update).toMatchObject({
        ExpressionAttributeValues: expect.objectContaining({
          ":siteType": "shelter",
          ":expectedOversight": null,
          ":oversight": {
            managingCityDepartment: "Department of Public Health (DPH)",
          },
        }),
      });
    },
  );

  it("escapes spreadsheet formula prefixes in conflict downloads", async () => {
    send.mockResolvedValueOnce({
      Items: [
        {
          rowNumber: 2,
          classification: "conflict",
          reasonCode: "site_exact_match_conflict",
          source: Object.fromEntries(
            headers.map((header, index) => [
              header,
              index === 0 ? "=CMD()" : baseValues[index],
            ]),
          ),
        },
      ],
    });
    const response = await call(
      getSiteImportConflicts,
      event(undefined, { importId: "import-1" }),
    );
    expect(response.statusCode).toBe(200);
    expect(String(response.body)).toContain("'=CMD()");
  });
});

/** @param {string[][]} rows */
function makeCsv(rows) {
  return [headers, ...rows].map((row) => row.join(",")).join("\n");
}

function importRow() {
  const department = {
    id: "dph",
    name: "Department of Public Health (DPH)",
    action: "create",
  };
  return {
    pk: "SITE_IMPORT#import-1",
    sk: "ROW#000002",
    rowNumber: 2,
    classification: "create",
    source: Object.fromEntries(
      headers.map((header, index) => [header, baseValues[index]]),
    ),
    plan: {
      provider: { id: "provider-one", action: "create", name: "Provider One" },
      program: {
        id: "provider-one-program-one",
        action: "create",
        name: "Program One",
      },
      site: {
        id: "main-site",
        action: "create",
        name: "Main Site",
        address: "1 Main St San Francisco CA 94102",
        siteType: "shelter",
        department,
      },
      contact: {
        id: "contact-1",
        action: "create",
        email: "sam@example.org",
        personId: "sam@example.org",
        phone: "415-555-0100",
        phoneExtension: "123",
      },
      assignment: { action: "create" },
      manager: { id: "membership-1", action: "create" },
      complianceManager: {
        id: "manager-1",
        action: "create",
        email: "pat.manager@sfgov.org",
        department,
      },
      complianceAssignment: { action: "create" },
      providerManager: {
        id: "provider-manager-1",
        action: "create",
        email: "priya@provider.org",
        personId: "priya@provider.org",
        phone: "415-555-0120",
        phoneExtension: "",
      },
      departments: [department],
    },
  };
}

/**
 * @param {{ providers?: any[], complianceManagers?: any[], providerManagers?: any[] }} [catalog]
 */
function mockCatalog({
  providers = [],
  complianceManagers = [],
  providerManagers = [],
} = {}) {
  mockDatabase(async (command) => {
    if (command instanceof QueryCommand) {
      const pk = command.input.ExpressionAttributeValues?.[":pk"];
      if (pk === "PROVIDER_SEARCH#ACTIVE") return { Items: providers };
      if (pk === "ADMIN_DIRECTORY#PROGRAM_MANAGERS")
        return { Items: complianceManagers };
      if (String(pk).startsWith("PROVIDER#"))
        return { Items: providerManagers };
      return { Items: [] };
    }
    return {};
  });
}

/** @param {unknown} body @param {Record<string, string>} pathParameters */
function event(body = undefined, pathParameters = {}) {
  return {
    body: body === undefined ? undefined : JSON.stringify(body),
    pathParameters,
    requestContext: {
      authorizer: {
        jwt: {
          claims: { "cognito:groups": "compliance-supervisor", sub: "admin-1" },
        },
      },
    },
  };
}

/** @param {Function} handler @param {any} request */
async function call(handler, request) {
  return /** @type {import("aws-lambda").APIGatewayProxyStructuredResultV2} */ (
    await handler(request, {}, () => {})
  );
}

it("records failed contact reads and continues applying subsequent import rows", async () => {
  const first = /** @type {any} */ (importRow());
  first.plan.site.action = "reuse";
  first.plan.assignment.action = "reuse";
  const second = { ...importRow(), rowNumber: 3, sk: "ROW#000003" };
  geocodeAddress.mockResolvedValue({
    latitude: 37.78,
    longitude: -122.42,
    matchedAddress: "1 MAIN ST",
  });
  let queries = 0;
  mockDatabase(async (command) => {
    if (command instanceof GetCommand) {
      if (String(command.input.Key?.pk).startsWith("SITE#"))
        throw Object.assign(new Error("temporary read failure"), {
          name: "InternalServerError",
        });
      return {
        Item: {
          previewVersion: "preview-1",
          previewExpiresAt: "2099-01-01T00:00:00.000Z",
          counts: {},
          fileName: "sites.csv",
        },
      };
    }
    if (command instanceof QueryCommand) {
      queries++;
      return {
        Items:
          queries === 1
            ? [first, second]
            : [
                { ...first, outcome: "retryable_failed" },
                { ...second, outcome: "applied" },
              ],
      };
    }
    return {};
  });
  const response = await call(
    applySiteImport,
    event(
      { previewVersion: "preview-1", idempotencyKey: "apply-1" },
      { importId: "import-1" },
    ),
  );
  expect(response.statusCode).toBe(202);
  const outcomes = send.mock.calls
    .map(([command]) => command.input.ExpressionAttributeValues?.[":outcome"])
    .filter(Boolean);
  expect(outcomes).toEqual(["retryable_failed", "applied"]);
});

it("imports the synthetic site-admin fixture with only fictional contact details", async () => {
  const csv = await readFile(
    new URL("../../fixtures/synthetic/site-admin-demo.csv", import.meta.url),
    "utf8",
  );
  // seedLocalSiteAdmin creates these catalog entries before previewing the CSV.
  mockDatabase(
    async (command) => {
      if (
        command instanceof QueryCommand &&
        command.input.ExpressionAttributeValues?.[":pk"] ===
          "ADMIN_DIRECTORY#OVERSIGHT"
      )
        return {
          Items: [
            {
              sk: "DEPARTMENT#hsh",
              optionType: "department",
              name: "Department of Homelessness and Supportive Housing (HSH)",
            },
            {
              sk: "DEPARTMENT#dph",
              optionType: "department",
              name: "Department of Public Health (DPH)",
            },
          ],
        };
      return { Items: [] };
    },
    profilesForRows(parseCsv(csv).rows),
  );
  const response = await call(
    previewSiteImport,
    event({ fileName: "site-admin-demo.csv", csv }),
  );
  expect(response.statusCode).toBe(201);
  const body = JSON.parse(String(response.body));
  expect(body.counts.invalid).toBe(0);
  expect(body.counts.conflict).toBe(0);
  expect(body.rows).toHaveLength(28);
  const contacts = new Map();
  for (const { source } of body.rows) {
    for (const role of [
      "Site manager",
      "Program manager",
      "Provider manager",
    ]) {
      const email = source[`${role} email`];
      expect(email).toMatch(/^contact\d{3}@example\.org$/);
      expect(source[`${role} first name`]).toBe("Sample");
      expect(source[`${role} last name`]).toMatch(/^Contact\d{3}$/);
      expect(source[`${role} phone`]).toMatch(/^415-555-01\d{2}$/);
      expect(["", "100"]).toContain(source[`${role} extension`]);
      const identity = [
        source[`${role} first name`],
        source[`${role} last name`],
        source[`${role} phone`],
      ];
      if (contacts.has(email)) expect(identity).toEqual(contacts.get(email));
      contacts.set(email, identity);
    }
  }
  expect(contacts.size).toBe(53);
});
