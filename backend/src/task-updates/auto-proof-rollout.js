// Only an explicit global opt-in or an exact site ID can start new work.
function autoProofSites() {
  return (process.env.AUTO_PROOF_SITE_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => /^[a-zA-Z0-9_-]{1,256}$/.test(id));
}

export function autoProofConfigured() {
  return (
    process.env.AUTO_PROOF_ENABLED === "true" || autoProofSites().length > 0
  );
}

/** @param {string} siteId */
export function autoProofEnabled(siteId) {
  return (
    typeof siteId === "string" &&
    /^[a-zA-Z0-9_-]{1,256}$/.test(siteId) &&
    (process.env.AUTO_PROOF_ENABLED === "true" ||
      autoProofSites().includes(siteId))
  );
}
