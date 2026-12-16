import { test, expect } from "../helpers/recovery-test.js";
import AxeBuilder from "@axe-core/playwright";
import { t } from "../helpers/i18n.js";

const harness = `<!doctype html><html lang="en"><head><title>Perimeter recovery test</title></head>
<body><main id="view"><section><h1>Perimeter recovery</h1><button id="capture">Capture example photo</button><h2>Results</h2><div id="cards"></div></section></main>
<script type="module">
import '/src/styles/tokens.css'; import '/src/styles/base.css';
import * as state from '/src/state/check-session.js';
import {setSite,saveDraft} from '/src/db.js';
import {analyzeEvidenceItem,retryEvidenceItem,EVIDENCE_SETTLED_EVENT} from '/src/services/photo-analysis.js';
import {startCheckSubmissionRecovery,resumeCheckSubmissions} from '/src/services/check-submissions.js';
import {analysisCards} from '/src/components/analysis-results.templates.js';
import {startHealthMonitoring} from '/src/services/backend-health.js';
await setSite('Example site',{siteId:'example',deviceId:'synthetic-device',token:'synthetic-test-token'});
await state.loadDraft('perimeter');
if(!state.getCurrentCheck()) state.startCheck('example');
const render=()=>{const check=state.getCurrentCheck(); document.querySelector('#cards').innerHTML=check.items.flatMap(item=>analysisCards(item,check.id)).join('');};
state.onCheckSessionChange(render); render();
document.querySelector('#capture').onclick=()=>{const item=state.addItem({kind:'photo',dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII='}); analyzeEvidenceItem(item.id);};
document.querySelector('#cards').onclick=(event)=>{const button=event.target.closest('[data-analysis-action="retry"]'); if(button&&retryEvidenceItem(button.closest('[data-item-id]').dataset.itemId)) button.disabled=true;};
const recoveryTest = {state, saveDraft, analyzeEvidenceItem, resumeCheckSubmissions, settled:0};
window.addEventListener(EVIDENCE_SETTLED_EVENT, () => recoveryTest.settled++);
/** @type {any} */ (window).recoveryTest=recoveryTest;
if (window.deferUploads) await resumeCheckSubmissions({uploads:false});
else startCheckSubmissionRecovery();
startHealthMonitoring(); /** @type {any} */ (window).ready=true;
</script></body></html>`;

function createServer() {
  return {
    interrupted: false,
    complete: false,
    loseNextUploadReply: false,
    uploads: 0,
    stored: new Set(),
    active: 0,
    peak: 0,
    artifacts: new Map(),
    reservations: new Map(),
    registrations: 0,
    completions: /** @type {{completedAt: string}[]} */ ([]),
  };
}

/** @param {import("@playwright/test").Page} page */
async function setup(page, server = createServer()) {
  await page.route("**/__recovery_test", (route) =>
    route.fulfill({ contentType: "text/html", body: harness }),
  );
  // The real shell starts health monitoring. Its probes must stay inside this
  // synthetic backend too, rather than reaching a developer's local API.
  await page.route("**/health", (route) =>
    server.interrupted
      ? route.abort("internetdisconnected")
      : route.fulfill({ json: { ok: true } }),
  );
  await page.route("http://127.0.0.1:5182/", (route) =>
    server.interrupted
      ? route.abort("internetdisconnected")
      : route.fulfill({ status: 200, body: "" }),
  );
  await page.route("**/synthetic-upload/*", async (route) => {
    if (server.interrupted) return route.abort("internetdisconnected");
    server.active++;
    server.peak = Math.max(server.peak, server.active);
    await new Promise((resolve) => setTimeout(resolve, 100));
    server.stored.add(
      new URL(route.request().url()).pathname.split("/").at(-1),
    );
    server.uploads++;
    server.active--;
    if (server.loseNextUploadReply) {
      server.loseNextUploadReply = false;
      return route.abort("internetdisconnected");
    }
    await route.fulfill({ status: 200, body: "" });
  });
  await page.route("**/v1/**", async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    if (["/v1/client-errors", "/v1/client-events"].includes(path))
      return route.fallback();
    if (server.interrupted) return route.abort("internetdisconnected");
    if (request.method() === "POST" && path === "/v1/checks")
      return route.fulfill({ json: {} });
    if (
      request.method() === "POST" &&
      /^\/v1\/checks\/[^/]+\/complete$/.test(path)
    ) {
      server.completions.push(request.postDataJSON());
      return route.fulfill({ json: {} });
    }
    if (path.endsWith("artifacts:presign")) {
      const body = request.postDataJSON();
      if (!server.reservations.has(body.uploadRequestId))
        server.reservations.set(
          body.uploadRequestId,
          `artifact-${server.reservations.size + 1}`,
        );
      const artifactId = server.reservations.get(body.uploadRequestId);
      return route.fulfill({
        json: {
          artifactId,
          s3Key: `synthetic/${artifactId}`,
          uploadUrl: `http://127.0.0.1:5182/synthetic-upload/${artifactId}`,
          uploadHeaders: {},
        },
      });
    }
    if (path.endsWith("/artifacts")) {
      const body = request.postDataJSON();
      if (body.s3Key && !server.stored.has(body.artifactId))
        return route.fulfill({
          status: 409,
          json: { error: "media_upload_missing" },
        });
      server.artifacts.set(body.artifactId, body);
      server.registrations++;
      return route.fulfill({
        status: 202,
        json: { artifactId: body.artifactId, status: "queued" },
      });
    }
    if (path === "/v1/assessments:evaluate")
      return route.fulfill({
        json: { assessment: {}, conditions: [], tasks: [] },
      });
    if (request.method() === "GET" && /^\/v1\/checks\/[^/]+$/.test(path))
      return route.fulfill({
        json: {
          check: {},
          artifacts: [...server.artifacts.values()],
          analyses: [...server.artifacts.keys()]
            .filter((id, index) => server.complete || index === 0)
            .map((artifactId) => ({
              artifactId,
              status: "analyzed",
              concerns: [],
            })),
        },
      });
    return route.fallback();
  });
  await page.goto("/__recovery_test");
  await page.waitForFunction(() => /** @type {any} */ (window).ready);
  return server;
}

/** @param {import("@playwright/test").Page} page */
async function statuses(page) {
  return page.evaluate(() =>
    /** @type {any} */ (window).recoveryTest.state
      .getCurrentCheck()
      .items.map((/** @type {any} */ item) => item.analysis.status),
  );
}

test("a stored photo with a lost PUT reply is verified without retransmitting bytes", async ({
  page,
}) => {
  await page.clock.install();
  const server = await setup(page);
  server.complete = true;
  server.loseNextUploadReply = true;
  await page.locator("#capture").click();
  await expect.poll(() => statuses(page)).toEqual(["waiting"]);
  // Exercise the real scheduled health probe without sleeping for its backoff.
  await page.clock.fastForward(30_001);
  await expect.poll(() => statuses(page)).toEqual(["analyzed"]);
  expect(server.uploads).toBe(1);
  expect(server.stored.size).toBe(1);
  expect(server.registrations).toBe(1);
});

for (const outcome of [
  "finishes",
  "finishes before the first retry",
  "closes",
  "closes after registration",
  "replaces the draft",
]) {
  test(`a second tab recovers queued text safely when the first tab ${outcome}`, async ({
    page,
    context,
  }) => {
    await page.clock.install();
    const server = await setup(page);
    server.complete = true;
    // Pause after the mock responds, so closing the tab leaves no outstanding
    // routes. The client holds its real Web Lock but has no text artifact ID.
    await page.evaluate(async (pausePoll) => {
      const test = /** @type {any} */ (window).recoveryTest;
      const { state, analyzeEvidenceItem } = test;
      const original = window.fetch;
      const paused = new Promise((resolve) => {
        window.fetch = async (...args) => {
          const response = await original(...args);
          const path = new URL(response.url).pathname;
          if (path === "/v1/checks") {
            resolve(true);
            await new Promise((resume) => {
              test.resume = resume;
            });
          } else if (pausePoll && /^\/v1\/checks\/[^/]+$/.test(path)) {
            test.polling = true;
            await new Promise(() => {});
          }
          return response;
        };
      });
      const item = state.addItem({
        kind: "text",
        text: "Synthetic description near the entrance",
      });
      analyzeEvidenceItem(item.id);
      await paused;
    }, outcome === "closes after registration");
    const other = await context.newPage();
    const deferred = outcome === "finishes before the first retry";
    if (deferred)
      await other.addInitScript(() => {
        /** @type {any} */ (window).deferUploads = true;
      });
    await setup(other, server);
    const settled = () =>
      other.evaluate(() => /** @type {any} */ (window).recoveryTest.settled);
    await expect.poll(settled).toBe(deferred ? 0 : 1);
    expect(await statuses(other)).toEqual(["queued"]);
    expect(server.registrations).toBe(0);

    const finishes = deferred || outcome === "finishes";
    if (finishes || outcome === "closes after registration")
      await page.evaluate(() =>
        /** @type {any} */ (window).recoveryTest.resume(),
      );
    if (outcome === "closes after registration") {
      // Closing while polling must retain the registered artifact's identity.
      await page.waitForFunction(
        () => /** @type {any} */ (window).recoveryTest.polling,
      );
      expect(server.registrations).toBe(1);
      await page.close();
    } else if (finishes) {
      await expect.poll(() => statuses(page)).toEqual(["analyzed"]);
      await page.evaluate(async () => {
        const { state, saveDraft } = /** @type {any} */ (window).recoveryTest;
        state.addItem({
          kind: "text",
          text: "Newer evidence saved in the first tab",
        });
        await saveDraft(state.getCurrentCheck());
      });
    } else {
      if (outcome === "replaces the draft")
        await page.evaluate(async () => {
          const { state, saveDraft } = /** @type {any} */ (window).recoveryTest;
          state.startCheck("example");
          await saveDraft(state.getCurrentCheck());
        });
      await page.close();
    }

    // Wait for the actual retry to settle before checking both tabs' writes.
    await other.clock.fastForward(61_000);
    await expect.poll(settled).toBe(deferred ? 1 : 2);
    const saved = await other.evaluate(async () => {
      const dbPath = "/src/db.js";
      const { getDraft } = await import(dbPath);
      const draft = await getDraft("perimeter");
      return {
        count: draft.items.length,
        artifactId: draft.items[0]?.analysis.artifactId,
        extra: draft.items[1]?.text,
      };
    });
    if (outcome === "replaces the draft") {
      expect(server.registrations).toBe(0);
      expect(saved.count).toBe(0);
      return;
    }
    expect(server.registrations).toBe(1);
    expect(saved.artifactId).toBe([...server.artifacts.keys()][0]);
    expect(saved.extra).toBe(
      finishes ? "Newer evidence saved in the first tab" : undefined,
    );
    expect(await statuses(other)).toEqual(
      finishes ? ["analyzed", "idle"] : ["analyzed"],
    );
    if (outcome === "finishes") {
      // The other tab now holds an idle copy of the added evidence. Its next
      // retry must also see the upload that finishes between timer ticks.
      await page.evaluate(() => {
        const { state, analyzeEvidenceItem } = /** @type {any} */ (window)
          .recoveryTest;
        analyzeEvidenceItem(state.getCurrentCheck().items[1].id);
      });
      await expect.poll(() => statuses(page)).toEqual(["analyzed", "analyzed"]);
      await other.clock.fastForward(61_000);
      await expect.poll(settled).toBe(3);
      expect(server.registrations).toBe(2);
      expect(await statuses(other)).toEqual(["analyzed", "analyzed"]);
    }
  });
}

test("finishes a background check as soon as a pending deletion settles", async ({
  page,
}) => {
  const server = await setup(page);
  server.artifacts.set("keep", { artifactId: "keep" });
  server.artifacts.set("remove", { artifactId: "remove" });
  await page.route("**/v1/checks/*/artifacts/remove", (route) => {
    server.artifacts.delete("remove");
    return route.fulfill({ json: { status: "deleted" } });
  });
  const finished = await page.evaluate(async () => {
    const { state, resumeCheckSubmissions } = /** @type {any} */ (window)
      .recoveryTest;
    const analysisPath = "/src/services/photo-analysis.js";
    const submitPath = "/src/services/submit-check.js";
    const { removeEvidenceItem } = await import(analysisPath);
    const { finalizeCaptureScorecardInBackground } = await import(submitPath);
    await resumeCheckSubmissions();
    state.addItem({
      kind: "text",
      text: "Surviving evidence at the entrance",
      analysis: { status: "analyzed", artifactId: "keep" },
    });
    const item = state.addItem({
      kind: "text",
      text: "Evidence to remove",
      analysis: {
        status: "failed",
        artifactId: "remove",
        recovery: { state: "manual" },
      },
    });
    const deleting = removeEvidenceItem(item.id);
    const check = state.markCaptureComplete();
    const started = finalizeCaptureScorecardInBackground(check.id);
    state.startCheck("example");
    await deleting;
    return {
      started: Boolean(started),
      submittedAt: check.submittedAt,
      id: check.id,
    };
  });
  expect(finished.started).toBe(false);
  expect([...server.artifacts.keys()]).toEqual(["keep"]);
  await expect
    .poll(() =>
      page.evaluate(
        (id) =>
          /** @type {any} */ (window).recoveryTest.state.getCheck(id)
            ?.scorecardDone,
        finished.id,
      ),
    )
    .toBe(true);
  expect(server.completions).toEqual([{ completedAt: finished.submittedAt }]);
});

test("Retry saving resumes automatically after a temporary scorecard failure", async ({
  page,
}) => {
  await page.clock.install();
  const server = await setup(page);
  server.artifacts.set("saved", { artifactId: "saved" });
  await page.route(
    "**/v1/checks/paused/complete",
    (route) =>
      route.fulfill({
        status: 429,
        headers: { "retry-after": "4" },
        json: { error: "busy" },
      }),
    { times: 1 },
  );
  const submittedAt = "2026-08-27T00:21:00.000Z";
  await page.evaluate(async (submittedAt) => {
    const modulePath = "/src/db.js";
    const { saveFinishedCheck } = await import(modulePath);
    await saveFinishedCheck({
      id: "paused",
      siteId: "example",
      status: "capture-complete",
      submittedAt,
      finalizationRecovery: { stage: "complete", state: "manual", attempts: 3 },
      items: [
        {
          id: "item",
          kind: "text",
          text: "Example litter by the entrance",
          upload: { status: "uploaded", artifactId: "saved" },
          analysis: { status: "analyzed", artifactId: "saved" },
        },
      ],
    });
    await /** @type {any} */ (window).recoveryTest.resumeCheckSubmissions();
  }, submittedAt);
  const notice = page.locator('[data-operation-error="check-save:paused"]');
  await notice.getByRole("button", { name: t("notice.retrySaving") }).click();
  await expect(notice).toHaveCount(0);
  const check = () =>
    page.evaluate(() =>
      /** @type {any} */ (window).recoveryTest.state.getCheck("paused"),
    );
  expect((await check()).finalizationRecovery.state).toBe("scheduled");
  // No reload, visibility change, or second user action to wake the queue.
  await page.clock.fastForward(4_001);
  await expect.poll(async () => (await check()).scorecardDone).toBe(true);
  expect(server.completions).toEqual([{ completedAt: submittedAt }]);
});

test("reopening a legacy finished check registers its saved upload exactly once", async ({
  page,
}) => {
  const server = await setup(page);
  server.stored.add("saved-photo");
  const submittedAt = "2026-08-27T00:21:00.000Z";
  await page.evaluate(async (submittedAt) => {
    const modulePath = "/src/db.js";
    const { saveFinishedCheck } = await import(modulePath);
    // The old place-based format kept the photo inline, without a recovery record.
    const item = {
      id: "item-1",
      kind: "photo",
      dataUrl: "data:image/png;base64,AA==",
      uploadedAt: submittedAt,
      upload: {
        status: "uploading",
        artifactId: "saved-photo",
        s3Key: "synthetic/saved-photo",
        bytesUploaded: true,
      },
      analysis: { status: "queued" },
    };
    await saveFinishedCheck({
      id: "legacy",
      siteId: "example",
      status: "capture-complete",
      submittedAt,
      remoteStarted: true,
      places: { entrance: { items: [item] } },
      placeOrder: ["entrance"],
    });
  }, submittedAt);
  await page.reload();
  await page.waitForFunction(
    () =>
      /** @type {any} */ (window).recoveryTest?.state.getCheck("legacy")
        ?.scorecardDone,
  );
  expect(server.reservations.size).toBe(0);
  expect(server.uploads).toBe(0);
  expect([...server.artifacts.keys()]).toEqual(["saved-photo"]);
  expect(server.registrations).toBe(1);
  expect(server.completions).toEqual([{ completedAt: submittedAt }]);
});

test("Wi-Fi to shaky cellular to offline recovers photos without manual retries", async ({
  page,
  context,
}) => {
  await page.clock.install();
  const server = await setup(page);
  for (let i = 0; i < 4; i++) await page.locator("#capture").click();
  await expect.poll(() => statuses(page)).toContain("analyzed");
  server.interrupted = true;
  for (let i = 0; i < 2; i++) await page.locator("#capture").click();
  await expect
    .poll(
      async () =>
        (await statuses(page)).filter(
          (/** @type {string} */ status) => status === "waiting",
        ).length,
    )
    .toBeGreaterThan(0);
  await expect(page.locator('[data-analysis-action="retry"]')).toHaveCount(0);
  // Let every interrupted upload/poll record its failure before restoring the
  // mock network and advancing time. Otherwise a late failure can arrive after
  // the recovery probe and require another backoff, especially in WebKit.
  await expect
    .poll(async () =>
      (await statuses(page)).every((/** @type {string} */ status) =>
        ["analyzed", "waiting"].includes(status),
      ),
    )
    .toBe(true);
  await expect.poll(() => server.active).toBe(0);
  server.interrupted = false;
  server.complete = true;
  // Advance the backoff, retaining the real health probe and connectionretry
  // event. No manual retry or direct queue invocation announces reconnection.
  await page.clock.fastForward(30_001);
  await expect.poll(() => statuses(page)).toEqual(Array(6).fill("analyzed"));
  expect(server.uploads).toBe(6);
  expect(server.peak).toBeLessThanOrEqual(2);
  await context.setOffline(true);
  await page.locator("#capture").click();
  await expect(page.locator("#cards")).toContainText(t("notice.savedOnPhone"));
  await expect(page.locator('[data-analysis-action="retry"]')).toHaveCount(0);
  await context.setOffline(false);
  await page.evaluate(() =>
    /** @type {any} */ (window).recoveryTest.resumeCheckSubmissions(),
  );
  await expect.poll(() => statuses(page)).toEqual(Array(7).fill("analyzed"));
  expect(server.uploads).toBe(7);
  expect(server.registrations).toBe(7);
});

test("an exhausted retry survives reload and offline waiting, then repeated activation starts one upload", async ({
  page,
  context,
}) => {
  const server = await setup(page);
  server.complete = true;
  await page.evaluate(async () => {
    const { state, saveDraft } = /** @type {any} */ (window).recoveryTest;
    const item = state.addItem({
      kind: "photo",
      dataUrl: "data:image/png;base64,AA==",
    });
    state.updateItemAnalysis(item.id, {
      status: "failed",
      localSaveConfirmed: true,
      recovery: { stage: "upload", state: "manual", attempts: 3 },
      failure: { leg: "upload" },
    });
    await saveDraft(state.getCurrentCheck());
  });
  await page.reload();
  await page.waitForFunction(() => /** @type {any} */ (window).ready);
  await expect(page.locator('[data-analysis-action="retry"]')).toBeEnabled();
  expect(server.uploads).toBe(0);
  await page.screenshot({
    path: `/tmp/gnp-recovery-${test.info().project.name}-manual.png`,
  });
  await context.setOffline(true);
  await page.evaluate(() =>
    /** @type {any} */ (window).recoveryTest.state.updateItemAnalysis(
      /** @type {any} */ (window).recoveryTest.state.getCurrentCheck().items[0]
        .id,
      {},
    ),
  );
  await expect(page.locator('[data-analysis-action="retry"]')).toHaveCount(0);
  await context.setOffline(false);
  await page.evaluate(() =>
    /** @type {any} */ (window).recoveryTest.state.updateItemAnalysis(
      /** @type {any} */ (window).recoveryTest.state.getCurrentCheck().items[0]
        .id,
      {},
    ),
  );
  const retry = page.locator('[data-analysis-action="retry"]');
  await retry.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect.poll(() => statuses(page)).toEqual(["analyzed"]);
  expect(server.uploads).toBe(1);
  expect(
    (await new AxeBuilder({ page }).include("#view").analyze()).violations,
  ).toEqual([]);
});

test("finishing queued device writes cannot erase the next capture or resurrect its old draft", async ({
  page,
}) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const { state } = /** @type {any} */ (window).recoveryTest;
    const modulePath = "/src/db.js";
    const db = await import(modulePath);
    const previous = state.getCurrentCheck();
    for (let i = 0; i < 8; i++)
      state.addItem({ kind: "text", text: "Synthetic capture evidence" });
    state.markCaptureComplete({ expectedArtifacts: 8 });
    const next = state.startCheck("example");
    await db.saveDraft(next);
    // Let the queued scoped draft clear finish as well.
    await db.clearDraft({
      flowType: "perimeter",
      siteId: "example",
      checkId: previous.id,
    });
    const draft = await db.getDraft("perimeter");
    const finished = await db.listFinishedChecks("example");
    return {
      expected: next.id,
      draft: draft.id,
      finished: finished.find(
        (/** @type {any} */ check) => check.id === previous.id,
      )?.items.length,
    };
  });
  expect(result.draft).toBe(result.expected);
  expect(result.finished).toBe(8);
});
