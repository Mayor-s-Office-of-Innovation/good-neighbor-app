import { expect, test } from "vitest";
import { attendeeSearch, possibleAttendeeMatches } from "./attendee-search.js";

const manager = {
  id: "manager",
  details: [
    { firstName: "Sample", lastName: "Dunn", email: "sample@example.invalid" },
  ],
};
const attendee = {
  id: "roster",
  details: [
    {
      firstName: "Sample",
      lastName: "Rivera",
      email: "roster@example.invalid",
    },
  ],
};

test("name search includes people with common one-letter spelling errors", () => {
  expect(attendeeSearch([attendee, manager], "Sample Dun")).toEqual([manager]);
  expect(attendeeSearch([attendee, manager], "Sample Dwnn")).toEqual([manager]);
  expect(attendeeSearch([attendee, manager], "Riv Sam")).toEqual([attendee]);
});

test("duplicate suggestions prefer an exact email and avoid unrelated short names", () => {
  const entry = {
    firstName: "Sample",
    lastName: "Dun",
    email: "ROSTER@example.invalid",
  };
  expect(possibleAttendeeMatches([manager, attendee], entry)).toEqual([
    attendee,
    manager,
  ]);
  expect(
    possibleAttendeeMatches([manager, attendee], {
      firstName: "Sam",
      lastName: "Li",
    }),
  ).toEqual([]);
});
