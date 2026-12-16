import assert from "node:assert/strict";
import { it } from "vitest";
import { many, one, whole } from "../test-support/fuzz.js";
import { eventTimestamp, parseInstant } from "./instants.js";

const receipt = new Date("2026-01-01T00:00:00Z");

/**
 * @param {number} value
 * @returns {string}
 */
function pad(value) {
  return String(value).padStart(2, "0");
}

it("normalizes equivalent offsets and truncates sub-millisecond precision", () => {
  many(
    (random) => ({
      secondsAgo: whole(random, 366 * 86400),
      offsetMinutes: (whole(random, 105) - 48) * 15, // -12:00 through +14:00
      digits: String(whole(random, 1_000_000_000))
        .padStart(9, "0")
        .slice(0, whole(random, 10)),
    }),
    ({ secondsAgo, offsetMinutes, digits }) => {
      const utc = receipt.getTime() - secondsAgo * 1000;
      const local = new Date(utc + offsetMinutes * 60_000)
        .toISOString()
        .slice(0, 19);
      const minutes = Math.abs(offsetMinutes);
      const sign = offsetMinutes < 0 ? "-" : "+";
      const offset = `${sign}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
      const input = local + (digits ? `.${digits}` : "") + offset;
      const ms = Number(digits.slice(0, 3).padEnd(3, "0"));
      const expected = new Date(utc + ms).toISOString();
      assert.equal(parseInstant(input), expected);
      assert.equal(eventTimestamp(input, receipt), expected);
    },
  );
});

it("rejects calendar rollover even with an explicit offset", () => {
  many(
    (random) => {
      const year = 2000 + whole(random, 40);
      const month = 1 + whole(random, 12);
      const invalidDay = new Date(Date.UTC(year, month, 0)).getUTCDate() + 1;
      const zone = one(random, ["Z", "-08:00", "+05:45"]);
      return `${year}-${pad(month)}-${invalidDay}T${pad(whole(random, 24))}:00:00${zone}`;
    },
    (input) => {
      assert.equal(parseInstant(input), "");
      assert.throws(
        () => eventTimestamp(input, receipt),
        /invalid_event_timestamp/,
      );
    },
  );
});

it("keeps device times through five minutes ahead and clamps larger leads", () => {
  const fiveMinutes = 5 * 60_000;
  many(
    (random) =>
      one(random, [
        fiveMinutes - 1,
        fiveMinutes,
        fiveMinutes + 1,
        whole(random, 2 * fiveMinutes),
      ]),
    (lead) => {
      const input = new Date(receipt.getTime() + lead).toISOString();
      assert.equal(
        eventTimestamp(input, receipt),
        lead > fiveMinutes ? receipt.toISOString() : input,
      );
    },
  );
});
