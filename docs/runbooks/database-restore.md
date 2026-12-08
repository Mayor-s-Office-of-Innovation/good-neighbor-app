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
3. **Confirm the copy exists** for that time. If the table itself was deleted,
   this command fails: skip it and go to
   [If the table was deleted](#if-the-table-was-deleted).

   ```sh
   aws sts get-caller-identity
   aws dynamodb describe-continuous-backups --region us-west-2 \
     --table-name good-neighbor-app-<env>-app
   ```

   The status must be `ENABLED` and your time must fall between the earliest
   and latest restorable times.

4. **Tell the team lead.** Replacing the live table is a level 1 decision.

## If the table was deleted

A deleted table cannot be restored to a time you choose. DynamoDB keeps one
backup of it, taken at the moment it was deleted, for 35 days. That backup is
the only copy.

1. Find it. Its name starts with the table's name and it is the newest one:

   ```sh
   aws dynamodb list-backups --region us-west-2 --backup-type SYSTEM \
     --table-name good-neighbor-app-<env>-app
   ```

2. Restore it to a side table, not to the original name. Use the same
   encryption setting as step 1 below:

   ```sh
   aws dynamodb restore-table-from-backup --region us-west-2 \
     --backup-arn <BackupArn from the list> \
     --target-table-name good-neighbor-app-<env>-restore-<yyyymmdd> \
     --sse-specification-override \
       Enabled=true,SSEType=KMS,KMSMasterKeyId=alias/good-neighbor-app-<env>-app
   ```

   Wait until the table and every index are `ACTIVE`, as in step 1.

3. Carry on from step 2, then replace (step 6). In step 6:
   - Still do 6.1. The app is already failing, but queued work must wait.
   - Skip 6.2. The backup is the table's last state, so its access records
     are current. If the data was also damaged before the delete, do the
     "block every device" part of 6.2.
   - Skip 6.4 and 6.5. There is no damaged table left.

If the data was already wrong when the table was deleted, this backup holds
the wrong data. There is no earlier copy to go back to. Repair what you can by
hand after the replace.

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

There is no maintenance mode. The app is down from step 6.1 until the deploy in
step 6.7 finishes. 311 filing stays off for longer, until step 7 turns it back
on.

1. **Stop everything that uses the table.** Do both of these for every function
   whose name starts with `good-neighbor-app-<env>-`, not for a chosen few.
   Several background functions write the table too.

   First turn off every event source mapping, so queued work waits where it is:

   ```sh
   aws lambda list-event-source-mappings --region us-west-2 \
     --query 'EventSourceMappings[].[UUID,FunctionArn,State]' --output text
   aws lambda update-event-source-mapping --region us-west-2 \
     --uuid <uuid> --no-enabled
   ```

   Then set each function's reserved concurrency to 0:

   ```sh
   aws lambda list-functions --region us-west-2 --output text \
     --query "Functions[?starts_with(FunctionName,'good-neighbor-app-<env>-')].FunctionName"
   aws lambda put-function-concurrency --region us-west-2 \
     --function-name <name> --reserved-concurrent-executions 0
   ```

   The order matters. A queue message that Lambda cannot deliver because of
   the concurrency limit still counts as a receive. After five receives it
   moves to the dead-letter queue. Turning the mapping off first avoids that.

   Users will see errors and the API alarms will fire. Phones hold work that
   has not been sent.

2. **Bring access records forward onto the copy.** Do this before the swap, not
   after. The copy is older, so access that was removed after the restore time
   is valid again in it. If the app reopened on the copy as it is, a revoked
   device could sign in.

   With writes stopped, the damaged table is frozen. Write a script that copies
   the access records from it onto the copy, and have a second person review
   it. The record types are in
   [dynamodb-data-model.md](../dynamodb-data-model.md): devices, device
   bindings, physical devices, manager memberships, provider manager
   memberships and enrollments, enrollment grants, and each Site's credential
   generation.

   The rule for every one of them: the copy must never end with a lower
   generation, or a more open status, than the damaged table had.

   - If the table was deleted, restore its final system backup to a side table
     and read the access records from that.
   - If the damage reached the access records themselves, you cannot trust
     them, so you cannot tell which devices were revoked. Do not reopen with
     the copy's older access records. Block every device instead, on the copy,
     before the swap: raise `siteCredentialGeneration` by one on every Site
     record. Where the damaged table's value can be read and is higher, go one
     above that.

     A device is allowed in only while its own record carries the same
     generation as its Site. After this change no device record matches, so
     every device and every unused invitation is refused. That holds through
     the deploy and after it, because it is in the data and not in a setting
     the deploy resets.

     The cost is that every device at every Site must enroll again. Tell the
     team lead and program staff before the swap, and have new invitations
     ready.

3. **Back up the copy.** Take an on-demand backup of the restored table.
4. **Back up the damaged table** as well, in case something on it is needed.
5. **Remove the damaged table.** Turn off deletion protection on it, then
   delete it. Deleting it also turns its last state into a system backup that
   DynamoDB keeps for 35 days.
6. **Restore the backup from 6.3** to the original name,
   `good-neighbor-app-<env>-app`. Use the same encryption setting as step 1.
   Wait until it is `ACTIVE`.
7. **Deploy with 311 filing turned off.** This is the step that reopens the
   app. Do not re-run the last deploy as it is: it would turn the 311 worker
   back on, and jobs still waiting in its queue would run against the older
   data. The older data has lost the record of any ticket filed after the
   restore time, so the worker would file that ticket a second time.

   In `infra/environments/<env>/main.tf`, set `enable_311_submission = false`.
   Have the change reviewed, then deploy it: merge to `dev` for DEV, publish a
   release for PROD. Change nothing else in it.

   Terraform finds the table under its usual name and puts back what the
   restore dropped: tags, expiry, the stream, point-in-time recovery and
   deletion protection. The new table has a new stream, so Terraform
   re-creates the two stream readers. It also turns the other mappings back on
   and resets each function's concurrency.

   While 311 filing is off:
   - No ticket is sent to 311, by any path.
   - New issues get no automatic ticket, and none is sent for them later.
   - Resolving an issue that has a City ticket fails with an error.
   - Jobs waiting in the 311 queue fail. After five tries each one moves to
     the dead-letter queue. The 311 alarms will fire. This is expected.

8. **Read what the apply changed.** It should touch the table's settings, the
   mappings, the function concurrency and the 311 setting, and nothing else.
9. **Check nothing is still stopped.** List the mappings and functions again.
   Every mapping should be `Enabled`. No function should be left at 0 unless
   Terraform sets it so.

The new table starts its own 35-day recovery window from zero. Keep the backups
from 6.3 and 6.4 until you are sure you no longer need them.

### 7. Put right what the older data brings back

Going back in time undoes things that should stay done. After a repair of the
affected records, or after any replace, work through this list:

- **Check that revoked access stayed revoked.** In a replace this was done in
  step 6.2, before the app reopened. Pick a device you know was revoked after
  the restore time and confirm it cannot sign in. If you blocked every device
  in step 6.2, confirm that a device which was signed in before the incident
  is now refused. In a repair, check each
  access record you restored; see [device revocation](device-revocation.md).
  Never lower a Site's credential generation.
- **Invitations.** Enrollment invitations are single-use and expire at a fixed
  time, within a day of being issued. Only a restore time less than a day old
  can bring a used one back.
- **Queued work.** When the mappings come back on, jobs that were waiting run
  against the older data. A job may refer to a record that no longer exists
  and fail. Expect some messages in the dead-letter queues. Do not redrive
  them.
- **311 tickets filed after the restore time still exist** at 311, but the
  table has no record of them. `CreateSR` is never safe to repeat. After a
  replace, 311 filing is off (step 6.7). Keep it off until both of these are
  true:
  - The 311 queue is empty. Its waiting jobs have moved to the dead-letter
    queue. Leave them there.
  - You have a list from the 311 team of every ticket this app filed after
    the restore time, and each one is dealt with: its issue is closed by
    hand, or the ticket is recorded on it. See [sf311.md](sf311.md).

  Then set `enable_311_submission` back to `true` in a second reviewed change
  and deploy it. Tell program staff which issues got no ticket while filing
  was off, so they can file those by hand.

  In a repair, 311 filing stays on. Do not restore a 311 job or outbox record
  without checking its ticket with the 311 team first.
- **Emails already sent are not unsent.** Do not replay them.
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
- After a replace: `enable_311_submission` is back to `true` and the 311
  alarms are OK.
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
  re-enter work. 311 filing stays off for a while after the app is back.
- The 311 team, if tickets were filed after the restore time.
- Whoever handles privacy for the program, if the cause exposed or lost
  personal data.

## Last drill

Not yet run. Planned drill in DEV, in three parts. First, restore to a new table and time it. Second, repair three records from the copy. Third, run the full replace in step 6, with 311 filing off through the deploy. Record how long the app was down and what the deploy changed. Also restore a deleted DEV table's system backup once, to prove the deleted-table steps.
