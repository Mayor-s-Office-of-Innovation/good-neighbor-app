import assert from "node:assert/strict";
import { it } from "vitest";
import { many, one, whole } from "../test-support/fuzz.js";
import { pacificDateKey, pacificWallTimeIso } from "./pacific-dates.js";

const HOUR = 3_600_000;

it("preserves every millisecond within a second in both seasons and clock changes", () => {
  for (const { day, hour, utc } of [
    { day: "2026-07-01", hour: 0, utc: "2026-07-01T07:00:00Z" },
    { day: "2026-12-31", hour: 23, utc: "2027-01-01T07:00:00Z" },
    { day: "2026-03-08", hour: 2.5, utc: "2026-03-08T10:30:00Z" },
    { day: "2026-11-01", hour: 1.5, utc: "2026-11-01T09:30:00Z" },
  ]) {
    const start = Date.parse(utc);
    for (let ms = 0; ms < 1000; ms++) {
      assert.equal(
        pacificWallTimeIso(day, hour * HOUR + ms),
        new Date(start + ms).toISOString(),
      );
    }
  }
});

it("moves skipped times forward and selects the second occurrence of repeated times", () => {
  many(
    (random) => whole(random, HOUR),
    (withinHour) => {
      assert.equal(
        pacificWallTimeIso("2026-03-08", 2 * HOUR + withinHour),
        new Date(Date.UTC(2026, 2, 8, 10) + withinHour).toISOString(),
      );
      assert.equal(
        pacificWallTimeIso("2026-11-01", HOUR + withinHour),
        new Date(Date.UTC(2026, 10, 1, 9) + withinHour).toISOString(),
      );
    },
  );
});

it("keeps the Pacific day across month, leap day and year boundaries", () => {
  many(
    (random) => {
      // Use months with a single known offset under the post-2007 US rules.
      const year = 2008 + whole(random, 19);
      const month = one(random, [1, 2, 4, 5, 6, 7, 8, 9, 10, 12]);
      const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const date = one(random, [1, last, 1 + whole(random, last)]);
      const wallMs = one(random, [0, 24 * HOUR - 1, whole(random, 24 * HOUR)]);
      return { year, month, date, wallMs };
    },
    ({ year, month, date, wallMs }) => {
      const midnight = Date.UTC(year, month - 1, date);
      const day = new Date(midnight).toISOString().slice(0, 10);
      const offset = month >= 4 && month <= 10 ? 7 : 8;
      const iso = pacificWallTimeIso(day, wallMs);
      assert.equal(
        iso,
        new Date(midnight + wallMs + offset * HOUR).toISOString(),
      );
      assert.equal(pacificDateKey(iso), day);
    },
  );
});
