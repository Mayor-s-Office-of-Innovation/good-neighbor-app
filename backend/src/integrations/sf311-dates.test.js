import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  hubDateTime,
  matchesHubDate,
  parseHubDate,
  parseSentHubDate,
} from "./sf311-dates.js";

describe("HUB Pacific timestamps", () => {
  it("is independent of the process timezone", () => {
    const url = new URL("./sf311-dates.js", import.meta.url).href;
    const script = `import { hubDateTime, parseHubDate } from ${JSON.stringify(url)};
      console.log(JSON.stringify([hubDateTime(new Date('2026-12-04T00:55:10Z')), parseHubDate('2026-12-03 16:55:10')]));`;
    for (const TZ of ["UTC", "America/Los_Angeles", "America/New_York"]) {
      expect(
        JSON.parse(
          execFileSync(
            process.execPath,
            ["--input-type=module", "-e", script],
            { env: { ...process.env, TZ }, encoding: "utf8" },
          ),
        ),
      ).toEqual(["2026-12-03 16:55:10", "2026-12-04T00:55:10.000Z"]);
    }
  });
  it.each([
    ["2026-12-04T00:55:10.000Z", "2026-12-03 16:55:10"],
    ["2026-07-04T00:55:10.000Z", "2026-07-03 17:55:10"],
    ["2026-12-04T08:00:00.000Z", "2026-12-04 00:00:00"],
    ["2026-03-08T09:59:59.000Z", "2026-03-08 01:59:59"],
    ["2026-03-08T10:00:00.000Z", "2026-03-08 03:00:00"],
    ["2026-11-01T10:00:00.000Z", "2026-11-01 02:00:00"],
  ])("converts %s to Pacific wall time and back", (instant, wall) => {
    expect(hubDateTime(new Date(instant))).toBe(wall);
    expect(parseHubDate(wall)).toBe(instant);
  });
  it("preserves milliseconds and explicit offsets", () => {
    expect(parseHubDate("2026-12-03 16:55:10.123")).toBe(
      "2026-12-04T00:55:10.123Z",
    );
    expect(parseHubDate("2026-12-03T16:55:10-08:00")).toBe(
      "2026-12-04T00:55:10.000Z",
    );
    expect(parseHubDate("2026-12-04T00:55:10Z")).toBe(
      "2026-12-04T00:55:10.000Z",
    );
  });
  it.each([
    "2026-02-30 12:00:00",
    "2026-03-08 02:30:00",
    "2026-11-01 01:30:00",
    "2026-12-03",
    "",
    null,
  ])("leaves impossible or ambiguous wall time %j undated", (value) => {
    expect(parseHubDate(value)).toBe("");
  });
  it.each([
    ["2026-12-03T16:55:10.1234567", "2026-12-04T00:55:10.123Z"],
    ["2026-12-03T16:55:10.1234567-08:00", "2026-12-04T00:55:10.123Z"],
    ["12/03/2026 4:55:10 PM", "2026-12-04T00:55:10.000Z"],
    ["12/3/2026 12:05 AM", "2026-12-03T08:05:00.000Z"],
    ["7/3/2026 17:55:10", "2026-07-04T00:55:10.000Z"],
  ])("reads the feed shape %j", (value, instant) => {
    expect(parseHubDate(value)).toBe(instant);
  });
  it.each(["12/03/2026 13:00:00 PM", "13/03/2026 10:00:00 AM", "12/03/2026"])(
    "leaves malformed US date %j undated",
    (value) => {
      expect(parseHubDate(value)).toBe("");
    },
  );
  it("reads an echoed date the old formatter sent as UTC", () => {
    const sent = "2026-12-03T18:00:04.512Z";
    // Old formatter: UTC wall time. It matches the recorded send as UTC.
    expect(parseSentHubDate("2026-12-03 18:00:04", [sent])).toBe(
      "2026-12-03T18:00:04.000Z",
    );
    // New formatter: Pacific wall time for the same send.
    expect(parseSentHubDate("2026-12-03 10:00:04", [sent])).toBe(
      "2026-12-03T18:00:04.000Z",
    );
    // No recorded send near either reading: Pacific, like any HUB date.
    expect(parseSentHubDate("2026-12-03 18:00:04", [undefined, "x"])).toBe(
      "2026-12-04T02:00:04.000Z",
    );
    expect(parseSentHubDate("2026-12-03T18:00:04Z", [sent])).toBe(
      "2026-12-03T18:00:04.000Z",
    );
    expect(parseSentHubDate(null, [sent])).toBe("");
  });
  it("distinguishes both explicitly offset occurrences of the repeated hour", () => {
    expect(parseHubDate("2026-11-01T01:30:00-07:00")).toBe(
      "2026-11-01T08:30:00.000Z",
    );
    expect(parseHubDate("2026-11-01T01:30:00-08:00")).toBe(
      "2026-11-01T09:30:00.000Z",
    );
  });
  it("reconciles the saved wall clock without rewriting legacy payloads", () => {
    expect(matchesHubDate("2026-12-04T00:55:10Z", "2026-12-03 16:55:10")).toBe(
      true,
    );
    expect(
      matchesHubDate("2026-12-03 16:55:10.000", "2026-12-03 16:55:10"),
    ).toBe(true);
    expect(
      matchesHubDate("2026-12-04 00:55:10.000", "2026-12-04 00:55:10"),
    ).toBe(true);
    // A payload saved by the old UTC formatter, echoed with an offset.
    expect(matchesHubDate("2026-12-04T00:55:10Z", "2026-12-04 00:55:10")).toBe(
      true,
    );
    expect(matchesHubDate("2026-12-04T00:55:10Z", "2026-12-03 08:55:10")).toBe(
      false,
    );
    expect(matchesHubDate("2026-12-03 16:55:11", "2026-12-03 16:55:10")).toBe(
      false,
    );
  });
});
