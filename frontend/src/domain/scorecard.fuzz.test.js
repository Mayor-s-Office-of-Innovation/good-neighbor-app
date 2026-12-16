import assert from "node:assert/strict";
import { it } from "vitest";
import { many, one, whole } from "../test-support/fuzz.js";
import { transitionScorecard } from "./scorecard.js";

const siteId = "site-a";
const submittedAt = "2026-08-27T00:21:00.000Z";

function ready() {
  return {
    id: "check",
    siteId,
    submittedAt,
    status: "capture-complete",
    items: [
      {
        id: "photo",
        kind: "photo",
        analysis: { status: "analyzed", artifactId: "registered" },
      },
    ],
  };
}

// Interrupt an outstanding save or poll. The original session will be
// available again on the next pass.
const changes = {
  removed: { check: null },
  switched: { boundSiteId: "site-b" },
  deleting: { removalPending: true },
  offline: { online: false },
  resubmitted: {
    check: { ...ready(), submittedAt: "2026-08-28T00:21:00.000Z" },
  },
  emptied: { check: { ...ready(), items: [] } },
};

const failures = {
  network: { status: 0 },
  pending: { status: 0, body: { code: "analyses_pending" } },
  busy: { status: 429, retryAfterMs: 5_000 },
  changed: { name: "AbortError" },
};

it("finishes after interruptions, respecting retry deadlines and the manual retry limit", () => {
  many(
    (random) =>
      Array.from({ length: 1 + whole(random, 24) }, () => ({
        fault: one(random, [
          "reload",
          "network",
          "pending",
          "changed",
          "busy",
          "busy",
        ]),
        afterPoll: random() < 0.5,
        change: one(random, Object.keys(changes)),
        sample: random(),
      })),
    (interruptions) => {
      /** @type {import("./scorecard.js").Context} */
      const context = {
        check: ready(),
        nowMs: 100_000,
        online: true,
        boundSiteId: siteId,
      };
      const wake = (manual = false) =>
        transitionScorecard(null, { type: "wake", manual }, context);
      let busyResponses = 0;
      // End every trace with one uninterrupted attempt.
      for (const interruption of [...interruptions, null]) {
        const manual = busyResponses === 4;
        if (manual) {
          assert.equal(wake().action, "wait");
          busyResponses = 0;
        }
        const start = wake(manual);
        assert(start.action === "checkpoint");
        assert.equal(start.recovery.attempts ?? 0, busyResponses);
        context.check.finalizationRecovery = start.recovery;
        const { fault, afterPoll, change, sample } = interruption ?? {};
        if (fault === "reload") {
          // Only the saved check survives. The next wake must reclaim it.
          context.check = structuredClone(context.check);
          continue;
        }
        let step = start;
        if (fault !== "changed" || afterPoll) {
          const poll = transitionScorecard(
            step,
            { type: "succeeded" },
            context,
          );
          assert(poll.action === "poll");
          assert.equal(poll.expectedArtifacts, 1);
          step = poll;
        }
        if (fault === "changed") {
          const latest = { ...context, ...changes[change] };
          const result = transitionScorecard(
            step,
            { type: "succeeded" },
            latest,
          );
          assert.equal(result.action, "abort");
        } else if (!interruption || (afterPoll && fault !== "pending")) {
          const request = transitionScorecard(
            step,
            { type: "succeeded" },
            context,
          );
          assert(request.action === "complete");
          assert.equal(request.originSiteId, siteId);
          assert.equal(request.completedAt, submittedAt);
          step = request;
        }
        assert.equal(
          transitionScorecard(step, { type: "wake" }, context).action,
          "reuse",
        );
        if (!interruption) {
          assert.deepEqual(
            transitionScorecard(step, { type: "succeeded" }, context),
            {
              action: "finish",
              clear: false,
            },
          );
          break;
        }
        const next = transitionScorecard(
          step,
          { type: "failed", error: failures[fault], sample },
          context,
        );
        assert(next.action === "recover");
        const { recovery } = next;
        context.check.finalizationRecovery = recovery;
        if (fault === "busy") busyResponses++;
        assert.equal(recovery.attempts ?? 0, Math.min(busyResponses, 3));
        if (busyResponses === 4) assert.equal(recovery.state, "manual");
        else if (fault === "network" || fault === "changed")
          assert.equal(recovery.state, "waiting");
        else {
          assert.equal(recovery.state, "scheduled");
          const due = recovery.nextAttemptAt;
          if (fault === "pending") assert.equal(due, context.nowMs + 15_000);
          else assert(due >= context.nowMs + 5_000);
          context.nowMs = due - 1;
          assert.equal(wake().action, "wait");
          context.nowMs = due;
        }
      }
    },
  );
});
