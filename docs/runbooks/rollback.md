# Rollback: taking a release back out

Use this page to return production to how it was before a bad release. There
are two rollbacks. One puts back the web pages only and takes minutes. The
other redeploys an older release in full and carries real risk.

## When to use this

- A release broke the app and a fix will take longer than users can wait.
- You do not yet know the cause, users are blocked, and a release went out
  shortly before the trouble began.

Choose the smaller rollback whenever it is enough:

| The fault is in                              | Use                                        |
| -------------------------------------------- | ------------------------------------------ |
| The field app or admin site pages            | Frontend rollback (below)                  |
| The API, a worker, or infrastructure         | Full rollback (below), or fix forward      |
| Data already written wrongly                 | [Database restore](database-restore.md); a rollback does not undo writes |

If the fault is small and understood, a new release with the fix is often safer
than a full rollback.

## How you would know

- The "Smoke test app shell" or "Smoke test admin shell" step failed in the
  deploy run.
- `app-cloudfront-5xx`, `admin-cloudfront-5xx`, `api-5xx`, `app-health-check`
  or `admin-health-check` went into alarm soon after a release.
- Users report a blank or broken screen after a release.

## First five minutes

1. Find the bad release. In GitHub Actions, open the "Deploy prod" runs. Note
   when the bad run **started** and when the last good run **finished**.
2. Check that no deploy is running now. A rollback and a deploy share a lock, so one waits for the other. Know what you are waiting on.
3. Decide which rollback you need from the table above.

## Steps

### Frontend rollback

This restores the pages that were live at a time you choose. It covers both the field app and the admin site. It does not touch the API, the database or Terraform.

How it works: each deploy overwrites a small set of files (`index.html`,
`sw.js`, the manifest, icons, and the admin `config.js`). The buckets keep old
versions of them for 90 days. Script and style files under `assets/` have a hash in their name. A deploy never deletes them, so an older page still finds its files. The workflow puts the small set back as one group. It has to, because the service worker's file list must match the page.

1. In GitHub Actions, open **Roll back frontend** and choose **Run workflow**.
2. Under "Use workflow from", pick a ref that contains this workflow. The
   production Environment only accepts refs its rules allow, such as release
   tags. Use the newest release tag, not the old one you are restoring: an old
   tag may not contain the workflow at all.
3. Set **environment** to `prod`.
4. Set **as_of** to a UTC time, for example `2026-12-01T17:30:00Z`. Pick a time after the last good deploy finished and before the bad one started.
5. Leave **apply** off and run it. Approve the run when asked.
6. Read the "Plan (no changes)" step. It lists each file and the version it
   would restore. Check the dates make sense.
7. Run it again with **apply** on. It restores both buckets, clears the
   CloudFront cache, and checks that each page and its files are served.

A single person can start and approve a production run. The Environment asks for an approval. It does not stop the person who started the run from giving it.

**To undo a rollback**, run the workflow again with a time between the bad
deploy and the rollback. Every restore writes a new version, so nothing is lost.

**Before you apply, check on-device storage.** The field app keeps drafts and
unsent work in the phone's browser database. Its format has a version number,
`DB_VERSION` in `frontend/src/db.js`. If the bad release raised that number,
phones that opened it have already upgraded. The older pages cannot read the upgraded database. Compare the two releases:

```sh
git diff <last-good-tag> <bad-tag> -- frontend/src/db.js
```

If `DB_VERSION` changed, do not roll the frontend back. Fix forward instead.

### Full rollback

There is no separate rollback for the backend. Lambda functions are not
versioned, so going back means deploying an older release again. That run
applies the older release's Terraform, runs its deploy scripts, and publishes
its pages.

Understand these before you start:

- **It reverts infrastructure too.** Anything added to Terraform since the
  older release is removed. Read the diff between the two tags under `infra/`
  first. If it removes a table, bucket, queue or key, stop and fix forward.
- **The plan is applied in the same job.** The approval comes before the plan
  runs, so you cannot read the plan and then decide.
- **The deploy scripts run again from the older code.** Before it publishes pages, the run applies three scripts: the people migration, the assignment pointers and the duplicate setting. Whether an older release passes those
  checks against newer data has not been tested.
- **Newer work may be in flight.** The bad release may have changed how analysis or queue jobs are tracked. If so, jobs started by the newer code may not finish under the older code. See the rollout notes in [observability.md](observability.md).
- **It skips the release-order lock.** A release deploy waits its turn behind
  other releases. A manual run does not. Make sure no release is in progress.

Steps:

1. Diff the two releases: `git diff <last-good-tag> <bad-tag> --stat`, then
   read the changes under `infra/` and `backend/scripts/`.
2. In GitHub Actions, open **Deploy** and choose **Run workflow**.
3. Under "Use workflow from", pick the last good release tag.
4. Set **environment** to `prod`, run it, and approve it.
5. Watch the run to the end. The last steps are the smoke tests.

If the run fails partway, go to [Terraform failure](terraform-failure.md).

## Confirm it worked

- The workflow run is green, including the shell checks.
- In a private window, the app and the admin site load and you can sign in.
- On a phone that had the bad release open: close the app, reopen it with a
  good signal, and check it shows the older build.
- The alarms that fired are back to OK.

## What this does not fix

- **Data.** Records written by the bad release stay as they are.
- **Phones that are offline.** They keep the bad pages until they next open
  the app with a signal. See [Bad build recovery](bad-build-recovery.md).
- **Versions older than 90 days.** The buckets no longer have them. Use a full
  rollback to an older tag instead.
- **The cause.** The bad change is still on `main`. The next release will ship
  it again unless it is reverted or fixed first.

## Who to tell

- The team lead, before a full rollback.
- Program staff, so sites know to close and reopen the app.
- Whoever wrote the release, so the fix starts at once.

## Last drill

Not yet run. Planned drill in DEV: break the frontend on purpose, roll it back,
time it, then roll forward again. Also try deploying an older tag to DEV to
learn whether the deploy scripts pass.
