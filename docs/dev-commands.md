# Developer command reference

**Prereqs:** Node 24 LTS+, npm 11+, and pre-commit for all local development
(`brew install pre-commit` on macOS, or `pipx install pre-commit`). Terraform 1.9+ is
required for infra work; AWS access is
for approved operators only — developers work through Git and CI. The backend local harness also
needs **JRE 17+** (DynamoDB Local + ElasticMQ are Java jars) — install with
`brew install --cask temurin` (not `java.com`'s Java 8), confirm `java -version` reports 17+. The
frontend, tests, lint, and typecheck do **not** need Java.

## One-time setup

| Command | Does |
|---|---|
| `npm install` | Install all workspace deps and Git hooks (run from repo root) |
| `npm run setup:hooks` | Install or repair the pre-commit hook and download its configured environments |
| `cp .env.example .env.local` | Local backend env (git-ignored) — required by `npm run dev -w backend`. Dummies work out of the box; for the analyzer leg, set a real `ANALYZER_API_KEY` (see [Local S3 (MinIO)](#local-s3-minio)) |

Local `npm install` and `npm ci` run `pre-commit install --install-hooks` through
the root `postinstall` script. Missing pre-commit or failed hook setup fails the
installation command; fix the reported problem and rerun `npm run setup:hooks`.
The first run needs network access to download hook environments. CI explicitly
skips hook setup when `CI=true` or `CI=1`; CI security scans still run separately.
Using `--ignore-scripts` bypasses this setup, so run `npm run setup:hooks` afterward.
Do not set `CI=true` in your local shell to suppress setup failures.

The Terraform validation hook checks the dev, prod, and production-state bootstrap
roots whenever Terraform files change. The app child module is checked through both
environment roots, which supply its required `aws.us_east_1` provider alias.
Initialization disables the backend and keeps dependency lockfiles read-only; this
check does not run plan or apply. Run it directly with
`bash infra/scripts/validate-terraform.sh`.

### Checkov hook fails while building Python dependencies

If hook initialization fails while compiling a dependency such as `pycares`,
check the Python interpreter and compiler named in the error. This can depend
on the local environment; Python 3.11 is a workaround, not a prerequisite for
every contributor. For example, a Python 3.15 environment compiling `pycares`
with GCC against the macOS SDK has failed during hook setup.

On macOS, run pre-commit in an isolated Python 3.11 environment:

```bash
brew install python@3.11 pipx
pipx install --python "$(brew --prefix python@3.11)/bin/python3.11" pre-commit
# If pre-commit is already installed through pipx, use instead:
# pipx reinstall --python "$(brew --prefix python@3.11)/bin/python3.11" pre-commit
export PATH="$HOME/.local/bin:$PATH"
command -v pre-commit
pre-commit --version
npm run setup:hooks
```

Keep that PATH ordering in your shell configuration if you also have a Homebrew
pre-commit installation. The pipx executable must take precedence for subsequent
`npm install` runs. This selects Python for your local tooling without imposing
an exact Python version in the shared hook configuration. Existing contributors
whose hook setup succeeds do not need to change their environment.

## Repo-wide checks (what CI runs)

| Command | Does |
|---|---|
| `npm run format:check` | Prettier check |
| `npm run lint` | ESLint across workspaces |
| `npm test` | Run the test suites, including the default fuzz cases |
| `npm run build` | Build all workspaces |
| `npm run typecheck -w backend` | `tsc` JSDoc typecheck (backend) |
| `node --test scripts/check-action-pins.test.mjs && node scripts/check-action-pins.mjs` | Test the workflow pinning guard and reject mutable external action references |

### Fuzz testing

A property is a rule that should hold across many inputs. The backend and frontend
run `*.fuzz.test.js` as part of `npm test` locally and in CI. By default,
`many(generate, check)` checks **400 cases per property**, starting at seed **1**.
Each seed is independent, so replaying a case takes just one iteration.

Run these commands from the repository root.

```sh
# Run only the fuzz files in both workspaces
npm run test:fuzz

# Run more cases in one file or across both workspaces
FUZZ=5000 npm test -w backend -- evaluator.fuzz.test.js
FUZZ=20000 npm run test:fuzz
```

`FUZZ` is a positive integer count per property. `FUZZ_SEED` sets the first seed
and accepts zero. To explore the next 20,000 seeds, run
`FUZZ_SEED=20001 FUZZ=20000 npm run test:fuzz`. If a large run times out, rerun
the affected file with `--testTimeout=30000` after its filename. Keep the default
timeout unchanged.

#### Replay a failure

Vitest identifies the file and test. The helper prints `FUZZ_SEED=<seed> FUZZ=1`
and the original input as JSON before the assertion. Copy the two environment
assignments into the command for that file. Keep the JSON for diagnosis.

```sh
# Run seed 123 once for each property in the file
FUZZ_SEED=123 FUZZ=1 npm test -w backend -- check-compliance.fuzz.test.js

# Narrow the replay to one test by a unique part of its name
FUZZ_SEED=123 FUZZ=1 npm test -w backend -- check-compliance.fuzz.test.js -t 'records every completed check'
FUZZ_SEED=0 FUZZ=1 npm test -w frontend -- check-recovery.fuzz.test.js -t 'recovers across interruptions'
```

Replay on the same revision. Changing the generator can change what a seed
produces. For an event sequence, start with the first failing step. Reduce the
input to a small example and confirm it fails before fixing the defect. Keep
both the example and the property, then rerun the seed and the full suite.

#### Write a property

Put `*.fuzz.test.js` beside the code it exercises. Import `src/test-support/fuzz.js`
from the same workspace ([backend](../backend/src/test-support/fuzz.js) or
[frontend](../frontend/src/test-support/fuzz.js)). This example beside
[`evidence-retry.js`](../frontend/src/domain/evidence-retry.js) checks the server's
minimum delay independently of the backoff calculation.

```js
import assert from "node:assert/strict";
import { it } from "vitest";
import { many, one, whole } from "../test-support/fuzz.js";
import { nextRecovery } from "./evidence-retry.js";

it("never schedules an upload retry before the server allows it", () => {
  many(
    (random) => ({
      status: one(random, [429, 503]),
      retryAfterMs: whole(random, 60_001),
      sample: random(),
    }),
    ({ status, retryAfterMs, sample }) => {
      const now = 1_800_000_000_000;
      const error = { status, retryAfterMs };
      const next = nextRecovery(null, "upload", error, now, sample);
      assert.equal(next.state, "scheduled");
      assert(next.nextAttemptAt >= now + retryAfterMs);
    },
  );
});
```

- `many` runs the generator and check synchronously. Use the supplied
  `random` for every draw. `one` picks from a list and `whole(random, n)` picks
  an integer from 0 through `n - 1`.
- Generate small, JSON-serializable synthetic inputs. Include boundary values
  and pass time and randomness into the production function. Failure output
  can appear in CI logs, so exclude private records, photo bytes, credentials,
  and signed URLs.
- Keep I/O outside the case loop. For sequences, report the step that failed,
  as in [check recovery](../frontend/src/domain/check-recovery.fuzz.test.js).
  Use focused examples for policy decisions and [Playwright](#end-to-end-tests-playwright)
  for real browser, storage, and network behavior.

### Updating GitHub Actions

External `uses:` references in `.github/workflows/` use full commit SHAs with
release-version comments. Local reusable workflows keep their `./` references;
Docker actions must use SHA-256 image digests. The App checks job validates this
policy, including on Dependabot PRs.

Weekly GitHub Actions Dependabot updates target the repository's default branch,
`dev`. Review each proposed SHA against its official upstream repository and
release, keep repeated references consistent, and run CI before merging. Verify
the normal dev deployment before promoting to `main`; production deployment
still uses the existing release/manual trigger and environment approval. Do not
rerun one-time bootstrap or migration workflows just to test action updates.

The pinning guard checks reference format, not upstream provenance or whether a
release is safe. Pinning does not freeze hosted runner images, tool downloads,
container tags outside `uses:`, or dependencies fetched by actions at runtime.
Those require separate dependency controls. See
[GitHub's secure-use guidance](https://docs.github.com/en/actions/reference/security/secure-use)
and [Dependabot's version-comment support](https://github.blog/changelog/2022-10-31-dependabot-now-updates-comments-in-github-actions-workflows-referencing-action-versions/).

## Frontend

| Command | Does |
|---|---|
| `npm run dev -w frontend` | Run the field app locally (Vite dev server) against the local backend harness |
| `npm run dev:remote` | Same dev server, API proxied to the **deployed dev** environment (`API_PROXY_TARGET=https://dev.goodneighborsf.org`). No backend, JVM, MinIO, or analyzer key needed. Presigned uploads are forwarded through the dev server (`frontend/scripts/vite-remote-api.mjs`) so S3 CORS is untouched. See the [designer quickstart](./quickstart-design.md). |

### Theme toggle (dark/light)

The dark/light theme toggle is hidden by default. Add the `?themeToggle` URL param to reveal it
(e.g. `http://localhost:5173/today?themeToggle`). It's per-load — the toggle shows only while that
param is in the current URL. OS-following theming still applies regardless of the param.

The toggle cycles **follow-OS → forced-opposite → follow-OS**. A manual choice persists per-device
in localStorage key `theme-override` — so if the app shows light while your OS is dark (or vice
versa), a stale override is why. To reset to default OS-following behavior:

```js
localStorage.removeItem("theme-override"); // or: window.__theme.set("os")
```

(The page doesn't need a reload — the inline listener re-applies immediately, and it also
re-applies on live OS changes while no override is set. DevTools alternative: Rendering tab →
"Emulate CSS media feature prefers-color-scheme" emulates the OS itself.)

### Web Awesome AI agent skill

The UI uses [Web Awesome](https://webawesome.com) (`@awesome.me/webawesome`) for `<wa-*>` components.
The package ships Claude Code "agent skills" (a component reference + a design companion) inside
`node_modules` after `npm install`, so an AI agent can pull accurate component docs instead of
guessing. Register them once and they're available in future sessions:

```bash
npx skills add ./node_modules/@awesome.me/webawesome/dist/skills/webawesome
npx skills add ./node_modules/@awesome.me/webawesome/dist/skills/webawesome-design   # optional design companion
```

They install as symlinks (stay current on package updates); remove with `npx skills remove webawesome`.
See [Web Awesome → Agent Skills](https://webawesome.com/docs/ai/agent-skills).

The first screen asks for a provider-site code. With the local backend running,
these active dev/test codes are seeded:

| Code | Provider | Site |
| --- | --- | --- |
| `MOI-CHL` | MOI | City Hall |
| `GUB-SJE` | The Gubbio Project | St. John the Evangelist |
| `CHC-730` | CHC | 730 Polk |
| `SFA-940` | SFAF | 940 Howard |
| `THC-440` | THC | 440 Eddy |

Local also keeps `123-456` as an active legacy alias for St. John the
Evangelist / The Gubbio Project, and `000-000` is seeded inactive.

### Guidance harness (dev-only page)

A standalone workbench for the assessment guidance workflow (evaluate fixtures, answer
condition questions, mint tasks against the real local backend):

```bash
npm run dev -w backend    # local API :3001 + DynamoDB Local (real Lambda handlers)
npm run dev -w frontend   # dev server
```

open **http://127.0.0.1:5173/dev/guidance-harness.html**.

- **Standalone by design** — a separate HTML entry point, not an app route and not part of
  the production build (`vite build` emits only `index.html`). It imports the real
  `tokens.css`/`base.css` so its buttons can't drift from the app, but no app code: no
  router, no site binding, no device-token auth, no health monitoring. The in-app
  `/dev/guidance-harness` route of earlier builds is gone.
- **No app session needed.** Requests go out unauthenticated; the local API's stub
  authorizer resolves the site partition server-side (`backend/src/lib/principal.js`):
  the harness's optional **X-Debug-Site** field → the `DEBUG_SITE` env → `"demo-site"`.
  (Same stub-posture model as the curl loop's `X-Debug-Sub` below; the deployed API's
  routes are authorizer-gated and unreachable by design from this page.)
- **Targeting a specific site:** enter that site's `siteId` in the X-Debug-Site field
  (e.g. `city-hall`, `st-john-the-evangelist` — the seeded sites behind the codes above).
  Empty leaves writes in the stub partition.
- **Seeing minted tasks in the app:** tasks are site-partitioned. To review them in the
  app's Today view, bind the app to the same site (site code from the table above) and set
  the harness's X-Debug-Site to that same `siteId`. With the fields left unset, harness
  output stays in `demo-site`, which no bound app will show.
- The harness loads its own fixtures (`frontend/src/dev/guidance-fixtures.js`); the
  "← Open app" link is a plain full-page navigation into the app. API client:
  `frontend/src/dev/guidance-api.js` (raw same-origin fetch via the Vite `/v1` proxy
  against the real handlers — nothing mocked).

## Backend local harness (Docker-free)

Runs the **exact Lambda handler + worker code** against local emulators (design rationale:
[ADR 0006](adr/0006-docker-free-local-dev-harness.md)). Ports: API **:3001**, DynamoDB Local
**:8000**, ElasticMQ **:9324**, GUI **:8001**, MinIO (local S3) **:9000** with its console on
**:9001**.

| Command | Does |
|---|---|
| `npm run dev -w backend` | **All-in-one:** DynamoDB Local + ElasticMQ + MinIO + API router + worker (self-bootstraps the table + queue + S3 bucket) |
| `npm run db:gui -w backend` | Browse the local table at http://localhost:8001 (run in a second terminal) |
| `npm run local:services -w backend` | Just the emulators (DynamoDB Local + ElasticMQ + MinIO) |
| `npm run local:minio -w backend` | Just MinIO (local S3, :9000; console :9001) |
| `npm run local:sf311 -w backend` | Fake local SF311 CreateSR server (:3999) that records requests without calling HUB |
| `npm run local:api -w backend` | Just the in-process API router (:3001) |
| `npm run local:worker -w backend` | Just the SQS→worker pump (dispatches analyze messages → analyze worker, others → submission worker) |
| `npm run local:bootstrap -w backend` | Create the table + queue only (normally not needed — `dev` self-bootstraps) |
| `npm run analyze:smoke -w backend` | Hand-run live analyzer smoke test (reads `backend/.env`, needs a real API key) |

### Local S3 (MinIO)

MinIO is the local stand-in for S3, so the presigned-PUT upload leg and the analyze worker's
read-back work without real AWS. On **first run** `local:minio` downloads the official MinIO
binary into `backend/.local/` (git-ignored, ~100 MB) — allow a moment. `ensureLocalInfra()` then
creates the `S3_UPLOAD_BUCKET` and durable `S3_COMPLIANCE_LETTER_BUCKET`; the CORS that lets the browser's cross-origin PUT clear preflight
is set **globally** by the launcher via `MINIO_API_CORS_ALLOW_ORIGIN` (MinIO returns 501 for the
per-bucket `PutBucketCors` API, so bucket-level CORS is not used). Browse uploaded objects at the
console: **http://localhost:9001** (log in with the `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`
from your `.env.local`).

Two env notes (see [`.env.example`](../.env.example)):

- Those AWS creds double as MinIO's root user/password, so they must satisfy MinIO's rules —
  **user ≥ 3 chars, password ≥ 8 chars** (the committed dummies are `localdev` / `localdevsecret`).
  DynamoDB Local and ElasticMQ ignore creds, so this only matters because of MinIO.
- The analyze worker calls the **real deployed** analyzer, not a local one. Set `ANALYZER_BASE_URL`
  and a real `ANALYZER_API_KEY` in your `.env.local` for the analyzer leg to fire. Without a key
  the worker throws and the message redelivers — the upload/presign legs still work, so you can
  verify object-lands-in-MinIO independently.
- Photo coordinates are reverse-geocoded by AWS Location Places V2 in deployed environments.
  The local worker leaves this off by default because `.env.local` uses dummy AWS credentials for
  MinIO. When no address is returned, cards display the first line of the site's saved address.
  To exercise the live lookup locally, run the worker with `REVERSE_GEOCODING_ENABLED=true` and
  real AWS credentials authorized for `geo-places:ReverseGeocode`; do not commit credentials.

> **Full media loop:** perimeter check → presigned `PUT` to MinIO → `register` enqueues to SQS →
> worker reads the object from MinIO, downscales + base64-encodes, calls the remote analyzer,
> and writes an `ANALYSIS#` item. Media reaches the worker only via the S3 key — never through
> the queue body.

### Exercise the local-only submissions loop

With `npm run dev -w backend` running, in another terminal:

```bash
# health check → {"ok":true,...}
curl -s localhost:3001/health

# POST a submission → 202 queued; flows curl → SQS → worker → DynamoDB
curl -s -X POST localhost:3001/submissions \
  -H 'idempotency-key: t1' -H 'X-Debug-Sub: dev' \
  -H 'content-type: application/json' -d '{"hello":"world"}'
```

Re-POSTing with the same `idempotency-key` flips the stored item's status to `duplicate_replay`
(the conditional-write replay branch). `X-Debug-Sub` stands in for the Cognito JWT `sub`.

### Fake SF311 server

`npm run dev -w backend` starts the fake server alongside the API and worker.
The root `.env.example` enables filing against this fake; copy its `GNP_311_*`
and `SF311_*` settings into an older `.env.local` and restart the API and worker
if filing reports `feature_disabled`. A missing enable flag disables filing
before any network call; this is not a browser localhost restriction.

To run the fake endpoint separately:

```bash
npm run local:sf311 -w backend
```

Then start the local API with these env overrides:

```bash
GNP_311_SUBMISSION_ENABLED=true \
GNP_311_ASYNC_FILING=true \
SF311_CREATESR_URL=http://127.0.0.1:3999/createsr \
SF311_UPDATESR_URL=http://127.0.0.1:3999/updatesr \
SF311_AGENCY_LOOKUP_URL=http://127.0.0.1:3999/lookup \
SF311_BASIC_AUTH_USER=local \
SF311_BASIC_AUTH_PASS=local \
npm run local:api -w backend
```

Start the worker in another terminal with the same overrides:

```bash
GNP_311_SUBMISSION_ENABLED=true \
SF311_CREATESR_URL=http://127.0.0.1:3999/createsr \
SF311_UPDATESR_URL=http://127.0.0.1:3999/updatesr \
SF311_AGENCY_LOOKUP_URL=http://127.0.0.1:3999/lookup \
SF311_BASIC_AUTH_USER=local \
SF311_BASIC_AUTH_PASS=local \
npm run local:worker -w backend
```

The fake server returns `LOCAL-SR-000001` style SR numbers and accepts UpdateSR
attachment requests at `/updatesr`. Inspect captured CreateSR/UpdateSR payloads
at `http://127.0.0.1:3999/requests`, or clear them with:

```bash
curl -X DELETE http://127.0.0.1:3999/requests
```

The 311 detail timeline reads the fake latest-update feed at
`http://127.0.0.1:3999/latest/76`. If that URL returns 404, an older fake server is still
holding port 3999. Stop all previously running backend terminals and restart
`npm run dev -w backend`. The fake-server health handshake includes a capability version so
new runs fail visibly instead of silently reusing an incompatible process.

> **Seed data note.** A fresh `npm run dev` seeds only provider/site login
> codes and site metadata. It does not seed checks, artifacts, analyses, tasks,
> or submission receipts; those appear after you submit through the local loop.

Local DynamoDB records persist in `backend/.local/dynamodb-data/` across stack
restarts (alongside the existing persistent MinIO files). Restart only
`local:api` / `local:worker` when changing their environment configuration.

**Teardown:** `Ctrl-C` in the `npm run dev` terminal stops all services cleanly (no orphaned
JVM/MinIO/node processes).

## Browse locally from phone

Use ```npm run dev:lan -w frontend```

This will print out IP address you can use from external phone to access the app on the same network as your machine that is running it

## End-to-end tests (Playwright)

Clickable, browser-driven tests that exercise the real field app against the full
local harness: backend (API + DDB Local + ElasticMQ + MinIO + SF311 fake) behind
the Vite dev server, plus a **local analyzer stub** that serves canned analyze
verdicts (no real analyzer key needed — works identically in CI). Playwright
boots and tears down every process via `webServer`; the only prerequisite is
`npm install` (plus JRE 17+ for the harness itself).

| Command | Does |
|---|---|
| `npm run test:e2e` | Run the suite **headless** (from repo root) |
| `npm run e2e -w e2e` | Same, from the `e2e/` workspace |
| `npm run test:headed -w e2e` | Run **headed** in slow motion — the browser clicks and types at a watchable pace (200 ms/action) |
| `npx playwright show-trace -w e2e` *(see below)* | Open the failure trace for a dead run |
| `npm run test:insights:emulator:e2e` | Insights against the real API on MinIO and ElasticMQ. Own ports (`e2e/helpers/ports.js`) and data folder (`e2e/test-results/insights-emulator-minio`), so it can run beside the main suite |

CI runs the main suite in two shards, each with its own emulator stack and one
worker. The support, task-update, error-state, and offline UI suites run in a
separate job alongside them, and the admin suite and the Insights emulator
suite each run in a job of their own. The required **E2E (Playwright)** check
passes only when all of them pass.

To reproduce one shard locally, use `npm run e2e -w e2e -- --shard=1/2` (or
`--shard=2/2`). Run them one at a time locally; they use the same test ports.
The usual `npm run test:e2e` still runs the whole main suite.

Notes for debugging:

- **Slow-mo pace:** `test:headed` sets `E2E_SLOW_MS=200` (ms between actions
  and keystrokes). Dial it from the shell for a custom speed, e.g.
  `E2E_SLOW_MS=500 npm run test -w e2e` (slower) or `E2E_SLOW_MS=0` (instant).
  Photo "taps" show as a brief highlight on the tile; the upload then drives
  the same file input the camera would.
- **Headed with pauses:** `npx playwright test --headed --debug -w e2e` from the
  repo root opens the Playwright Inspector; step through or hold on failure.
- **Failure artifacts** land in `e2e/test-results/` (screenshots + a `trace.zip`
  per failing test). Open one with
  `npx playwright show-trace e2e/test-results/<dir>/trace.zip` — shows every
  click, network call, and DOM snapshot.
- **The analyzer stub** (`e2e/helpers/analyzer-stub.mjs`, :3111 in the suite) picks the
  canned verdict per test: tests POST to `/__control` before uploading a photo
  (`multi` → several issue cards, `excellent` → clean). If a run behaves oddly,
  watch its console lines — `[analyzer-stub] /v1/analyses -> …` tells you which
  verdict was served.
- **The suite runs its own stack beside `npm run dev`.** Every server and
  emulator it starts has its own port (`e2e/helpers/ports.js`: API 3011, app
  5183, DynamoDB Local 8010, ElasticMQ 9334, MinIO 9010, …), so a dev stack can
  stay up while it runs and nothing is shared with it. Its DynamoDB Local runs
  in memory, so every run starts from a freshly seeded `gnp-local-e2e` table and
  leaves nothing behind. Its MinIO keeps files in `backend/.local/minio-data-e2e/`
  and its SF311 fake logs to `backend/.local/sf311-requests-e2e.jsonl`. Setup
  resets the seeded code counters and clears that log. Only one suite can run at a time:
  a second one finds the ports taken and Playwright stops it before any test.
  See [ADR 0006](adr/0006-docker-free-local-dev-harness.md).
- Tests always get a **fresh browser context** (fresh IndexedDB), so each test
  re-runs the real site-code → device-registration flow; no shared login state.

### Accessibility scans (ramp-check)

`e2e/tests/a11y.e2e.spec.js` runs automated a11y checks via
[ramp-check](https://github.com/Mayor-s-Office-of-Innovation/ramp-check) (a git-pinned
dependency, see its README for the check catalog): axe with every WCAG A/AA finding
blocking, a reduced-motion audit (including view transitions and shadow roots), a
320px reflow check, a full keyboard audit, and a text-spacing check. Ten tests: the
app's five scanned states (code entry, bound home, capture view, site admin, home
history trays) × light/dark, under reduced-motion emulation.

| File | Does |
|---|---|
| `e2e/a11y-allowlist.json` | Exceptions: rule + target + reason + **expiry date**. An expired entry fails the run by name until removed. |
| `e2e/ramp-check.config.js` | The same states for ramp-check's CLI against a running `dev:remote` server: `npm run a11y:local -w e2e`, the designer's pass ([quickstart-design.md](./quickstart-design.md#accessibility-check-with-screenshots)). Writes `e2e/ramp-check-report/` with named screenshots. |

Notes:

- **Policy:** `wcag22-aa` — 2.2 A+AA blocks (stricter than the DOJ ADA Title II floor of
  2.1 AA); AAA findings (mainly the 7:1 `color-contrast-enhanced` rule) report as
  warnings and don't fail tests. A full AAA evaluation (2026-10-01) found the contrast
  rule is the only AAA gap — token updates pending design sign-off; everything else
  AAA-level passes.
- The suite also runs ramp-check's **keyboard audit** (full Tab traversal — reachability,
  visible focus, focus not obscured, no trap) and a **text-spacing check** (warns by
  default) on every scanned state, on top of axe/motion/reflow.
- **Seeing what a finding means:** every scanned state with findings gets a
  screenshot with each finding's element boxed and numbered, attached next to the
  JSON result. The `[n]` at the start of a finding line (test failure, `warn:` line)
  is its box. Run `npm run a11y:report -w e2e` to run only the a11y spec and open
  ramp-check's screenshot-first report (`e2e/ramp-check-report/`), followed by findings
  and then unused-exception notes. To demo just the home screen, use
  `npm run a11y:report -w e2e -- --grep 'a11y: bound home' --headed`.
  A caller-supplied `--reporter` replaces the default reporters and skips the
  automatic report viewer; for example, `npm run a11y:report -w e2e -- --reporter=dot`.
  The standard HTML reporter never opens automatically during this command.
  Stop local dev servers first; the suite starts its own isolated stack.
  The standard Playwright report is also generated: open it with
  `cd e2e && npx playwright show-report`. In CI each shard's report is in its
  `playwright-report-main-1` or `playwright-report-main-2` artifact on every run,
  pass or fail. UI-only test results are in `playwright-ui-results`.
  Blocking findings are red and numbered first, warnings
  (the AAA contrast gaps) blue. No flag is needed: ramp-check's default
  `screenshot` config captures any state with a blocking finding or a warning.
  To box only blocking findings add `screenshot: { warnings: false }` to
  `A11Y_CONFIG` in the spec; `{ mode: "off" }` disables the capture. Options are in
  ramp-check's `docs/config.md` under Screenshots.
- To see warnings for a state without failing it, use `a11y.scan()` instead of
  `a11y.check()` in the spec. For one-off audits of a behavior that needs an action
  (dialog open/close, focus placement, live-region announcements, form errors), use
  `ramp-check/patterns` (`dialogAudit`, `focusAfter`, `expectAnnouncement`,
  `formErrorAudit`) + `a11y.assert()`.
- ramp-check's README has the fixture/policy/allowlist/pattern docs; its repo also explains
  each check's seeded-defect test, proving every check fires.

CI runs the same suite in its own `e2e` job (Chromium only, one retry, trace
artifacts uploaded on failure) — see `.github/workflows/ci.yml`.

### Standard localhost site-admin dataset

`backend/fixtures/synthetic/site-admin-demo.csv` is the standard local site-admin
seed: 28 sites with synthetic contact identities. Names are labeled Sample Contact,
emails use `example.org`, and phones use the fictional `415-555-01xx` range.
Site and organization details are preserved; repeated contacts retain the same
synthetic identity across assignments. Set `LOCAL_SITE_ADMIN_SEED=true` in `.env.local` to use
it instead of the device-login sample sites. The API seeds a fresh database before
listening, using the normal CSV importer and creating its DPH/HSH departments.
A local seed marker prevents restarts from overwriting edits. This imports contacts
and assignments, but does not send invitations or create real Cognito accounts.

For an explicit reset, stop the API and worker while keeping the emulators running
(`npm run local:services -w backend`), then run:

```sh
npm run local:seed:admin -w backend -- --reset
```

This deletes and recreates only the configured `gnp-local-*` DynamoDB table.
It refuses non-loopback DynamoDB, SQS, or S3 endpoints. Storage objects are not
removed. Restart the backend afterward and refresh the dashboard. Without
`--reset`, the command seeds only if the marker is absent. To reload a changed
CSV, use the explicit reset command. Existing local databases are not sanitized
by changing this fixture; reset them explicitly to replace previously imported contacts. Leave `LOCAL_SITE_ADMIN_SEED` unset for the
original device-login fixtures used by the existing local/E2E harness.

### Insights test data (a synthetic year)

Insights pages need a year of records to test against. One command makes a
seeded year of synthetic staff-app records, writes them in the PITR export's
file format (`--via-dynamodb` loads and scans DynamoDB Local instead, which is
slow above a few dozen Sites), runs the real analytics
converter and the Insights projection, and checks the projection's totals
against what the generator meant to create:

```sh
npm run insights:data -w backend
# options: -- --sites 24 --seed 410 --out <empty folder> --keep --via-dynamodb
```

It starts its own disk-backed DynamoDB Local and a throwaway MinIO on ports 8461
and 9461 (set `INSIGHTS_DDB_PORT` / `INSIGHTS_S3_PORT` to move them), so the dev
stack's data is untouched. It needs Java 17+ and the binaries that
`npm run local:services -w backend` installs. Extracts land in
`backend/.local/insights-data/projection/` (`site_days`, `issues`,
`site_contacts`, `sites`, `checks`, `checks_owed` as Parquet, plus
`manifest.json`); `check.json` lists any total that differs, read back from the written Parquet. Each run replaces
its output folder, so `--out` refuses a folder this command didn't write.
`--keep` leaves the emulators running.

Sites follow the patterns a compliance manager looks for: steady Checks, missed
days and gaps, repeated severe Issues, late and overdue responses, Issues open
for months, missing contacts, mid-year openings and closures, and records with
no response time. Each Site but one has compliance terms, some with their own
number of Checks a day, and the run checks the Checks each Site owed every
month. Each task carries a real Guidance rule and its response
window, including "Call 911" rules with no window. The data spans both DST
changes. Names are numbered, emails use `example.org` and phones use the
`415-555-01xx` range kept for fiction.

The local API serves the Insights reporting endpoints (`/admin/v1/reporting/*`
and `/admin/v1/reports/*`) from that folder; set `INSIGHTS_PROJECTION_DIR` to
read another. Export and report files go to the local MinIO bucket
`gnp-local-insights-jobs` (or `INSIGHTS_JOBS_BUCKET`), and jobs run in the same
process. To time every endpoint against the year and check that Overview, the
Issues list and a CSV export agree:

```sh
npm run insights:load -w backend
# options: -- --copies 21 (about 500 Sites) --rounds 20 --parallel 10
```

To time the read design picked for Insights (DuckDB querying the Parquet
files per request) at larger sizes, with the cold time, warm time and peak
memory of each query in its own 2 GB Node process:

```sh
npm run insights:bench -w backend
# options: -- --sites 500,1000 --years 1,2 --runs 30
```

Sizes are copies of the `insights:data` Sites and year, built once into
`backend/.local/insights-bench/` and rebuilt when `insights:data` reruns.

Options:

- `--dir`: the `insights:data` output folder (default `backend/.local/insights-data`)
- `--sites`: Site counts, comma-separated (default 500,1000)
- `--years`: years of data, comma-separated (default 1,2)
- `--runs`: warm runs per query after the first answer (default 30)
- `--rebuild`: rebuild the sized files even if the input is unchanged
- `--json`: also write every result to this file

Columns:

- `cold ms`: process start to the first answer, including imports, opening the files and the query
- `peak RSS`: the process's peak resident memory, including DuckDB's native buffers
- `peak heap`: the largest V8 heap in use, sampled after each answer
- `warm p50` and `warm p95`: the median and 95th percentile time per answer over `--runs` answers in the same process (at most 5 for the export and report, which take seconds)
- `files MB`: bytes on disk of the files the query reads

### Compliance letter email testing

Saving perimeter-check terms snapshots the selected site manager as the email
recipient and the generating compliance user plus active linked provider managers
as CC recipients. The worker generates the PDF and submits it as an attachment.
Resend uses the original email snapshot and PDF, including the original recipients.
Successful transport acceptance is recorded as a numbered `LETTER_EMAIL#` item;
this is acceptance for delivery, not proof that the recipient read or received it.

With `LOCAL_API_PORT` set outside Lambda, delivery is captured in
`/tmp/good-neighbor-letter-emails` (override with `LOCAL_COMPLIANCE_EMAIL_DIR`).
Each job creates a JSON message preview and a PDF. No external mail is sent, and
the dashboard labels these history entries “Local preview”.

A transport timeout can mean an email was already accepted. Such attempts are
marked uncertain and are not sent again automatically. Check provider logs and
recipients before explicitly resending; the worker queue/DLQ retains failed jobs.
If acceptance was persisted but the history update failed, retrying the job only
completes history without another email. Legacy letters created before email
snapshots were introduced must be regenerated before they can be emailed.

Deployment includes the resend API route and worker mail permissions/environment.
Ending a check period moves the current letter into history and clears the current
terms pointer so queued generation cannot restore it.

### Issue update dialog recovery tests

Run `npm run test:updates:ui` for the isolated Chromium and WebKit suite. It
starts Vite on port 5179 and mocks all API requests; it does not need the local
backend or change live data. Playwright browser binaries must already be
available (the CI Playwright image includes both). To use installed Google Chrome
locally, set `UPDATE_TEST_CHROME=1`.

The suite covers the timeline action controls, preserving the native modal when
selecting a photo, keyboard dismissal and accessibility, cancelling a stalled
upload, and retrying an uncertain save. Controller tests also advance the
120-second foreground-save deadline and check that late upload results cannot
save a cancelled draft.

The lazy task-update bundle has a 6.8 kB Brotli budget, including cancellation,
progress feedback, and stable native-dialog rendering. No new runtime dependency
is required for this flow.

Perimeter retry and connectivity scenarios (Chromium and WebKit, local mocked
API with real browser storage and recovery services):

```sh
npm run test:recovery:ui
```

This suite starts only Vite on port 5182 and runs two workers. Each test uses
`e2e/helpers/recovery-test.js`: telemetry is disabled with the app's existing
opt-outs, and any API request without an explicit mock fails the test with its
method and path.
Use the managed `page` / `context` fixtures (and `test.use` for browser options)
so new pages and unload requests remain inside the mocks. Do not start a backend
to make this suite pass.

The recovery scenarios advance Playwright's browser clock through the health
backoff while retaining real probes, queue recovery, uploads and IndexedDB writes.
The console lists each test and its duration; the JSON timing report is saved to
`e2e/test-results/recovery-results.json` and included in CI's `playwright-ui-results`
artifact. Run with `-- --workers=1` to diagnose ordering or resource contention.


### Real-device testing through ngrok (local harness only)

The phone must reach both the frontend/API and local photo storage through the
HTTPS tunnel. A plain backend start signs uploads for localhost, which refers
back to the phone when opened there.

1. Start the frontend with `npm run dev:frontend`.
2. Start `ngrok http http://127.0.0.1:5173`.
3. Stop any already-running local backend stack, then run `npm run dev:ngrok`
   instead of `npm run dev`.
4. Open the tunnel URL on the phone. After switching an existing session from
   the plain local backend, reload the app without clearing its saved data so
   previously queued uploads can obtain reachable upload URLs.

`dev:ngrok` reads the local ngrok inspector, selects the HTTPS tunnel targeting
port 5173, and supplies `S3_PUBLIC_PRESIGN_ENDPOINT` only to the local backend
processes it starts. It requires a loopback `AWS_ENDPOINT_URL_S3` for MinIO and
refuses unrelated or ambiguous tunnels. It does not edit `.env.local`, change
ordinary local development, or affect deployed dev/prod. Restart this command
if the tunnel URL changes. Keep the tunnel and frontend running while testing.

### Repair local MOICHL Manage access

After enrolling a local City Hall manager with `MOICHL`, run
`npm run local:seed:manager -w backend` to add canonical membership, binding,
and physical-device records for active legacy City Hall manager devices. Reopen
Manage access afterward. The repair requires localhost emulators and a
`gnp-local-*` table; it preserves session generations and skips existing canonical
bindings and revoked/suspended devices. It also backfills the Site email assignment
and global recovery-directory pointer for existing active fixture memberships,
refusing conflicting identities. Existing active memberships are repaired even
when every device is revoked; device status and session generations remain
unchanged. It does not reset login-code usage.
