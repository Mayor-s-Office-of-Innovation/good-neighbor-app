/**
 * Issues with a known due period can count even if their response time is unknown.
 * @param {number} reported
 * @param {number} [withoutDeadline]
 */
export function issuesWithDuePeriods(reported, withoutDeadline = 0) {
  return reported - withoutDeadline;
}
