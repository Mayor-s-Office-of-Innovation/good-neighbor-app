# Terraform failure: a deploy stopped partway

Use this page when the deploy workflow fails in or after its Terraform steps.
Most of the time nothing is wrong with Terraform's records. The answer is to fix the cause and run the deploy again. Two rare cases need repair by hand.

## When to use this

The "Terraform apply" job in a deploy run failed or was cancelled.

First work out which case you are in:

| What happened                                                  | What is wrong                                           | Go to    |
| -------------------------------------------------------------- | ------------------------------------------------------- | -------- |
| A step failed with an error from AWS or from a deploy script   | Nothing in the state. Terraform saved what it finished  | Case 1   |
| The run was cancelled, or the runner died, during plan or apply | The state lock is still held, so every later run fails  | Case 2   |
| The state itself is wrong: a bad `state rm` or a bad import    | Terraform's record no longer matches what exists        | Case 3   |

Case 1 is by far the most common. Cases 2 and 3 are rare.

## How you would know

- The deploy run is red. GitHub emails the person who started it; nobody else
  is told. For a release, that is whoever published it.
- Case 2: later runs fail at "Plan" with `Error acquiring the state lock`.
- Case 3: a plan wants to create things that already exist, or to destroy
  things nobody asked to remove.

## First five minutes

1. Open the failed run and find the first red step.
2. Work out how far it got. The order inside the job is:
   Terraform apply → deploy scripts (people migration, assignment pointers,
   duplicate setting) → publish pages → clear the CloudFront cache → smoke tests.
3. If apply finished but the pages were not published, **the new backend is
   live behind the old pages.** This is expected to work: releases add to the
   API before the pages use it. Check the app still works, then carry on.
4. Check that no other deploy is running before you change anything.

## Steps

### Case 1: a step failed

1. Read the error.
   - An AWS error on one resource (a limit, a name clash, a missing
     permission): fix the cause. If the deploy role lacks a permission, ask the Department of Technology to add it. The two deployment permission runbooks in [the docs index](../README.md) show how.
   - A deploy script failed its check: see
     [people-migration.md](people-migration.md).
   - A smoke test failed: the release is live but unhealthy. See
     [Bad build recovery](bad-build-recovery.md) or [Rollback](rollback.md).
2. Run the deploy again. If the code is unchanged, use **Re-run failed jobs** on the same run. If it needed a fix, publish a new release.

Terraform picks up where it stopped. A second apply is safe.

### Case 2: the lock is stuck

Terraform records a lock in a DynamoDB table while it works. A run that dies
does not release it.

1. Confirm no deploy, rollback or plan is running. A lock held by a live run
   is doing its job.
2. In the failed run's log, find the `Lock Info` block and note its `ID` and
   `Path`.
3. Find the lock table and the item:

   |                | DEV                                                    | PROD                                             |
   | -------------- | ------------------------------------------------------ | ------------------------------------------------ |
   | State bucket   | `good-neighbor-app-terraform-state`                    | the Environment variable `TF_STATE_BUCKET`       |
   | State key      | `dev/terraform.tfstate`                                | `app/terraform.tfstate`                          |
   | Lock table     | `good-neighbor-app-terraform-locks`                    | the Environment variable `TF_LOCK_TABLE`         |
   | Lock item key  | `LockID` = `<bucket>/<key>`                            | `LockID` = `<bucket>/<key>`                      |

4. Delete that one item. Leave the item whose key ends in `-md5`; it is the
   state checksum, not a lock.

   ```sh
   aws dynamodb delete-item --region us-west-2 \
     --table-name <lock table> \
     --key '{"LockID":{"S":"<bucket>/<key>"}}'
   ```

5. Run the deploy again. An interrupted apply may have created a resource
   without recording it. If the next run fails with "already exists", treat that one resource as Case 3.

### Case 3: the state is wrong

Restoring an older state makes Terraform forget everything created since. The
next apply then tries to create those things again. Only do this when the
newest state is damaged and the real infrastructure still matches the older
one. If only one resource is missing from the state, import that resource in a reviewed change. That is the smaller fix.

1. Stop all deploys. Tell the team not to publish a release.
2. In the state bucket, list the versions of the state key and pick the last
   one written before the damage. The bucket is versioned.
3. Download the current version and keep it as evidence. State files contain
   secrets: do not attach one to an issue or paste it anywhere.
4. Copy the chosen version over the current object, so it becomes the newest.
5. Fix the checksum. Terraform keeps an MD5 of the state in the lock table and
   refuses a state that does not match it. Download the version you restored
   and compute its MD5:

   ```sh
   md5sum terraform.tfstate
   ```

   In the lock table, set the `Digest` attribute of the item whose key is
   `<bucket>/<key>-md5` to that value. Then delete the downloaded file. Do not
   wait for an error message to tell you the value: the plan-only workflows
   keep Terraform's error text off the public log.
6. Run a plan and read all of it before any apply.
   - In DEV, run **Plan dev**.
   - In PROD, run **Plan prod**.

   Both are plan-only workflows. Each prints the action and address of every
   changed resource, without values, and never takes the state lock. Terraform
   plans run in CI, not from a workstation.

   The plan reads the checksum you set in step 5. If it fails at "Plan" before
   listing any resource, check the checksum first.
7. When the plan shows only what you expect, run the deploy.

The checksum step is how Terraform's S3 backend is documented to behave. It has
not been tried against this project. Prove it in DEV before relying on it.

## Confirm it worked

- A deploy run finishes green, including the smoke tests.
- A second plan straight after shows no changes.
- The lock table holds only the `-md5` item for that state key.

## What this does not fix

- **A release that is live but wrong.** That is a rollback, not a Terraform
  repair.
- **Resources left behind.** An interrupted apply can leave a half-made
  resource. Terraform usually adopts or replaces it on the next run. If it does not, import or delete that one resource in a reviewed change.
- **The two setup workflows.** "Bootstrap production Terraform backend" and
  "Migrate production application state" built the production state store.
  They are not recovery tools. Do not run them during an incident.

## Who to tell

- The team lead, before restoring a state version.
- Department of Technology, when the cause is a deploy-role permission.
- The whole team, to hold releases until the repair is confirmed.

## Last drill

Not yet run. Planned drill in DEV: cancel an apply midway, clear the lock, and
recover. Then restore an older state version and prove the checksum step.
