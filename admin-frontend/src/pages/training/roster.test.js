import { expect, test } from "vitest";
import { cleanImportRoster } from "./roster.js";

const header = [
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

test("Clean import preserves distinct Site detail sets for a repeated person", () => {
  const contact = [
    "Sample",
    "Attendee",
    "4155550120",
    "100",
    "ATTENDEE@example.invalid",
  ];
  const first = [
    "Sample Provider",
    "Sample Program",
    "First Site",
    "100 Example St",
    "",
    "",
    ...contact,
  ];
  const second = [
    "Sample Provider",
    "Sample Program",
    "Second Site",
    "200 Example St",
    "",
    "",
    ...contact,
  ];
  const { roster } = cleanImportRoster([header, first, second, first]);
  expect(roster).toHaveLength(1);
  expect(roster[0].details).toHaveLength(2);
  expect(roster[0].details[0]).toMatchObject({
    role: "Site manager",
    email: "attendee@example.invalid",
    phoneExtension: "100",
  });
  expect(roster[0].details[1].siteName).toBe("Second Site");
});

test("rejects legacy flat and two-row formats and reports required headers", () => {
  const flat = cleanImportRoster([
    ["First name", "Last name", "Provider", "Email", "Phone"],
  ]);
  expect(flat.error).toBe("training_missing_headers");
  expect(flat.fields).toContain("site manager email");
  const grouped = cleanImportRoster([
    ["Site details", "Site manager", "Provider manager"],
    header,
  ]);
  expect(grouped.error).toBe("training_missing_headers");
  expect(cleanImportRoster([[...header, header[0]]]).error).toBe(
    "training_duplicate_headers",
  );
});
