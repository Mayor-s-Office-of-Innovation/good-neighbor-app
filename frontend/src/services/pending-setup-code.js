// The setup code from an invitation link, held in memory only. Setup strips the
// code from the address bar right away (so it doesn't sit in history), but the
// "Open in browser" handoff from an in-app webview still has to carry it to the
// real browser (services/browser-escape.js). Cleared once the code is validated.

let pending = "";

/** @param {string} code the raw code read from the URL */
export function rememberSetupCode(code) {
  pending = String(code || "").trim();
}

/** @returns {string} the remembered code, or "" */
export function pendingSetupCode() {
  return pending;
}

export function forgetSetupCode() {
  pending = "";
}

export function stripCodeFromUrl() {
  try {
    const url = new URL(location.href);
    const fragment = new URLSearchParams(url.hash.slice(1));
    if (url.searchParams.has("code") || fragment.has("code")) {
      url.searchParams.delete("code");
      if (fragment.has("code")) {
        fragment.delete("code");
        url.hash = fragment.toString();
      }
      history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
  } catch {
    /* no-op */
  }
}
