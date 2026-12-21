import { expect, it } from "vitest";
import { planChange, resumedTerm } from "./requirement-schedule.js";
import {
  checksOwedResolver,
  projectSiteCompliance,
} from "../lib/site-compliance.js";

const active = {
  siteId: "s",
  termsVersionId: "a",
  effectiveStart: "2026-03-01",
  expiresOnExclusive: "2026-04-01",
  requiredChecksPerDay: 2,
  reasons: ["6"],
};
const request = {
  replaceVersionId: "a",
  expectedLatestVersionId: "a",
  returnToPrevious: true,
};
it("preserves daily obligations across a Pacific daylight saving transition and the original expiry", () => {
  const plan = planChange(
    [active],
    request,
    "2026-03-06",
    "2026-03-07",
    "2026-03-09",
    "a",
  );
  expect(plan.resume).toBe("2026-03-09");
  const change = {
    siteId: "s",
    termsVersionId: "b",
    effectiveStart: "2026-03-07",
    expiresOnExclusive: "2026-03-09",
    requiredChecksPerDay: 6,
    reviewRequired: true,
  };
  const resumed = resumedTerm(
    active,
    change,
    "c",
    plan.resume ?? "",
    plan.limit ?? "",
  );
  expect(resumed).toMatchObject({
    periodEnd: "2026-03-31",
    underEnhancedMonitoring: true,
    scheduleVersionId: "b",
    gsi3sk: "2026-04-01#s#c",
  });
  const rows = [
    { ...active, expiresOnExclusive: change.effectiveStart },
    change,
    resumed,
  ];
  const site = {
    latestComplianceTermsVersionId: "b",
    complianceLetters: { current: { termsVersionId: "b" } },
  };
  const { owedOn } = checksOwedResolver(site, rows, "2026-03-09");
  expect(
    ["03-06", "03-07", "03-08", "03-09", "03-31", "04-01"].map((d) =>
      owedOn("2026-" + d),
    ),
  ).toEqual([2, 6, 6, 2, 2, 0]);
  expect(
    projectSiteCompliance(site, rows, "2026-03-06").complianceLetters.upcoming
      ?.termsVersionId,
  ).toBe("b");
  expect(
    projectSiteCompliance(site, rows, "2026-03-09").complianceLetters.current
      ?.termsVersionId,
  ).toBe("b");
});
it("prevents stale edits, gaps and returns outside original validity", () => {
  for (const [start, end, version, error] of [
    ["2026-03-06", "2026-03-09", "a", "invalid_terms_range"],
    ["2026-04-02", "", "a", "invalid_terms_range"],
    ["2026-03-07", "", "a", "invalid_return_range"],
    ["2026-03-07", "2026-04-01", "a", "invalid_return_range"],
    ["2026-03-07", "2026-03-09", "b", "terms_write_conflict"],
  ]) {
    expect(
      planChange([active], request, "2026-03-06", start, end, version).error,
    ).toBe(error);
  }
});
it("replaces only the scheduled rows and restores the open-ended limit", () => {
  const future = { termsVersionId: "b", effectiveStart: "2026-03-12" };
  const plan = planChange(
    [
      {
        ...active,
        originalExpiryExclusive: "",
        expiresOnExclusive: future.effectiveStart,
      },
      future,
    ],
    { ...request, expectedLatestVersionId: "b" },
    "2026-03-06",
    "2026-03-15",
    "2026-05-01",
    "b",
  );
  expect(plan).toMatchObject({
    future: [future],
    limit: "",
    resume: "2026-05-01",
  });
  expect(resumedTerm(active, future, "c", "2026-05-01", "")).not.toHaveProperty(
    "expiresOnExclusive",
  );
});
