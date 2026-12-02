import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkShell,
  extractResources,
  inspectShell,
  parseArgs,
} from "./check-web-shell.mjs";

const url = "https://app.example/";

const html = `<!doctype html>
<html>
  <head>
    <link rel="icon" href="/favicon.ico" />
    <link rel="manifest" href="/manifest.webmanifest" />
    <!-- <script src="/assets/removed.js"></script> -->
    <script>window.inline = true;</script>
    <script type="module" crossorigin src="/assets/index-AAA.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/router-BBB.js">
    <link rel="stylesheet" crossorigin href='/assets/app-CCC.css'>
    <script src="https://cdn.example/other.js"></script>
  </head>
  <body><app-root></app-root><script src=/config.js></script></body>
</html>`;

const good = {
  "/": ["text/html; charset=utf-8", html],
  "/manifest.webmanifest": ["application/manifest+json", "{}"],
  "/assets/index-AAA.js": ["text/javascript", "import './router-BBB.js'"],
  "/assets/router-BBB.js": ["application/javascript", "export {}"],
  "/assets/app-CCC.css": ["text/css", "body{}"],
  "/config.js": ["text/javascript", "window.CONFIG = {}"],
  "/sw.js": ["text/javascript", "self.skipWaiting()"],
};

/** A site that answers from a table; unknown paths get the given fallback. */
function site(files, fallback = [404, "text/plain", "not found"]) {
  const requested = [];
  const fetchImpl = async (target) => {
    const path = new URL(target).pathname;
    requested.push(path);
    const [status, type, body] = files[path] ? [200, ...files[path]] : fallback;
    return {
      status,
      headers: { get: () => type },
      text: async () => body,
    };
  };
  return { fetchImpl, requested };
}

test("finds the same-origin files a page needs and ignores the rest", () => {
  assert.deepEqual(extractResources(html, url), [
    { url: "https://app.example/manifest.webmanifest", kind: "manifest" },
    { url: "https://app.example/assets/index-AAA.js", kind: "script" },
    { url: "https://app.example/assets/router-BBB.js", kind: "script" },
    { url: "https://app.example/assets/app-CCC.css", kind: "style" },
    { url: "https://app.example/config.js", kind: "script" },
  ]);
});

test("ignores tags inside comments, however the comment is written", () => {
  const scripts = (html) =>
    extractResources(html, url).map(
      ({ url: found }) => new URL(found).pathname,
    );
  // Nested openers: stripping comments once would leave a live-looking tag.
  assert.deepEqual(
    scripts('<!-<!-- x -->- <script src="/a.js"></script> -->'),
    ["/a.js"],
  );
  assert.deepEqual(
    scripts('<!-- <!-- --> <script src="/b.js"></script> <!-- -->'),
    ["/b.js"],
  );
  assert.deepEqual(scripts('<!-- <script src="/c.js"></script> -->'), []);
  // An unclosed comment hides everything after it, as in a browser.
  assert.deepEqual(
    scripts('<script src="/d.js"></script><!-- <script src="/e.js"></script>'),
    ["/d.js"],
  );
});

test("passes a complete page and fetches every file", async () => {
  const { fetchImpl, requested } = site(good);
  const problems = await inspectShell({
    url,
    expectedHtml: html,
    requireScripts: ["/sw.js"],
    fetchImpl,
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(requested.sort(), Object.keys(good).sort());
});

test("fails when a script is missing", async () => {
  const { "/assets/router-BBB.js": _gone, ...files } = good;
  const problems = await inspectShell({ url, ...site(files) });
  assert.deepEqual(problems, [
    "https://app.example/assets/router-BBB.js: expected 200, got 404",
  ]);
});

test("fails when a missing script is answered with the page", async () => {
  const { "/assets/index-AAA.js": _gone, ...files } = good;
  const problems = await inspectShell({
    url,
    ...site(files, [200, "text/html", html]),
  });
  assert.deepEqual(problems, [
    'https://app.example/assets/index-AAA.js: expected a script, got "text/html"',
  ]);
});

test("fails when a required script outside the page is missing", async () => {
  const { "/sw.js": _gone, ...files } = good;
  const problems = await inspectShell({
    url,
    requireScripts: ["/sw.js"],
    ...site(files),
  });
  assert.deepEqual(problems, [
    "https://app.example/sw.js: expected 200, got 404",
  ]);
});

test("fails when the served page is an older build", async () => {
  const built = html.replace("index-AAA", "index-NEW");
  const problems = await inspectShell({
    url,
    expectedHtml: built,
    ...site(good),
  });
  assert.deepEqual(problems, [
    "https://app.example/: the served page is not the one just built; not referenced: /assets/index-NEW.js; unexpected: /assets/index-AAA.js",
  ]);
});

test("fails on a page with no script, a non-HTML page, and a network error", async () => {
  assert.deepEqual(
    await inspectShell({
      url,
      ...site({ "/": ["text/html", "<html><body>Maintenance</body></html>"] }),
    }),
    ["https://app.example/: the page references no script"],
  );
  assert.deepEqual(
    await inspectShell({ url, ...site({ "/": ["application/json", "{}"] }) }),
    ['https://app.example/: expected an HTML page, got "application/json"'],
  );
  assert.deepEqual(
    await inspectShell({
      url,
      fetchImpl: async () => {
        throw new Error("connect refused");
      },
    }),
    ["https://app.example/: expected 200, got Error: connect refused"],
  );
});

test("gives up on a response that stalls, in the headers or the body", async () => {
  const untilAborted = (signal) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
  // Headers never arrive.
  assert.deepEqual(
    await inspectShell({
      url,
      timeoutMs: 20,
      fetchImpl: (_target, { signal }) => untilAborted(signal),
    }),
    ["https://app.example/: expected 200, got no answer within 20 ms"],
  );
  // Headers arrive, the body never finishes.
  const { fetchImpl } = site(good);
  assert.deepEqual(
    await inspectShell({
      url,
      timeoutMs: 20,
      fetchImpl: async (target, options) => {
        const response = await fetchImpl(target);
        return new URL(target).pathname === "/config.js"
          ? { ...response, text: () => untilAborted(options.signal) }
          : response;
      },
    }),
    ["https://app.example/config.js: expected 200, got no answer within 20 ms"],
  );
});

test("retries until the edge serves the new build, then stops", async () => {
  const built = html.replace("index-AAA", "index-NEW");
  const next = {
    ...good,
    "/": ["text/html", built],
    "/assets/index-NEW.js": ["text/javascript", "export {}"],
  };
  let pageLoads = 0;
  const stale = site(good).fetchImpl;
  const fresh = site(next).fetchImpl;
  const waits = [];
  const result = await checkShell({
    url,
    expectedHtml: built,
    attempts: 5,
    delayMs: 250,
    sleep: async (ms) => waits.push(ms),
    fetchImpl: async (target) => {
      if (new URL(target).pathname === "/") pageLoads += 1;
      return (pageLoads < 3 ? stale : fresh)(target);
    },
  });
  assert.deepEqual(result, { ok: true, problems: [], attempts: 3 });
  assert.deepEqual(waits, [250, 250]);
});

test("gives up after the last attempt and reports what is wrong", async () => {
  const waits = [];
  const result = await checkShell({
    url,
    attempts: 2,
    sleep: async (ms) => waits.push(ms),
    ...site({}),
  });
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 2);
  assert.deepEqual(result.problems, [
    "https://app.example/: expected 200, got 404",
  ]);
  assert.equal(waits.length, 1);
});

test("parses arguments and rejects bad ones", () => {
  assert.deepEqual(
    parseArgs([
      "--url",
      url,
      "--expect-index",
      "frontend/dist/index.html",
      "--require-script",
      "/sw.js",
      "--attempts",
      "3",
      "--delay-ms",
      "0",
    ]),
    {
      url,
      expectIndex: "frontend/dist/index.html",
      requireScripts: ["/sw.js"],
      attempts: 3,
      delayMs: 0,
    },
  );
  for (const bad of [
    [],
    ["--url"],
    ["--url", "app.example"],
    ["--url", url, "--attempts", "0"],
    ["--url", url, "--unknown", "x"],
  ])
    assert.throws(() => parseArgs(bad), /Usage:/);
});
