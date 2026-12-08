import { expect, it } from "vitest";
import { formatTimestamp } from "./dom.js";
import { formatDateTime } from "../../frontend/src/i18n/dates.js";

it("uses the shared Pacific formatter for admin timestamps", () => {
  const value = "2026-12-04T00:55:10Z";
  expect(formatTimestamp(value)).toBe(
    formatDateTime(value, { dateStyle: "medium", timeStyle: "short" }),
  );
  expect(formatTimestamp("invalid")).toBe("not available");
});
