import {
  ANALYTICS_ROUTE,
  INSIGHTS_ROUTES,
} from "./pages/insights/insights-routes.js";

const ROUTES = [
  ["training", /^\/training(?:\/([0-9a-f-]+))?\/?$/i],
  ["policies", /^\/policies\/?$/],
  ...INSIGHTS_ROUTES,
  ANALYTICS_ROUTE,
  [
    "system-status",
    /^\/system-status(?:\/(network|analysis|submissions|checks|issues|actions|deletions|duplicates|recovery))?\/?$/,
  ],
  ["provider-manager", /^\/provider-managers\/([^/]+)\/([^/]+)\/?$/],
  ["provider-managers", /^\/provider-managers\/?$/],
  ["notifications", /^\/notifications\/?$/],
  ["profile", /^\/profile\/?$/],
  ["administrator-new", /^\/administrators\/new\/?$/],
  ["administrators", /^\/administrators\/?$/],
  ["manager-new", /^\/managers\/new\/?$/],
  ["manager", /^\/managers\/([^/]+)\/?$/],
  ["managers", /^\/managers\/?$/],
  ["site-new", /^\/sites\/new\/?$/],
  ["site-import", /^\/sites\/import\/?$/],
  ["site", /^\/sites\/([^/]+)\/?$/],
  ["sites", /^\/sites\/?$/],
  ["program-new", /^\/programs\/new\/?$/],
  ["program", /^\/programs\/([^/]+)\/?$/],
  ["programs", /^\/programs\/?$/],
  ["provider-new", /^\/providers\/new\/?$/],
  ["provider", /^\/providers\/([^/]+)\/?$/],
  ["providers", /^\/providers\/?$/],
];

export function currentRoute() {
  return matchRoute(window.location.pathname);
}

/** @param {string} path a pathname, without its query */
export function matchRoute(path) {
  for (const [name, pattern] of ROUTES) {
    const match = pattern.exec(path);
    if (match) {
      let id = match[1] || "";
      if (name === "site") {
        try {
          id = decodeURIComponent(id);
        } catch {
          /* Keep malformed links on their original record path. */
        }
      }
      return {
        name,
        id,
        ...(match[2] ? { membershipId: match[2] } : {}),
      };
    }
  }
  return { name: "sites", id: "" };
}

export function navigate(path, { replace = false, state = {} } = {}) {
  if (replace) window.history.replaceState(state, "", path);
  else window.history.pushState(state, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function directoryPath(kind, search = "") {
  const params = new URLSearchParams();
  if (search.trim()) params.set("q", search.trim());
  const query = params.toString();
  return `/${kind}${query ? `?${query}` : ""}`;
}
