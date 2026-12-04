# Incident response: the first 15 minutes

Start here when something is wrong with the app and you do not yet know what.
This page helps you set the severity and shows where to look. It then points to the runbook for the cause you find.

## When to use this

- An alarm email arrived.
- A deploy failed.
- A user or a site reported a problem, with or without an alarm.

Once you know the cause, move to the page for it:

| What you found                                           | Go to                                                               |
| -------------------------------------------------------- | ------------------------------------------------------------------- |
| The app is blank or broken right after a release         | [Bad build recovery](bad-build-recovery.md)                         |
| A release made things worse and must come out            | [Rollback](rollback.md)                                             |
| The deploy workflow failed in Terraform                  | [Terraform failure](terraform-failure.md)                           |
| Records are missing or wrong in the database             | [Database restore](database-restore.md)                             |
| Messages in a dead-letter queue, or background work late | [Recovery drills](recovery.md)                                      |
| 311 filing is failing                                    | [311 runbook](sf311.md)                                             |
| Sign-in or recovery emails are not arriving              | [City SMTP relay](city-smtp.md), [manager access](manager-access.md) |
| An alarm you do not recognize                            | [Alarm tables](observability.md)                                    |

## How you would know

Alarms send email to the addresses in `alarm_emails`. Nothing pages a phone, and
nothing escalates if the email is not read. There are two alarm topics. One is in `us-west-2`. The other is in `us-east-1` and carries the uptime checks and the CloudFront alarms. [observability.md](observability.md) lists every alarm, what
trips it and where to look first.

Some failures raise no alarm:

- A screen that loads but behaves wrongly.
- A problem at one site or on one kind of phone.
- A script that loads and then throws. The deploy check only confirms the
  page's files are served.

For these the first signal is a person. Treat a clear report from a site as real
until you have shown otherwise.

## First five minutes

1. **Write down the time and what was reported.** Open an issue for the
   incident and keep notes in it as you go. Keep credentials, enrollment links,
   message text and photos out of the issue.
2. **Set the severity.** Raise it later if you learn more; do not wait to be sure.

   | Level | Meaning                                                                                      | Response                                    |
   | ----- | -------------------------------------------------------------------------------------------- | ------------------------------------------- |
   | 1     | Most users cannot use the app or the admin site. Or data was lost or exposed | Work on it now until it is stable           |
   | 2     | One feature is down for many users (analysis, 311 filing, sign-in email) but work can go on  | Work on it the same working day             |
   | 3     | One site or one person, or a display fault                                                   | Handle as a normal bug through the tracker  |

   The first responder sets the level. For level 1, tell the team lead at once
   and name one person as the incident owner.

3. **Check whether a release just went out.** In GitHub Actions, look at the
   latest "Deploy prod" run and its time. If the problem began right after it,
   the release is the first suspect; see [Rollback](rollback.md).
4. **Try it yourself.** Open the app in a private browser window on a phone and
   on a desktop. Open the admin site. Note what you see.

## Steps

Work down this list. Stop when you find the cause.

1. **Alarms.** In CloudWatch, list alarms in ALARM state in `us-west-2`, then
   in `us-east-1`. Match each name to its row in
   [observability.md](observability.md).
2. **Dashboard.** Open the CloudWatch dashboard `good-neighbor-app-<env>-ops`.
   It opens on the last 24 hours. Look for the moment a line changed: uptime,
   API errors, queue age, analyzer latency.
3. **System status page.** In the admin site, a Compliance supervisor can open
   **System → System status**. It shows per-site activity and whether silent
   311 filing is on. See [system-status.md](system-status.md).
4. **API access log.** The log group `/aws/apigateway/good-neighbor-app-<env>-http`
   has one JSON line per request. It holds no IP address and no request body.
   The fields worth filtering on:

   | Field             | Use                                                     |
   | ----------------- | ------------------------------------------------------- |
   | `status`          | Find errors: `status >= 500`, or `401` and `403` spikes |
   | `routeKey`        | Which route is failing                                  |
   | `siteId`          | Is it one site or all of them                           |
   | `sub`             | One device's requests (the device subject, not a name)  |
   | `adminSub`        | One admin account's requests                            |
   | `integrationErr`  | Why the gateway could not reach the Lambda              |
   | `requestId`       | Join to the Lambda's own log lines                      |

   Example, in Logs Insights:

   ```
   fields @timestamp, routeKey, status, siteId, integrationErr
   | filter status >= 500
   | stats count() by routeKey, status
   ```

5. **Function logs.** Each Lambda logs to `/aws/lambda/good-neighbor-app-<env>-<name>`.
   The ones that matter most: `api`, `authorizer`, `analysis`, `worker`,
   `311-worker`, `intake`. Filter on `level = "ERROR"`. Platform failures show
   as `Task timed out` or `Runtime exited`.
6. **Browser errors.** Errors thrown in a user's browser are forwarded to
   PostHog, not CloudWatch. Check there when the API looks healthy but users
   see a broken screen.
7. **Outside services.** The app needs five outside services. They are the analyzer, the City 311 API, the City mail relay, Cognito for admin sign-in, and the geocoders. The analyzer has its own repository and deployment. If the app's own signals are clean, check each of these.

You may still have no cause after these steps. If users are blocked and a release went out in the last day, roll it back. Then keep looking.

## Confirm it worked

- Every alarm that fired is back to OK. Each sends an email on recovery.
- The thing the user reported now works when you try it the way they did.
- Someone at an affected site confirms it.
- Dead-letter queues are empty, or every message left in them is understood.

## What this does not fix

This page finds the cause; it fixes nothing by itself. After the incident:

- Write up what happened, when it was noticed, and how long each stage took.
- File an issue for each gap you hit. Examples: a missing alarm, a wrong line in a runbook, or a step that needed someone who was away.
- Correct the runbook you used, in the same week.

## Who to tell

| Who                                    | When                                                                  |
| -------------------------------------- | --------------------------------------------------------------------- |
| The team lead                          | Any level 1, at once                                                  |
| Program staff who work with the sites  | Level 1 and 2, so sites hear one clear message and know what to do    |
| Department of Technology               | DNS, the `.sf.gov` hostname, the mail relay, or deploy-role permissions |
| The 311 team                           | 311 filing errors that come from their side                           |
| The team that runs the analyzer        | Analysis is failing and this app's own signals are clean              |

Names and numbers for these teams are kept by the operating team, outside this
repository.

## Last drill

Not yet run. Planned drill: a tabletop exercise that starts from a made-up
user report with no alarm.
