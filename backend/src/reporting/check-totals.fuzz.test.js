import assert from "node:assert/strict";
import { it } from "vitest";
import { many } from "../test-support/fuzz.js";
import { checkReport, siteHistory } from "./test-check-history.js";

it("counts checks and obligations in their original Site and Pacific month", () => {
  many(siteHistory, (history) => {
    const { reports } = checkReport(history);
    for (const { key, summary, recorded, owed } of reports) {
      // Insights counts every recorded Check. Compliance credit is capped.
      assert.equal(summary.totals.recorded, recorded, key);
      assert.equal(summary.totals.possible, owed, key);
    }
    const days = reports.flatMap(({ summary }) =>
      summary.days.map(({ date, completed, required }) => ({
        date,
        recorded: completed,
        owed: required,
      })),
    );
    assert.deepEqual(days, history.days);
  });
});
