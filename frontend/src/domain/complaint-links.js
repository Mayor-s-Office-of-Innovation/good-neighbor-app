// Complaint → issue links. The backend has no link field yet, so the chosen
// taskId per complaint lives in localStorage; swap these two accessors for
// the API once the field and set/unset endpoints exist.
const STORE_KEY = "gn.complaintLinks";

function readAll() {
  try {
    const parsed = JSON.parse(
      globalThis.localStorage?.getItem(STORE_KEY) || "{}",
    );
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** @param {string} complaintId @returns {string} linked taskId or "" */
export function getLinkedTaskId(complaintId) {
  return String(readAll()[complaintId] || "");
}

/** @param {string} complaintId @param {string} taskId Empty unlinks. */
export function setLinkedTaskId(complaintId, taskId) {
  try {
    const all = readAll();
    if (taskId) all[complaintId] = taskId;
    else delete all[complaintId];
    globalThis.localStorage?.setItem(STORE_KEY, JSON.stringify(all));
  } catch {
    // Private windows may refuse storage; the link then lasts the page view.
  }
}

const STOP = new Set([
  "a",
  "an",
  "and",
  "are",
  "at",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "near",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

/** @param {string} text @returns {Set<string>} */
function tokens(text) {
  return new Set(
    String(text || "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length > 2 && !STOP.has(word)),
  );
}

const DAY = 86400000;

/**
 * Issues worth offering for a complaint: same theme (word overlap between the
 * complaint's text and the issue's title/category) or close in time. Theme
 * matches rank first, then nearness in time. A complaint whose window has
 * passed simply stops matching — that collapse is deliberate, not a bug.
 * @param {{label?: string, detail?: string, createdAt?: string}} complaint
 * @param {Array<Record<string, any>>} tasks
 * @param {{titleFor?: (task: Record<string, any>) => string, windowDays?: number, limit?: number}} [options]
 * @returns {Array<Record<string, any>>}
 */
export function rankRelatedTasks(complaint, tasks, options = {}) {
  const {
    titleFor = (task) => String(task.title || ""),
    windowDays = 60,
    limit = Infinity,
  } = options;
  const complaintWords = tokens(
    `${complaint?.label || ""} ${complaint?.detail || ""}`,
  );
  const loggedAt = Date.parse(complaint?.createdAt || "");
  const scored = [];
  for (const task of tasks) {
    const taskWords = tokens(
      `${titleFor(task)} ${task.category || ""} ${task.canonicalCategory || ""}`,
    );
    let overlap = 0;
    for (const word of taskWords) if (complaintWords.has(word)) overlap += 1;
    const taskAt = Date.parse(task.updatedAt || task.createdAt || "");
    const distance =
      Number.isFinite(loggedAt) && Number.isFinite(taskAt)
        ? Math.abs(loggedAt - taskAt) / DAY
        : Infinity;
    if (overlap === 0 && distance > windowDays) continue;
    scored.push({ task, overlap, distance });
  }
  scored.sort((a, b) => b.overlap - a.overlap || a.distance - b.distance);
  // On a busy site the date window alone matches everything; the cap keeps
  // "related" meaning related, with search behind it for the rest.
  return scored.slice(0, limit).map((entry) => entry.task);
}
