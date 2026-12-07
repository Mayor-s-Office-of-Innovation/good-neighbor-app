import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { expect, it } from "vitest";
import { createLocalViews, writeLocalLake } from "../local-lake.js";
import { buildProjection } from "../projection.js";
import {
  activityExport,
  countActivityExport,
  dailyTrends,
  listLoggedActivity,
  siteDetail,
} from "./read-model.js";
import { parseListQuery, parsePeriodParams } from "./requests.js";
import { dirSource, openSnapshot } from "./snapshot.js";

it("reconciles submitted activity across the lake, site, trends, list, and CSV", async () => {
  const dir = await mkdtemp(join(tmpdir(), "logged-activity-"));
  const db = await DuckDBInstance.create(":memory:");
  const conn = await db.connect();
  const evaluatedAt = "2026-11-04T19:00:00.000Z";
  const submittedAt = "2026-10-03T02:00:00.000Z";
  const pk = "SITE#s1";
  const expiresAt = Date.parse("2027-10-02T00:00:00Z") / 1000;
  const care = {
    pk,
    kind: "power_washed",
    createdAt: submittedAt,
    expiresAt,
    note: "Synthetic private note",
  };
  const complaint = {
    pk,
    createdAt: "2026-09-30T00:00:00Z",
    expiresAt,
    description: "Synthetic private narrative",
  };
  try {
    await writeLocalLake(
      conn,
      dir,
      [
        {
          pk,
          sk: "#META",
          siteId: "s1",
          name: "Synthetic Site",
          createdAt: "2026-10-02T00:00:00-07:00",
          status: "active",
        },
        { ...care, sk: "CARE_WORK#one" },
        { ...care, sk: "CARE_WORK#two", kind: "offered_help" },
        { ...care, sk: "CARE_WORK#deleted" },
        { ...care, sk: "CARE_WORK#expired", expiresAt: 1 },
        { ...care, sk: "CARE_WORK#one#PHOTO#ignored" },
        {
          ...complaint,
          sk: "COMPLAINT#ready",
          status: "ready",
          gsi1sk: `${submittedAt}#ready`,
        },
        {
          ...complaint,
          sk: "COMPLAINT#failed",
          status: "analysis_failed",
          gsi1sk: `${submittedAt}#failed`,
        },
        { ...complaint, sk: "COMPLAINT#draft", status: "draft" },
        { ...complaint, sk: "COMPLAINT#ready#ART#ignored" },
      ],
      { exportedAt: "2026-11-03T18:00:00.000Z", exportId: "first" },
    );
    await writeLocalLake(
      conn,
      dir,
      [{ pk, sk: "CARE_WORK#deleted", status: "deleted" }],
      { exportedAt: "2026-11-04T18:00:00.000Z", exportId: "second" },
    );
    await createLocalViews(conn, dir);
    const out = join(dir, "projection");
    await buildProjection(conn, out, { evaluatedAt, snapshotId: "logged" });
    const snap = await openSnapshot(await dirSource(out).load(out));
    try {
      const interval = parsePeriodParams(
        { period: "month", month: "2026-10" },
        evaluatedAt,
      );
      const now = Date.parse(evaluatedAt);
      const query = {
        interval,
        filter: { siteIds: ["s1"] },
        list: parseListQuery("checks", { limit: "1" }),
        now,
      };
      const first = await listLoggedActivity(snap, {
        ...query,
        dataset: "complaints",
      });
      expect(first.total).toBe(2);
      expect(first.meta.dataQuality).toMatchObject({
        coverageStart: first.coverageStart,
        excluded: {},
      });
      expect(first.meta.dataQuality.reasons).not.toContain("before_coverage");
      expect(first.records[0]).toEqual({
        activityId: "failed",
        siteId: "s1",
        siteName: "Synthetic Site",
        submittedAt,
        status: "analysis_failed",
        activityType: null,
      });
      const second = await listLoggedActivity(snap, {
        ...query,
        dataset: "complaints",
        list: { ...query.list, cursor: first.nextCursor ?? undefined },
      });
      expect(second.records[0].status).toBe("ready");
      expect(second.nextCursor).toBeNull();
      const selection = {
        ...query,
        dataset: "proactive-care",
        activityType: "power_washed",
      };
      expect((await listLoggedActivity(snap, selection)).total).toBe(1);
      expect(await countActivityExport(snap, selection)).toBe(1);
      expect((await activityExport(snap, selection, 10)).rows).toEqual([
        { submittedAt, site: "Synthetic Site", activityType: "power_washed" },
      ]);
      expect(
        (await activityExport(snap, { ...query, dataset: "complaints" }, 10))
          .columns,
      ).toEqual(["submittedAt", "site", "summaryStatus"]);
      const site = await siteDetail(snap, "s1", {
        interval,
        now,
        includeActivity: true,
      });
      expect(site.loggedActivity?.counts).toEqual([
        { dataset: "complaints", activityType: null, count: 2 },
        { dataset: "proactive-care", activityType: "offered_help", count: 1 },
        { dataset: "proactive-care", activityType: "power_washed", count: 1 },
      ]);
      const trend = await dailyTrends(snap, {
        interval,
        now,
        scope: { siteIds: ["s1"] },
        includeActivity: true,
      });
      expect(trend.days[0]).not.toHaveProperty("care");
      expect(trend.days[0]).not.toHaveProperty("complaints");
      expect(trend.days.find(({ day }) => day === "2026-10-02")).toMatchObject({
        complaints: 2,
        care: { power_washed: 1, offered_help: 1 },
      });
      const retentionSite = snap.sites.find((site) => site.siteId === "s1");
      if (!retentionSite) throw new Error("Expected seeded site");
      retentionSite.createdAt = "2025-01-01T00:00:00Z";
      const retained = await dailyTrends(snap, {
        interval: parsePeriodParams(
          { period: "month", month: "2025-11" },
          evaluatedAt,
        ),
        now,
        scope: { siteIds: ["s1"] },
        includeActivity: true,
      });
      const firstRetainedDay = retained.days.find(
        ({ day }) => day === "2025-11-04",
      );
      expect(firstRetainedDay).toMatchObject({
        partial: false,
        activityPartial: true,
        complaints: 0,
      });
      expect(
        retained.days.find(({ day }) => day === "2025-11-05"),
      ).not.toHaveProperty("activityPartial");
    } finally {
      snap.release();
      await snap.disposed;
    }
  } finally {
    conn.closeSync();
    db.closeSync();
    await rm(dir, { recursive: true, force: true });
  }
});
