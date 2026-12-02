# Runbook template

Copy this file for a new incident runbook. Keep every heading, in this order,
so a responder finds the same thing in the same place on every page.

Rules for the page:

- Write for a senior engineer who knows AWS, Terraform and GitHub but has never
  seen this app. Do not explain those tools. Do explain everything specific to
  this app: names, order, traps, and why a step exists.
- Name teams, never people. No names, phone numbers or email addresses.
- Write commands without local profile names. Use `<env>` for `dev` or `prod`.
- This repository is public. Do not describe a weakness that is still open.
- A page is finished when someone who did not write it has run its drill in
  DEV and the fixes they found are in the page.

---

# Title: what went wrong, in plain words

One or two sentences: what this page is for.

## When to use this

The situations this page covers, and the nearby ones it does not (with links).

## How you would know

Alarm names, failed workflow steps, and what users report.

## First five minutes

The few checks and actions that stop the harm or confirm the cause.

## Steps

Numbered. One action per step. Say what to expect after each one.

## Confirm it worked

What to check, and where, before calling the incident over.

## What this does not fix

Limits, side effects and the follow-up work that remains.

## Who to tell

Teams, and what each one needs to know or do.

## Last drill

Date, environment, how long it took, and what was changed in the page after.
Write "Not yet run" until the first drill.
