import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/*
  Shell-boot check: after a deploy or a frontend rollback, confirm the page a
  browser would load is complete.

  /health proves the API answers. It says nothing about the page: a deploy can
  leave a healthy API behind an index.html whose scripts are missing, or
  answered with an HTML page instead of JavaScript, and every user then sees a
  blank screen. This fetches the page, then every script, stylesheet and
  manifest it references, and fails unless each one is served with the right
  type.

  With --expect-index it also requires the served page to reference the same
  files as the given page (the one just built, or the one a rollback just
  restored), which proves that release (not a cached older one) is what
  viewers get.

  It does not run the page's JavaScript, so it cannot catch a script that
  loads and then throws. Node built-ins only: no install step can block it.
*/

const USAGE =
  "Usage: node scripts/check-web-shell.mjs --url <https://host/> [--expect-index <path to built index.html>] [--require-script </path.js> ...] [--attempts <n>] [--delay-ms <n>]";

const JAVASCRIPT = /^(text|application)\/(x-)?javascript\b/i;
const KINDS = {
  script: { label: "script", accepts: (type) => JAVASCRIPT.test(type) },
  style: { label: "stylesheet", accepts: (type) => /^text\/css\b/i.test(type) },
  // A manifest's type varies by server; the failure worth catching is the
  // page itself coming back in its place.
  manifest: {
    label: "manifest",
    accepts: (type) => type !== "" && !/^text\/html\b/i.test(type),
  },
};

function attribute(tag, name) {
  const match = new RegExp(
    `\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    "i",
  ).exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

/**
 * Same-origin files the page needs in order to start.
 * @param {string} html
 * @param {string} pageUrl
 * @returns {{ url: string, kind: keyof typeof KINDS }[]}
 */
export function extractResources(html, pageUrl) {
  const origin = new URL(pageUrl).origin;
  const found = new Map();
  const add = (reference, kind) => {
    if (!reference) return;
    let url;
    try {
      url = new URL(reference, pageUrl);
    } catch {
      return;
    }
    if (url.origin !== origin) return;
    url.hash = "";
    if (!found.has(url.href)) found.set(url.href, { url: url.href, kind });
  };
  // One pass over the page: a comment is matched whole and skipped, so a tag
  // inside it is never seen. An unclosed comment runs to the end, as it does
  // in a browser. Nothing is stripped and re-read, which is what lets a
  // crafted page hide a tag from a strip-then-scan approach.
  const tokens = /<!--[\s\S]*?(?:-->|$)|<(script|link)\b[^>]*>/gi;
  for (const [tag, name] of html.matchAll(tokens)) {
    if (!name) continue;
    if (name.toLowerCase() === "script") {
      add(attribute(tag, "src"), "script");
      continue;
    }
    const rel = (attribute(tag, "rel") || "").toLowerCase().split(/\s+/);
    if (rel.includes("stylesheet")) add(attribute(tag, "href"), "style");
    else if (rel.includes("modulepreload"))
      add(attribute(tag, "href"), "script");
    else if (rel.includes("manifest")) add(attribute(tag, "href"), "manifest");
  }
  return [...found.values()];
}

const paths = (resources) =>
  resources.map(({ url }) => new URL(url).pathname).sort();

/**
 * One pass over the page and its files.
 * @returns {Promise<string[]>} problems found; empty when the shell is whole
 */
export async function inspectShell({
  url,
  expectedHtml,
  requireScripts = [],
  timeoutMs = 15_000,
  fetchImpl = fetch,
}) {
  const get = async (target) => {
    try {
      // One deadline for the headers and the body. Without it a response
      // that stalls would hold the deploy lock for as long as it liked; the
      // attempt count only bounds retries.
      const response = await fetchImpl(target, {
        headers: { "cache-control": "no-cache" },
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return {
        status: response.status,
        type: response.headers.get("content-type") || "",
        body: await response.text(),
      };
    } catch (error) {
      const timedOut =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError");
      return {
        status: 0,
        type: "",
        body: "",
        error: timedOut ? `no answer within ${timeoutMs} ms` : String(error),
      };
    }
  };

  const page = await get(url);
  if (page.status !== 200)
    return [`${url}: expected 200, got ${page.error || page.status}`];
  if (!/^text\/html\b/i.test(page.type))
    return [`${url}: expected an HTML page, got "${page.type}"`];

  const resources = extractResources(page.body, url);
  const problems = [];
  if (!resources.some(({ kind }) => kind === "script"))
    problems.push(`${url}: the page references no script`);

  if (expectedHtml !== undefined) {
    const expected = paths(extractResources(expectedHtml, url));
    const served = paths(resources);
    if (expected.join("\n") !== served.join("\n")) {
      const missing = expected.filter((path) => !served.includes(path));
      const extra = served.filter((path) => !expected.includes(path));
      problems.push(
        `${url}: the served page is not the expected one` +
          (missing.length ? `; not referenced: ${missing.join(", ")}` : "") +
          (extra.length ? `; unexpected: ${extra.join(", ")}` : ""),
      );
    }
  }

  const targets = [
    ...resources,
    ...requireScripts.map((path) => ({
      url: new URL(path, url).href,
      kind: /** @type {const} */ ("script"),
    })),
  ];
  const results = await Promise.all(
    targets.map(async (target) => ({ target, got: await get(target.url) })),
  );
  for (const { target, got } of results) {
    const { label, accepts } = KINDS[target.kind];
    if (got.status !== 200)
      problems.push(
        `${target.url}: expected 200, got ${got.error || got.status}`,
      );
    else if (!accepts(got.type))
      problems.push(
        `${target.url}: expected a ${label}, got "${got.type || "no content type"}"`,
      );
    else if (got.body.length === 0) problems.push(`${target.url}: empty file`);
  }
  return problems;
}

/**
 * Retry while the edge catches up with a publish or an invalidation.
 * @returns {Promise<{ ok: boolean, problems: string[], attempts: number }>}
 */
export async function checkShell({
  attempts = 12,
  delayMs = 10_000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ...options
}) {
  let problems = [];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    problems = await inspectShell(options);
    if (problems.length === 0) return { ok: true, problems, attempts: attempt };
    if (attempt < attempts) await sleep(delayMs);
  }
  return { ok: false, problems, attempts };
}

export function parseArgs(argv) {
  const options = { requireScripts: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value === undefined) throw new Error(USAGE);
    index += 1;
    if (flag === "--url") options.url = value;
    else if (flag === "--expect-index") options.expectIndex = value;
    else if (flag === "--require-script") options.requireScripts.push(value);
    else if (flag === "--attempts" || flag === "--delay-ms") {
      const number = Number(value);
      if (!Number.isInteger(number) || number < (flag === "--attempts" ? 1 : 0))
        throw new Error(USAGE);
      options[flag === "--attempts" ? "attempts" : "delayMs"] = number;
    } else throw new Error(USAGE);
  }
  if (!options.url || !/^https?:\/\//.test(options.url)) throw new Error(USAGE);
  return options;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const { expectIndex, ...options } = parseArgs(process.argv.slice(2));
    const result = await checkShell({
      ...options,
      expectedHtml:
        expectIndex === undefined
          ? undefined
          : readFileSync(expectIndex, "utf8"),
    });
    if (result.ok) {
      console.log(
        `${options.url}: page and every file it references are served correctly (attempt ${result.attempts}).`,
      );
    } else {
      console.error(
        `${options.url}: the page is not complete after ${result.attempts} attempts:`,
      );
      for (const problem of result.problems) console.error(`  ${problem}`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  }
}
