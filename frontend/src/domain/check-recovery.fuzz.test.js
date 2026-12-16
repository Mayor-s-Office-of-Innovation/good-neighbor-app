import assert from "node:assert/strict";
import { it } from "vitest";
import { many, one, whole } from "../test-support/fuzz.js";
import { nextRecoveryDelay } from "./check-recovery.js";
import { finishCapture, transitionCheck } from "./check-workflow.js";
import { transitionEvidence, transitionRemoval } from "./evidence.js";
import { transitionScorecard } from "./scorecard.js";

const siteId = "site-a";
const photo = (id) => ({
  id,
  kind: "photo",
  media: { key: "synthetic" },
  analysis: { status: "waiting" },
});

/**
 * Apply the same patches as the device. Keep server facts and outstanding
 * requests separate, so a reload loses only the latter. Each numbered event
 * delivers one result to a request that must have actually been started.
 * @param {{events: string[], count: number, deleting?: boolean}} input
 */
function run({ events, count, deleting }) {
  /** @type {import("./check-recovery.js").RecoveryCheck} */
  let check = {
    id: "check",
    siteId,
    status: "in-progress",
    items: Array.from({ length: count }, (_, i) => photo(String(i))),
  };
  const context = { nowMs: 100_000, boundSiteId: siteId, online: false };
  const activeItems = new Set();
  const uploaded = new Set();
  const registered = new Set();
  const analyzed = new Set();
  const retryAt = new Map();
  if (deleting) {
    check.items.push({
      id: "old",
      kind: "text",
      deletionPending: true,
      analysis: { status: "analyzed", artifactId: "old" },
    });
    registered.add("old");
    analyzed.add("old");
  }
  let submittedAt;
  let attempts = 0;
  /** @type {import("./scorecard.js").Attempt | null} */
  let score = null;

  /**
   * @param {import("./evidence.js").Evidence} item
   * @param {import("./evidence.js").EvidenceEvent} event
   */
  function send(item, event) {
    const step = transitionEvidence(item, event, context.nowMs);
    Object.assign(item, step.patch);
    return step.action;
  }

  /** @param {"resume" | "settled" | "manual"} event */
  function pass(event) {
    const { evidence, scorecard } = transitionCheck(check, event, {
      ...context,
      activeItems,
      scorecardActive: Boolean(score),
    });
    const connected = context.online && context.boundSiteId === siteId;
    for (const { item, action } of evidence) {
      const { id } = item;
      assert(connected && event === "resume" && !activeItems.has(id));
      activeItems.add(id);
      if (id === "old") {
        assert.equal(action, "delete");
        continue;
      }
      assert.equal(action, "analyze");
      assert(!analyzed.has(id));
      assert(context.nowMs >= (retryAt.get(id) ?? 0));
      assert.equal(send(item, { type: "start", manual: false }), "transfer");
      assert.equal(
        send(item, { type: "header" }),
        registered.has(id) ? "save" : "photo",
      );
      if (registered.has(id))
        assert.equal(send(item, { type: "saved", artifactId: id }), "observe");
    }
    if (score) assert.equal(scorecard.action, "reuse");
    else if (scorecard.action === "checkpoint") {
      assert(connected && submittedAt && !check.scorecardDone);
      assert(
        !activeItems.size && !check.items.some((item) => item.deletionPending),
      );
      assert.equal(registered.size, check.items.length);
      assert.deepEqual(analyzed, registered);
      if (attempts === 4) assert.equal(event, "manual");
      attempts++;
      check.finalizationRecovery = scorecard.recovery;
      const poll = transitionScorecard(
        scorecard,
        { type: "succeeded" },
        { ...context, check },
      );
      assert(poll.action === "poll");
      assert.equal(poll.expectedArtifacts, registered.size);
      const request = transitionScorecard(
        poll,
        { type: "succeeded" },
        { ...context, check },
      );
      assert(request.action === "complete");
      assert.equal(request.originSiteId, siteId);
      assert.equal(request.completedAt, submittedAt);
      score = request;
    } else assert.equal(scorecard.action, "wait");

    const delay = nextRecoveryDelay([check], context);
    if (context.boundSiteId !== siteId || check.scorecardDone)
      assert.equal(delay, null);
    else if (!context.online && delay !== null) assert.equal(delay, 60_000);
  }

  for (const [index, step] of events.entries()) {
    try {
      const [event, id] = step.split(" ");
      const item = check.items.find((entry) => entry.id === id);
      if (id) assert(item && activeItems.has(id));
      switch (event) {
        case "reload":
          check = structuredClone(check);
          activeItems.clear();
          score = null;
          break;
        case "finish":
          submittedAt = new Date(context.nowMs).toISOString();
          Object.assign(
            check,
            finishCapture(check, { submissionKind: "check" }, context.nowMs),
          );
          break;
        case "offline":
          context.online = false;
          break;
        case "online":
          context.online = true;
          break;
        case "unbind":
          context.boundSiteId = "";
          break;
        case "switch":
          context.boundSiteId = "site-b";
          break;
        case "return":
          context.boundSiteId = siteId;
          break;
        case "upload":
          assert(!uploaded.has(id));
          uploaded.add(id);
          assert.equal(
            send(item, {
              type: "checkpoint",
              upload: { artifactId: id, bytesUploaded: true },
            }),
            "save",
          );
          break;
        case "register":
          assert(uploaded.has(id) && !registered.has(id));
          assert.deepEqual(item.upload, {
            status: "uploading",
            artifactId: id,
            bytesUploaded: true,
          });
          registered.add(id);
          assert.equal(
            send(item, { type: "registered", upload: { artifactId: id } }),
            "save",
          );
          assert.equal(
            send(item, { type: "saved", artifactId: id }),
            "observe",
          );
          break;
        case "analyze":
          assert(registered.has(id) && !analyzed.has(id));
          assert.equal(
            send(item, {
              type: "analysis",
              result: { artifactId: id, status: "analyzed" },
            }),
            "evaluate",
          );
          assert.equal(
            send(item, {
              type: "guidance",
              checkId: check.id,
              assessment: {},
              conditions: [],
              tasks: [],
            }),
            "done",
          );
          analyzed.add(id);
          activeItems.delete(id);
          break;
        case "delete":
          assert.equal(
            transitionRemoval(
              { artifactId: id, replay: true },
              { type: "deleted" },
            ),
            "remove",
          );
          registered.delete(id);
          analyzed.delete(id);
          check.items.splice(check.items.indexOf(item), 1);
          activeItems.delete(id);
          break;
        case "timeout":
          assert.equal(
            send(item, {
              type: "failed",
              error: {
                leg: registered.has(id) ? "observe" : "upload",
                status: 503,
              },
              online: true,
              startedAt: context.nowMs,
              sample: 0.5,
            }),
            "stop",
          );
          retryAt.set(id, context.nowMs + 2000);
          activeItems.delete(id);
          break;
        case "early":
          context.nowMs += 1999;
          assert.equal(nextRecoveryDelay([check], context), 1000);
          break;
        case "due":
          context.nowMs++;
          break;
        case "save-failed": {
          assert(score);
          const next = transitionScorecard(
            score,
            { type: "failed", error: { status: 503 }, sample: 0.5 },
            { ...context, check },
          );
          assert(next.action === "recover");
          check.finalizationRecovery = next.recovery;
          score = null;
          break;
        }
        case "advance":
          context.nowMs += 10_000;
          break;
        case "complete":
          assert(score);
          assert.equal(
            transitionScorecard(
              score,
              { type: "succeeded" },
              { ...context, check },
            ).action,
            "finish",
          );
          check.scorecardDone = true;
          score = null;
          break;
      }
      if (event === "manual") pass("manual");
      else if (
        ["settled", "analyze", "delete", "timeout", "finish"].includes(event)
      )
        pass("settled");
      else pass("resume");
    } catch (error) {
      error.message = `Step ${index + 1}: ${events.slice(0, index + 1).join(" → ")}\n${error.message}`;
      throw error;
    }
  }
  assert(check.scorecardDone);
  assert.equal(
    attempts,
    1 + events.filter((event) => event === "save-failed").length,
  );
}

it("resumes a stored upload after reopening offline and coalesces two wake-ups", () => {
  run({
    count: 1,
    events: [
      "finish",
      "reload",
      "online",
      "upload 0",
      "reload",
      "register 0",
      "analyze 0",
      "wake",
      "wake",
      "complete",
      "wake",
    ],
  });
});

it("recovers across interruptions with interleaved uploads, deletion and scorecard retries", () => {
  many((random) => {
    const count = 2 + whole(random, 4);
    const deleting = random() < 0.5;
    const queues = Array.from({ length: count }, (_, i) => [
      `upload ${i}`,
      `register ${i}`,
      `analyze ${i}`,
    ]);
    if (deleting) queues.push(["delete old"]);
    const events = ["online"];
    // Vary response order across items while preserving each item's own order.
    while (queues.length) {
      const i = whole(random, queues.length);
      events.push(queues[i].shift());
      if (!queues[i].length) queues.splice(i, 1);
    }
    events.splice(whole(random, events.length + 1), 0, "finish");
    const before = one(
      random,
      events.filter((event) => /^(upload|register|analyze) /.test(event)),
    );
    const id = before.split(" ")[1];
    const pause = one(random, [
      ["offline", "reload", "online"],
      ["offline", "reload", "unbind", "online", "switch", "return"],
      [`timeout ${id}`, "offline", "reload", "online", "early", "due"],
      ["reload", "wake"],
    ]);
    events.splice(events.indexOf(before), 0, ...pause);
    events.splice(whole(random, events.length + 1), 0, "settled");
    const failures = whole(random, 5);
    for (let i = 0; i < failures; i++) events.push("save-failed", "advance");
    if (failures === 4) events.push("manual");
    events.push("wake", "complete", "reload", "wake");
    return { events, count, deleting };
  }, run);
});

it("counts only surviving registrations after deletion or repair", () => {
  many(
    (random) => ({
      saved: whole(random, 4),
      rejected: random() < 0.5,
      registered: random() < 0.5,
      blocked: random() < 0.5,
    }),
    ({ saved, rejected, registered, blocked }) => {
      const context = { nowMs: 1000, boundSiteId: siteId, online: true };
      const others = Array.from({ length: saved }, (_, i) => ({
        id: String(i),
        kind: "text",
        analysis: { status: "analyzed", artifactId: String(i) },
      }));
      const item = {
        ...photo("photo"),
        deletionPending: true,
        upload: {
          status: registered ? "uploaded" : "uploading",
          artifactId: "reserved",
        },
        analysis: blocked
          ? { status: "failed", recovery: { state: "blocked" } }
          : { status: "analyzed" },
      };
      const check = {
        id: "check",
        siteId,
        status: "capture-complete",
        items: [...others, item],
      };
      const pending = transitionCheck(check, "resume", context);
      assert.equal(pending.scorecard.action, "wait");
      assert.deepEqual(pending.evidence, [{ item, action: "delete" }]);
      const action = transitionRemoval(
        { artifactId: "reserved" },
        rejected
          ? { type: "failed", error: { status: 409 } }
          : { type: "deleted" },
      );
      if (action === "remove") check.items.pop();
      else if (action === "restore") item.deletionPending = false;
      else assert.fail(action);

      // The item can leave the list before the durable save completes.
      const saving = transitionCheck(check, "resume", {
        ...context,
        removalPending: true,
        activeItems: new Set([item.id]),
      });
      assert.equal(saving.scorecard.action, "wait");
      assert.deepEqual(saving.evidence, []);
      if (rejected && !registered && !blocked) {
        const repair = transitionCheck(check, "resume", context);
        assert.equal(repair.scorecard.action, "wait");
        assert.deepEqual(repair.evidence, [{ item, action: "analyze" }]);
        const found = transitionEvidence(
          item,
          {
            type: "lookup",
            artifacts: [{ artifactId: "reserved" }],
          },
          context.nowMs,
        );
        Object.assign(item, found.patch);
      }
      const expected = saved + Number(rejected && (registered || !blocked));
      const result = transitionCheck(check, "settled", context).scorecard;
      if (expected) {
        assert(result.action === "checkpoint");
        assert.equal(result.expectedArtifacts, expected);
      } else assert.deepEqual(result, { action: "finish", clear: !rejected });
    },
  );
});
