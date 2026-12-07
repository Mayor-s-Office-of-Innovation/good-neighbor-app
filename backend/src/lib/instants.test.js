import { describe, expect, it } from "vitest";
import { eventTimestamp, parseInstant } from "./instants.js";

describe("external event timestamps", () => {
  const now = new Date("2026-12-04T08:00:00Z");
  it("normalizes explicit offsets and retains delayed offline events", () => {
    expect(eventTimestamp("2026-07-03T23:55:00.12-07:00", now)).toBe(
      "2026-07-04T06:55:00.120Z",
    );
    expect(eventTimestamp(undefined, now)).toBe(now.toISOString());
    expect(eventTimestamp("2026-12-04T08:05:00Z", now)).toBe(
      "2026-12-04T08:05:00.000Z",
    );
  });
  it.each([
    null,
    123,
    "",
    "garbage",
    "2026-12-03",
    "2026-12-03T16:55:10",
    "2026-02-30T12:00:00Z",
    "2026-12-03T24:00:00Z",
    "2026-12-03T12:60:00Z",
    "2026-12-03T12:00:60Z",
    "2026-12-03T12:00:00+25:00",
  ])("rejects invalid instant %j", (value) => {
    expect(parseInstant(value)).toBe("");
    expect(() => eventTimestamp(value, now)).toThrow("invalid_event_timestamp");
  });
  it("uses receipt time for an excessive future clock lead", () => {
    expect(eventTimestamp("2026-12-04T08:05:00.001Z", now)).toBe(
      now.toISOString(),
    );
  });
  it("truncates fractions finer than milliseconds", () => {
    expect(parseInstant("2026-12-03T10:00:00.123456+00:00")).toBe(
      "2026-12-03T10:00:00.123Z",
    );
    expect(parseInstant("2026-12-03T10:00:00.1234567Z")).toBe(
      "2026-12-03T10:00:00.123Z",
    );
  });
});
