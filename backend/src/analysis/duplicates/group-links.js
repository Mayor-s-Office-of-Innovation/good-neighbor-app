/**
 * Resolve one task's component from a single site's saved links and overrides.
 * @template {{taskId: string, originalTaskId: string}} Link
 * @param {string} taskId
 * @param {Link[]} savedLinks
 * @param {{taskId: string}[]} overrides
 * @returns {{rootTaskId: string, memberLinks: Link[], taskIds: string[]}}
 */
export function resolveGroupLinks(taskId, savedLinks, overrides) {
  const separated = new Set(overrides.map((row) => row.taskId));
  /** @type {Map<string, string>} */
  const bySource = new Map();
  /** @type {Map<string, Link[]>} */
  const incoming = new Map();
  for (const link of savedLinks) {
    if (separated.has(link.taskId)) continue;
    const parent = String(link.originalTaskId);
    bySource.set(String(link.taskId), parent);
    const rows = incoming.get(parent) ?? [];
    rows.push(link);
    incoming.set(parent, rows);
  }

  // Only a cycle on the selected path can block opening or deleting this card.
  let rootTaskId = taskId;
  const seen = new Set();
  for (;;) {
    const parent = bySource.get(rootTaskId);
    if (parent === undefined) break;
    if (seen.has(rootTaskId))
      throw Object.assign(new Error("Issue group contains a cycle"), {
        statusCode: 409,
      });
    seen.add(rootTaskId);
    rootTaskId = parent;
  }

  const members = new Set([rootTaskId]);
  const memberLinks = [];
  for (const parent of members) {
    for (const link of incoming.get(parent) ?? []) {
      const id = String(link.taskId);
      if (members.has(id)) continue;
      members.add(id);
      memberLinks.push(link);
    }
  }
  return { rootTaskId, memberLinks, taskIds: [...members] };
}
