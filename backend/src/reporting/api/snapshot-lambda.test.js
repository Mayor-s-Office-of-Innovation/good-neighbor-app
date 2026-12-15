import { expect, it, vi } from "vitest";
import { overview } from "./read-model.js";
import { parseListQuery, parsePeriodParams } from "./requests.js";
import {
  closeTestSnapshots,
  openTables,
  syntheticProjection,
} from "./test-projection.js";

// Separate file so the process-wide reader starts cold, as it does on Lambda.
it("reads Overview without HOME and keeps the Parquet cache on for new connections", async () => {
  vi.stubEnv("HOME", undefined);
  try {
    const projection = syntheticProjection();
    const snap = await openTables(projection);
    const { evaluatedAt } = projection.manifest;
    const result = await overview(snap, {
      interval: parsePeriodParams(
        { period: "month", month: "2026-10" },
        evaluatedAt,
      ),
      filter: {},
      list: parseListQuery("sites", {}),
      now: Date.parse(evaluatedAt),
    });
    expect(result.sites).toHaveLength(3);
    expect(
      await snap.hold((query) =>
        query("SELECT current_setting('parquet_metadata_cache') AS enabled"),
      ),
    ).toEqual([{ enabled: true }]);
  } finally {
    vi.unstubAllEnvs();
    await closeTestSnapshots();
  }
});
