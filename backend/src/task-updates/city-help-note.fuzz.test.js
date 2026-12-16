import assert from "node:assert/strict";
import { it } from "vitest";
import { matchesHubDate } from "../integrations/sf311-dates.js";
import { many, one, whole } from "../test-support/fuzz.js";
import { cityHelpNoteExists } from "./city-help-note.js";

/**
 * @param {import("../test-support/fuzz.js").Random} random
 * @returns {{payload: Record<string, string>, echo: Record<string, string>,
 *   mismatch: Record<string, string>, later: string}}
 */
function scenario(random) {
  // Known Pacific offsets on both sides of the clock changes, including
  // both occurrences of 1 AM and a date different from the UTC date.
  const [minute, offset] = one(random, [
    ["2026-03-08 01:59", "-08:00"],
    ["2026-03-08 03:00", "-07:00"],
    ["2026-11-01 01:30", "-07:00"],
    ["2026-11-01 01:30", "-08:00"],
    ["2026-12-31 23:59", "-08:00"],
  ]);
  const local = `${minute}:${String(whole(random, 60)).padStart(2, "0")}`;
  const instant = local.replace(" ", "T") + offset;
  const utc = new Date(instant).toISOString();
  const saved = one(random, [local, utc.slice(0, 19).replace("T", " ")]);
  const payload = {
    SRnum: `LOCAL-SR-${whole(random, 10000)}`,
    UpdateType: "5",
    SendingAgency: String(1 + whole(random, 99)),
    Notes: `Synthetic note ${whole(random, 10000)}`,
    EffectiveDate: saved,
  };
  const echo = {
    UpdateType: payload.UpdateType,
    SendingAgency: payload.SendingAgency,
    Notes: payload.Notes,
    EffectiveDate: one(random, [instant, utc, saved, saved + ".000"]),
  };
  const later = new Date(Date.parse(utc) + 1000).toISOString();
  const field = one(random, [
    "SendingAgency",
    "UpdateType",
    "Notes",
    "EffectiveDate",
  ]);
  const mismatch = {
    ...echo,
    [field]: field === "EffectiveDate" ? later : "different",
  };
  return { payload, echo, mismatch, later };
}

it("matches the saved Pacific or legacy UTC second only on the intended request", () => {
  many(scenario, ({ payload, echo, mismatch, later }) => {
    const saved = { ...payload };
    assert(matchesHubDate(echo.EffectiveDate, saved.EffectiveDate));
    assert.equal(matchesHubDate(later, saved.EffectiveDate), false);
    const other = { SRNum: "unrelated", Updates: [echo] };
    const target = { SRNum: saved.SRnum, Updates: [mismatch] };
    assert(cityHelpNoteExists([{ ...echo, SRnum: saved.SRnum }], payload));
    assert.equal(
      cityHelpNoteExists([{ ...echo, SRnum: other.SRNum }], payload),
      false,
    );
    for (const requests of [
      [other, target],
      [target, other],
    ]) {
      const feed = { data: { service_requests: requests } };
      assert.equal(cityHelpNoteExists(feed, payload), false);
      target.Updates.push(echo);
      assert(cityHelpNoteExists(feed, payload));
      target.Updates.pop();
    }
    assert.deepEqual(payload, saved);
  });
});

it("finds the echo when updates for one request span multiple feed records", () => {
  many(scenario, ({ payload, echo, mismatch }) => {
    const match = { SRNum: payload.SRnum, Updates: [echo] };
    const other = { SRNum: payload.SRnum, Updates: [mismatch] };
    const conflicting = {
      SRNum: payload.SRnum,
      Updates: [{ ...echo, SRnum: "other" }],
    };
    assert.equal(cityHelpNoteExists([other, conflicting], payload), false);
    assert(cityHelpNoteExists([match, other], payload));
    assert(cityHelpNoteExists([other, match], payload));
  });
});
