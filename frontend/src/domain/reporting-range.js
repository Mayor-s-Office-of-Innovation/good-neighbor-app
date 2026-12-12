// Custom reporting periods may end at the 12-month anniversary, exclusive.
// Clamp leap day to February 28 in the following year.
/** @param {string} startDay A validated YYYY-MM-DD calendar date */
export function reportingRangeEnd(startDay) {
  const year = Number(startDay.slice(0, 4)) + 1;
  const monthDay = startDay.slice(5);
  if (monthDay === "02-29") return `${year}-02-28`;
  return `${year}-${monthDay}`;
}
