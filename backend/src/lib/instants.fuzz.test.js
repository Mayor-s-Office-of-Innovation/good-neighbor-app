import assert from "node:assert/strict";
import { it } from "vitest";
import { junk, many, one, whole } from "../test-support/fuzz.js";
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

/**
 * Anything a device could put in a timestamp field: wrong types, loose
 * strings, and near misses of a real instant at every edge of the calendar.
 * @param {import("../test-support/fuzz.js").Random} random
 * @returns {unknown}
 */
function anyTimestamp(random) {
  // Mostly well formed, so that the cases reach past the format check to the
  // calendar and the offset; one part in ten is off.
  /**
   * @template T
   * @param {T[]} good
   * @param {T[]} bad
   */
  const pick = (good, bad) => one(random, random() < 0.9 ? good : bad);
  const text = () => {
    const year = one(random, ["0000", "0001", "1970", "2026", "9999"]);
    const month = pad(pick([1, 2, 12, 1 + whole(random, 12)], [0, 13]));
    const day = pad(pick([1, 28, 31], [0, 29, 30, 31, 32]));
    // The first and last days there are: an offset can push them off the end.
    const date = one(random, [
      "0000-01-01",
      "9999-12-31",
      `${year}-${month}-${day}`,
      `${year}-${month}-${day}`,
    ]);
    const hour = pad(pick([0, 23, whole(random, 24)], [24]));
    const minute = pad(pick([0, 59, whole(random, 60)], [60]));
    const second = pad(pick([0, 59, whole(random, 60)], [60]));
    const fraction = pick(
      ["", ".5", ".123", ".123456789"],
      [".", ".1234567890"],
    );
    const zone = pick(
      ["Z", "z", "+00:00", "-00:00", "+14:00", "-12:00", "+23:59", "-23:59"],
      ["", "+24:00", "+05:60", "+0530", "+05"],
    );
    const t = pick(["T", "t"], [" ", ""]);
    return `${date}${t}${hour}:${minute}:${second}${fraction}${zone}`;
  };
  const broken = () => {
    const full = text();
    const at = whole(random, full.length);
    const insert = one(random, ["", "0", "9", "-", ":", " ", "\n", "Z", "٣"]);
    return full.slice(0, at) + insert + full.slice(at + 1);
  };
  return one(random, [junk, text, text, text, broken, broken])(random);
}

it("turns anything into a canonical instant or nothing, and never throws", () => {
  many(anyTimestamp, (input) => {
    const parsed = parseInstant(input);
    if (parsed === "") {
      assert.throws(
        () => eventTimestamp(input, receipt),
        /invalid_event_timestamp/,
      );
      return;
    }
    assert.match(parsed, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(new Date(parsed).toISOString(), parsed);
    // Clean twice: what was stored parses to itself when it is read back.
    assert.equal(parseInstant(parsed), parsed);
    const stamped = eventTimestamp(input, receipt);
    assert(stamped === parsed || stamped === receipt.toISOString());
    assert(Date.parse(stamped) <= receipt.getTime() + 5 * 60_000);
  });
});
