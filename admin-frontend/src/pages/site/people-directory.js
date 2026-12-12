/** Preserve legacy URLs as aliases; assignments are independent of affiliation. */
export function peopleDirectory(
  people,
  memberships,
  programs,
  providers,
  legacy = [],
) {
  const linkedPeople = new Set(
    legacy.map((row) => row.personId).filter(Boolean),
  );
  const canonical = people
    .filter(
      (person) =>
        person.siteManager ||
        linkedPeople.has(person.personId) ||
        memberships.some((m) => m.personId === person.personId),
    )
    .map((person) =>
      personDirectoryRow(person, memberships, programs, providers),
    );
  const activePeople = new Set(people.map((person) => person.personId));
  const known = new Set(canonical.flatMap((p) => p.legacyUserIds));
  const byPersonId = new Map(
    canonical.map((person) => [person.personId, person]),
  );
  const remaining = [];
  for (const row of legacy) {
    const person = byPersonId.get(row.personId);
    if (person) {
      if (row.userId && !person.legacyUserIds.includes(row.userId))
        person.legacyUserIds.push(row.userId);
      for (const assigned of row.assignedSites || []) {
        const linked = assigned.personId
          ? assigned.personId === person.personId
          : assigned.userId && assigned.userId === row.userId;
        if (
          linked &&
          !person.assignedSites.some((site) => site.siteId === assigned.siteId)
        )
          person.assignedSites.push(assigned);
      }
    } else if (
      !known.has(row.userId) &&
      (!row.personId || activePeople.has(row.personId))
    ) {
      remaining.push(row);
    }
  }
  return [...canonical, ...remaining].sort((a, b) =>
    `${a.firstName} ${a.lastName}`.localeCompare(
      `${b.firstName} ${b.lastName}`,
    ),
  );
}

export function personDirectoryRow(person, memberships, programs, providers) {
  const sources = person.sources || [];
  const userIds = sources
    .filter((s) => s.sk.startsWith("USER#"))
    .map((s) => s.sk.slice(5));
  return {
    ...person,
    userId: person.personId,
    legacyUserIds: userIds,
    programId: person.primaryProgramId || "",
    providerId: person.primaryProviderId || "",
    programName:
      programs.find((p) => p.programId === person.primaryProgramId)?.name || "",
    providerName:
      providers.find((p) => p.providerId === person.primaryProviderId)?.name ||
      "",
    assignedSites: memberships.filter((m) =>
      m.personId ? m.personId === person.personId : userIds.includes(m.userId),
    ),
  };
}
