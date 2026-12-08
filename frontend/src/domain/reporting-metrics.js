/**
 * Issues with a known due period can count even if their response time is unknown.
 * @param {number} reported
 * @param {number} [withoutDeadline]
 */
export function issuesWithDuePeriods(reported, withoutDeadline = 0) {
  return reported - withoutDeadline;
}

/**
 * Round the overdue share to one decimal before either renderer formats it.
 * @param {number} overdue
 * @param {number} timed positive count of issues with a known due period
 */
export function roundedOverduePercent(overdue, timed) {
  return Math.round((overdue * 1000) / timed) / 10;
}
