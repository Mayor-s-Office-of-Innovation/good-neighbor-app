import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/*
  Frontend rollback: put a web bucket's unhashed files back to the versions
  that were live at a chosen time.

  scripts/publish-web-assets.sh never deletes hashed files under assets/, so an
  older index.html still finds its JS and CSS. Everything else (index.html,
  sw.js, the manifest, icons, the admin config.js) is overwritten on each
  deploy, and the service worker's precache list has to match the page, so
  those files go back together as one set.

  Each restore is a copy of the old version onto the same key. That writes a
  new version, so a rollback can itself be undone by running this again with a
  time between the bad deploy and the rollback.

  Read-only unless --apply is given.
*/

// Matches noncurrent_version_expiration on the frontend buckets
// (infra/modules/app/main.tf). Older versions are gone, so a set from before
// this window would be silently incomplete.
export const RETENTION_DAYS = 90;
const HASHED_PREFIX = "assets/";
const USAGE =
  "Usage: node scripts/restore-web-assets.mjs --bucket <name> --as-of <UTC time, e.g. 2026-12-01T17:30:00Z> [--apply]";

function awsJson(args) {
  const text = execFileSync("aws", [...args, "--output", "json"], {
    encoding: "utf8",
    env: { ...process.env, AWS_PAGER: "" },
    maxBuffer: 256 * 1024 * 1024,
  });
  return text.trim() ? JSON.parse(text) : {};
}

export function parseAsOf(value, now = new Date()) {
  // Require an explicit zone: a bare local time would be read in the runner's
  // zone and could select the wrong release.
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(
      value,
    )
  ) {
    throw new Error(`--as-of must be a time with a zone. ${USAGE}`);
  }
  const asOf = new Date(value);
  if (Number.isNaN(asOf.getTime())) {
    throw new Error(`--as-of is not a valid time. ${USAGE}`);
  }
  if (asOf.getTime() >= now.getTime()) {
    throw new Error("--as-of must be in the past");
  }
  const ageDays = (now.getTime() - asOf.getTime()) / 86_400_000;
  if (ageDays > RETENTION_DAYS) {
    throw new Error(
      `--as-of is more than ${RETENTION_DAYS} days ago; the bucket no longer keeps versions that old`,
    );
  }
  return asOf;
}

/**
 * Decide, per key, which stored version was live at `asOf`.
 * @param {{ Versions?: any[], DeleteMarkers?: any[] }} listing
 * @param {Date} asOf
 */
export function planRestore(listing, asOf) {
  /** @type {Map<string, any[]>} */
  const byKey = new Map();
  const add = (entry, deleted) => {
    if (entry.Key.startsWith(HASHED_PREFIX)) return;
    const list = byKey.get(entry.Key) ?? [];
    list.push({
      versionId: entry.VersionId,
      time: Date.parse(entry.LastModified),
      latest: entry.IsLatest === true,
      deleted,
    });
    byKey.set(entry.Key, list);
  };
  for (const version of listing.Versions ?? []) add(version, false);
  for (const marker of listing.DeleteMarkers ?? []) add(marker, true);

  const plan = [];
  for (const key of [...byKey.keys()].sort()) {
    const entries = byKey
      .get(key)
      .sort((a, b) => b.time - a.time || Number(b.latest) - Number(a.latest));
    const target = entries.find((entry) => entry.time <= asOf.getTime());
    let action;
    if (!target)
      action = "newer"; // first published after as-of; left alone
    else if (target.deleted)
      action = "absent"; // did not exist then; left alone
    else if (target.latest) action = "unchanged";
    else action = "restore";
    plan.push({
      key,
      action,
      versionId: action === "restore" ? target.versionId : undefined,
      versionTime:
        target && !target.deleted
          ? new Date(target.time).toISOString()
          : undefined,
    });
  }
  return plan;
}

/** Non-HTML first, entry HTML last, as publish-web-assets.sh does. */
export function restoreOrder(plan) {
  const restores = plan.filter((item) => item.action === "restore");
  const isHtml = (item) => item.key.endsWith(".html");
  return [
    ...restores.filter((item) => !isHtml(item)),
    ...restores.filter(isHtml),
  ];
}

function copySource(bucket, key, versionId) {
  const path = key.split("/").map(encodeURIComponent).join("/");
  return `${bucket}/${path}?versionId=${encodeURIComponent(versionId)}`;
}

function listVersions(aws, bucket) {
  // List the bucket root and each folder except assets/ on its own, so years
  // of retained hashed files are never paged through.
  const root = aws([
    "s3api",
    "list-object-versions",
    "--bucket",
    bucket,
    "--delimiter",
    "/",
  ]);
  const listing = {
    Versions: [...(root.Versions ?? [])],
    DeleteMarkers: [...(root.DeleteMarkers ?? [])],
  };
  for (const { Prefix: prefix } of root.CommonPrefixes ?? []) {
    if (prefix === HASHED_PREFIX) continue;
    const page = aws([
      "s3api",
      "list-object-versions",
      "--bucket",
      bucket,
      "--prefix",
      prefix,
    ]);
    listing.Versions.push(...(page.Versions ?? []));
    listing.DeleteMarkers.push(...(page.DeleteMarkers ?? []));
  }
  return listing;
}

export function restoreWebAssets(
  argv,
  aws = awsJson,
  now = new Date(),
  log = console.log,
) {
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const bucket = value("--bucket");
  const allowed = new Set([
    "--bucket",
    bucket,
    "--as-of",
    value("--as-of"),
    "--apply",
  ]);
  if (
    !bucket ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
    argv.some((arg) => !allowed.has(arg)) ||
    ["--bucket", "--as-of"].some(
      (flag) => argv.filter((arg) => arg === flag).length !== 1,
    )
  ) {
    throw new Error(USAGE);
  }
  const asOf = parseAsOf(value("--as-of"), now);
  const apply = argv.includes("--apply");

  const plan = planRestore(listVersions(aws, bucket), asOf);
  const index = plan.find((item) => item.key === "index.html");
  if (!index || !["restore", "unchanged"].includes(index.action)) {
    throw new Error(
      `${bucket}: no index.html version exists at ${asOf.toISOString()}; nothing changed`,
    );
  }

  const restores = restoreOrder(plan);
  const count = (action) =>
    plan.filter((item) => item.action === action).length;
  log(
    `${bucket} as of ${asOf.toISOString()}: ${restores.length} to restore, ${count("unchanged")} already current, ${count("newer")} newer files left in place, ${count("absent")} deleted then and left alone`,
  );
  for (const item of plan) {
    if (item.action === "unchanged") continue;
    log(
      `  ${item.action.padEnd(7)} ${item.key}${item.versionTime ? ` (version from ${item.versionTime})` : ""}`,
    );
  }
  if (!apply) {
    log("Dry run: nothing changed. Pass --apply to restore.");
    return { bucket, applied: false, restored: 0, plan };
  }

  let restored = 0;
  for (const item of restores) {
    // COPY keeps the old version's content type and cache-control; the
    // bucket's default encryption applies to the new version.
    aws([
      "s3api",
      "copy-object",
      "--bucket",
      bucket,
      "--key",
      item.key,
      "--copy-source",
      copySource(bucket, item.key, item.versionId),
      "--metadata-directive",
      "COPY",
    ]);
    restored += 1;
  }
  log(`${bucket}: restored ${restored} files.`);
  return { bucket, applied: true, restored, plan };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    restoreWebAssets(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
