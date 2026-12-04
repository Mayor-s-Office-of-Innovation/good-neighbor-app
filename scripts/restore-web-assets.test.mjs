import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseAsOf,
  planRestore,
  restoreOrder,
  restoreWebAssets,
} from "./restore-web-assets.mjs";

const now = new Date("2026-12-01T20:00:00Z");
const good = "2026-11-30T10:00:00+00:00"; // last good deploy
const bad = "2026-12-01T18:00:00+00:00"; // bad deploy
const asOf = "2026-12-01T12:00:00Z"; // between them

const version = (Key, VersionId, LastModified, IsLatest = false) => ({
  Key,
  VersionId,
  LastModified,
  IsLatest,
});

const rootListing = {
  Versions: [
    version("index.html", "index-bad", bad, true),
    version("index.html", "index-good", good),
    version("index.html", "index-older", "2026-11-20T10:00:00+00:00"),
    version("sw.js", "sw-bad", bad, true),
    version("sw.js", "sw-good", good),
    version("manifest.webmanifest", "manifest-good", good, true),
    version("new-in-bad-release.txt", "new-1", bad, true),
    version("was-deleted.txt", "gone-old", "2026-11-10T10:00:00+00:00"),
  ],
  DeleteMarkers: [
    version("was-deleted.txt", "gone-marker", "2026-11-15T10:00:00+00:00"),
    version("was-deleted.txt", "gone-again", bad, true),
  ],
  CommonPrefixes: [{ Prefix: "assets/" }, { Prefix: "icons/" }],
};
const iconsListing = {
  Versions: [
    version("icons/app icon.png", "icon-bad", bad, true),
    version("icons/app icon.png", "icon-good", good),
  ],
};

function fakeAws(calls) {
  return (args) => {
    calls.push(args);
    if (args[1] === "list-object-versions") {
      if (args.includes("--delimiter")) return rootListing;
      const prefix = args[args.indexOf("--prefix") + 1];
      assert.equal(prefix, "icons/", "assets/ must never be listed");
      return iconsListing;
    }
    return {};
  };
}

test("picks the version that was live at the chosen time", () => {
  const plan = planRestore(rootListing, new Date(asOf));
  const byKey = Object.fromEntries(plan.map((item) => [item.key, item]));
  assert.equal(byKey["index.html"].action, "restore");
  assert.equal(byKey["index.html"].versionId, "index-good");
  assert.equal(byKey["sw.js"].versionId, "sw-good");
  assert.equal(byKey["manifest.webmanifest"].action, "unchanged");
  assert.equal(byKey["new-in-bad-release.txt"].action, "newer");
  assert.equal(byKey["was-deleted.txt"].action, "absent");
});

test("never plans hashed assets", () => {
  const plan = planRestore(
    {
      Versions: [
        version("assets/app-abc123.js", "a2", bad, true),
        version("assets/app-abc123.js", "a1", good),
      ],
    },
    new Date(asOf),
  );
  assert.deepEqual(plan, []);
});

test("restores entry HTML after every other file", () => {
  const order = restoreOrder(planRestore(rootListing, new Date(asOf)));
  assert.deepEqual(
    order.map((item) => item.key),
    ["sw.js", "index.html"],
  );
});

test("a dry run lists but copies nothing", () => {
  const calls = [];
  const lines = [];
  const result = restoreWebAssets(
    ["--bucket", "test-bucket", "--as-of", asOf],
    fakeAws(calls),
    now,
    (line) => lines.push(line),
  );
  assert.equal(result.applied, false);
  assert.ok(calls.every((args) => args[1] === "list-object-versions"));
  assert.match(lines[0], /3 to restore/);
  assert.match(lines.at(-1), /Dry run/);
});

test("apply copies each old version onto its key, HTML last", () => {
  const calls = [];
  const result = restoreWebAssets(
    ["--bucket", "test-bucket", "--as-of", asOf, "--apply"],
    fakeAws(calls),
    now,
    () => {},
  );
  assert.equal(result.restored, 3);
  const copies = calls.filter((args) => args[1] === "copy-object");
  const sources = copies.map((args) => args[args.indexOf("--copy-source") + 1]);
  assert.deepEqual(sources, [
    "test-bucket/icons/app%20icon.png?versionId=icon-good",
    "test-bucket/sw.js?versionId=sw-good",
    "test-bucket/index.html?versionId=index-good",
  ]);
  for (const args of copies) {
    assert.equal(args[args.indexOf("--metadata-directive") + 1], "COPY");
  }
});

test("stops before any change when index.html has no version at that time", () => {
  const calls = [];
  assert.throws(
    () =>
      restoreWebAssets(
        [
          "--bucket",
          "test-bucket",
          "--as-of",
          "2026-11-01T00:00:00Z",
          "--apply",
        ],
        fakeAws(calls),
        now,
        () => {},
      ),
    /no index\.html version/,
  );
  assert.ok(calls.every((args) => args[1] !== "copy-object"));
});

test("rejects times that are unzoned, in the future, or past retention", () => {
  assert.throws(() => parseAsOf("2026-12-01T12:00:00", now), /zone/);
  assert.throws(() => parseAsOf("yesterday", now), /zone/);
  assert.throws(() => parseAsOf("2026-12-02T00:00:00Z", now), /past/);
  assert.throws(() => parseAsOf("2026-08-01T00:00:00Z", now), /90 days/);
  assert.equal(
    parseAsOf("2026-12-01T04:00:00-08:00", now).toISOString(),
    "2026-12-01T12:00:00.000Z",
  );
});

test("rejects unknown or repeated arguments", () => {
  const run = (argv) => () => restoreWebAssets(argv, fakeAws([]), now);
  assert.throws(run(["--as-of", asOf]), /Usage/);
  assert.throws(
    run(["--bucket", "test-bucket", "--as-of", asOf, "--force"]),
    /Usage/,
  );
  assert.throws(
    run(["--bucket", "a", "--bucket", "test-bucket", "--as-of", asOf]),
    /Usage/,
  );
  assert.throws(run(["--bucket", "Bad_Bucket", "--as-of", asOf]), /Usage/);
});
