# Database restore: getting lost or damaged records back

Use this page when records in the application table are missing or wrong and
you need an earlier copy. It covers making that copy and checking it. Then it covers the two ways to use it: repair the live table from it, or replace the live table with it.

> **Status: draft, not yet drilled.** Making and checking the copy follows AWS's
> documented restore. Replacing the live table (step 6) has never been run for
> this app. Run the DEV drill at the end of this page before relying on it.

## When to use this

- A bad release, script or mistake changed or deleted records.
- The table itself was deleted. (Deletion protection is on, so this needs two
  deliberate actions.)

Not for:

- **Photos.** They live in S3 and expire on their own schedule. See
  [media safeguards](media-safeguards.md).
- **Admin accounts.** They live in Cognito, which this restore does not cover.
- **A drill.** For a rehearsal that never touches the live table, use
  [recovery.md](recovery.md).

## What you can get back

The table is `good-neighbor-app-<env>-app` in `us-west-2`. It has point-in-time
recovery: DynamoDB can rebuild the table as it was at any second in the last 35 days. The newest point it can reach is about 5 minutes ago.

- A restore always makes a **new table**. It never changes the live one.
- How long it takes depends on the table's size. It has not been measured for
  this app. Record the time when you run it.
- A restore copies the records and indexes. It does **not** copy these
  settings: tags, expiry (`expiresAt`), the change stream, point-in-time
  recovery, deletion protection, alarms, or any permission that names the table.

## How you would know

There is no alarm for wrong data. The signals are:

- Users or program staff report records that are missing or changed.
- A deploy script's check fails with counts that make no sense.
- You know a script or release wrote bad data.

## First five minutes

1. **Stop the damage.** If a release is writing bad data, roll it back first;
   see [Rollback](rollback.md). A restore is wasted if the cause keeps running.
2. **Find the time.** Work out the last moment the data was good. Use the
   deploy run times, the API access log and the function logs. Write it down
   in UTC.
3. **Confirm the copy exists** for that time:

   ```sh
   aws sts get-caller-identity
   aws dynamodb describe-continuous-backups --region us-west-2 \
     --table-name good-neighbor-app-<env>-app
   ```

   The status must be `ENABLED` and your time must fall between the earliest
   and latest restorable times.

4. **Tell the team lead.** Replacing the live table is a level 1 decision.

## Steps

### 1. Make the copy

Restore to a new table with a name that cannot be mistaken for the live one.
Keep it encrypted with the app's key.

```sh
aws dynamodb restore-table-to-point-in-time --region us-west-2 \
  --source-table-name good-neighbor-app-<env>-app \
  --target-table-name good-neighbor-app-<env>-restore-<yyyymmdd> \
  --restore-date-time <UTC time, e.g. 2026-12-01T17:30:00Z> \
  --sse-specification-override \
    Enabled=true,SSEType=KMS,KMSMasterKeyId=alias/good-neighbor-app-<env>-app
```

Note the start time. Wait until the table and every index are `ACTIVE`:

```sh
aws dynamodb describe-table --region us-west-2 \
  --table-name good-neighbor-app-<env>-restore-<yyyymmdd> \
  --query 'Table.[TableStatus,GlobalSecondaryIndexes[].IndexStatus]'
```

### 2. Protect the copy

The copy holds production data. Until it is deleted:

- Add the same tags the live table has. City policy requires them.
- Do not point any Lambda, export or queue worker at it.
- Do not copy its records into logs, issues or files.
- Set a date to delete it and put that date in the incident issue.

### 3. Check the copy

- Compare its keys and index list with the live table.
- Read a few records you know should be there at that time. Use strongly
  consistent reads. Check for the records that were reported lost.
- Do not rely on the item count; it is an estimate.

### 4. Choose how to use it

| The damage                                           | Use                     |
| ---------------------------------------------------- | ----------------------- |
| Some records are wrong or gone; the rest is good     | Step 5: repair          |
| Most of the table is wrong, or the table is gone     | Step 6: replace         |

Repair is safer and keeps everything written since the bad moment. Prefer it.

### 5. Repair the live table from the copy

Write a small script that reads the named records from the copy and writes
them to the live table. Have a second person review it before it runs.

- List the exact keys first. Do not copy by pattern.
- Use a condition on each write, so a record changed since is not overwritten
  without you knowing.
- Run it in DEV against a DEV copy first.
- Records written this way pass through the table's change stream like any
  other write. Read step 7 before you restore outbox, device or 311 records.

### 6. Replace the live table with the copy

Every function finds the table by its name, and Terraform manages that name. So
the copy has to end up under the original name. DynamoDB cannot rename a table,
which makes this a second restore.

There is no maintenance mode. The app is down from step 6.1 until step 6.8.

1. **Stop writes.** Set reserved concurrency to 0 on the `api`, `intake`,
   `analysis`, `worker` and `311-worker` functions. Users will see errors and
   the API alarms will fire. Phones hold work that has not been sent.
2. **Back up the copy.** Take an on-demand backup of the restored table.
3. **Back up the damaged table** as well, in case something on it is needed.
4. **Remove the damaged table.** Turn off deletion protection on it, then
   delete it. Deleting it also turns its last state into a system backup that
   DynamoDB keeps for 35 days.
5. **Restore the backup from 6.2** to the original name, `good-neighbor-app-<env>-app`. Use the same encryption setting as step 1.
   Wait until it is `ACTIVE`.
6. **Run the deploy again** (re-run the latest release's deploy run). Terraform
   finds the table under its usual name and puts back what the restore dropped:
   tags, expiry, the stream, point-in-time recovery and deletion protection.
   The new table has a new stream, so Terraform also re-creates the two stream
   readers.
7. Read what the apply changed. It should touch the table's settings and the
   stream readers and nothing else.
8. **Start writes again.** Check each function from 6.1. If the apply did not
   put its concurrency back, remove the 0 by hand.

The new table starts its own 35-day recovery window from zero. Keep the backups
from 6.2 and 6.3 until you are sure you no longer need them.

### 7. Put right what the older data brings back

Going back in time undoes things that should stay done. After a repair of the
affected records, or after any replace, work through this list:

- **Revoked access comes back.** A device or enrollment revoked after the
  restore time is valid again. Revoke it again; see
  [device revocation](device-revocation.md). Used one-time codes are unused
  again.
- **311 tickets filed after the restore time still exist** at 311, but the
  table has no record of them. Do not let them be filed again. Work through them with the 311 team; see [sf311.md](sf311.md). `CreateSR` is never safe to
  repeat.
- **Emails already sent are not unsent.** Do not replay them.
- **Do not redrive queues** against the older data. A message in a queue may
  refer to a record that no longer exists.
- **Outbox rows** that were `pending` at the restore time stay `pending`. A
  restore does not pass through the change stream, so nothing sends them.
  Decide each one by hand; see [recovery.md](recovery.md).
- **Photos may be gone.** Older records can point at photos that have since
  expired. They must stay unavailable.
- **Analytics.** The export's progress marker lives in the table and goes back
  with it. Check the next analytics export finishes.

## Confirm it worked

- The records reported lost are present in the live table.
- The app and the admin site work end to end: sign in, complete a check, see
  it in the admin site.
- The live table shows point-in-time recovery `ENABLED`, deletion protection
  on, the stream on, and expiry on `expiresAt`.
- Both stream readers are enabled and `worker-stream-age` is OK.
- All alarms are back to OK.
- The restore copy is deleted on the date you set.

## What this does not fix

- Anything written between the restore time and the incident is lost in a
  replace. Phones resend work they had not yet sent, but nothing else returns.
- Photos, Cognito accounts, secrets and the analyzer service are outside this
  restore.
- The state of outside systems: 311 tickets and sent email.

## Who to tell

- The team lead, before a replace.
- Program staff: the app will be down during a replace, and sites may need to
  re-enter work.
- The 311 team, if tickets were filed after the restore time.
- Whoever handles privacy for the program, if the cause exposed or lost
  personal data.

## Last drill

Not yet run. Planned drill in DEV, in three parts. First, restore to a new table and time it. Second, repair three records from the copy. Third, run the full replace in step 6. Record how long the app was down and what the deploy changed.
