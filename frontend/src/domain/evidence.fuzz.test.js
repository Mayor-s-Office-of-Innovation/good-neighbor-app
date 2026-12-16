import assert from "node:assert/strict";
import { it } from "vitest";
import { many, one, whole } from "../test-support/fuzz.js";
import { transitionEvidence, transitionRemoval } from "./evidence.js";
import { hasRegisteredArtifact } from "./check-completion.js";
import { readyForScorecard, resumeAction } from "./check-recovery.js";

/** @param {import("./evidence.js").Evidence & {id:string}} initial */
function session(initial) {
  let item = initial;
  let now = 100_000;
  /** @param {import("./evidence.js").EvidenceEvent} event */
  function send(event) {
    const { action, patch } = transitionEvidence(item, event, now);
    item = { ...item, ...patch };
    return action;
  }
  function start(requestId = "restart") {
    const manual = item.analysis?.recovery?.state === "manual";
    assert.equal(resumeAction(item, now) === "wait", manual);
    return send({ type: "start", manual, requestId });
  }
  function interrupt(fault, leg) {
    if (fault !== "reload") {
      const error =
        fault === "storage"
          ? { leg: "storage", status: 400 }
          : { leg, status: fault === "network" ? 0 : 503 };
      assert.equal(
        send({
          type: "failed",
          online: true,
          error,
          startedAt: now,
          sample: 0.5,
        }),
        "stop",
      );
    }
    item = JSON.parse(JSON.stringify(item));
    const due = item.analysis?.recovery?.nextAttemptAt;
    if (due) {
      assert.equal(resumeAction(item, due - 1), "wait");
      now = due;
    }
    assert(!readyForScorecard({ items: [item] }));
  }
  return {
    send,
    start,
    interrupt,
    get item() {
      return item;
    },
  };
}

/** @param {import("../test-support/fuzz.js").Random} random */
function faults(random) {
  return Array.from({ length: whole(random, 7) }, () =>
    one(random, ["reload", "network", "busy", "storage"]),
  );
}

it("retains one registration and one restart identity across interrupted attempts", () => {
  many(
    (random) => ({
      kind: one(random, ["photo", "text"]),
      transfer: faults(random),
      restart: faults(random),
      evaluate: faults(random),
      confirmed: random() < 0.5,
    }),
    ({ kind, transfer, restart, evaluate, confirmed }) => {
      const run = session({ id: "item", kind, analysis: { status: "queued" } });
      const artifactId = "original";
      for (const [i, fault] of [...transfer, null].entries()) {
        assert.equal(run.start(), "transfer");
        assert.equal(
          run.send({ type: "header", textId: i ? "other" : artifactId }),
          kind,
        );
        if (kind === "photo" && !i) {
          run.send({
            type: "checkpoint",
            upload: {
              artifactId,
              bytesUploaded: confirmed,
              putUncertain: !confirmed,
            },
          });
        }
        assert.equal(run.item.upload.artifactId, artifactId);
        if (kind === "photo") {
          assert.equal(run.item.upload.bytesUploaded, confirmed);
          assert.equal(run.item.upload.putUncertain, !confirmed);
        }
        assert(!hasRegisteredArtifact(run.item));
        if (fault) run.interrupt(fault, "upload");
      }
      run.send({ type: "registered", upload: { artifactId } });
      assert.equal(run.send({ type: "saved", artifactId }), "observe");
      run.send({
        type: "analysis",
        result: {
          artifactId,
          status: "failed",
          retryable: true,
          analysisGeneration: "first",
        },
      });
      for (const [i, fault] of [...restart, null].entries()) {
        assert.equal(run.start("request-" + i), "restart");
        assert.equal(run.item.analysis.restartRequestId, "request-0");
        assert.equal(run.item.analysis.serverGeneration, "first");
        if (fault) run.interrupt(fault, "restart");
      }
      run.send({ type: "restarted" });
      const result = {
        artifactId,
        status: "analyzed",
        analysisGeneration: "second",
      };
      for (const [i, fault] of [...evaluate, null].entries()) {
        if (i) assert.equal(run.start(), "transfer");
        assert.equal(run.send({ type: "header" }), "save");
        assert.equal(
          run.send({ type: "saved", artifactId }),
          i ? "cached" : "observe",
        );
        assert.equal(run.send({ type: "analysis", result }), "evaluate");
        if (fault) run.interrupt(fault, "evaluate");
      }
      run.send({
        type: "guidance",
        checkId: "check",
        assessment: {},
        tasks: [],
        conditions: [],
      });
      assert.equal(run.item.analysis.status, "analyzed");
      assert.equal(run.item.analysis.restartRequestId, undefined);
      assert(readyForScorecard({ items: [run.item] }));
    },
  );
});

it("repairs only the saved artifact and uses its current analysis generation", () => {
  many(
    (random) => ({
      interrupted: faults(random),
      exists: random() < 0.5,
      current: random() < 0.5,
      reserved: random() < 0.5,
    }),
    ({ interrupted, exists, current, reserved }) => {
      const artifactId = "saved";
      const run = session({
        id: "item",
        kind: "text",
        upload: reserved ? { status: "uploading", artifactId } : undefined,
        analysis: {
          status: "analyzed",
          sourceAnalysis: { artifactId, analysisGeneration: "old" },
        },
      });
      for (const fault of interrupted) {
        assert.equal(run.start(), "lookup");
        run.interrupt(fault, "start");
      }
      assert.equal(run.start(), "lookup");
      const artifacts = [
        { artifactId: "unrelated", analysisGeneration: "old" },
      ];
      if (exists)
        artifacts.push({
          artifactId,
          analysisGeneration: current ? "old" : "new",
        });
      run.send({ type: "lookup", artifacts });
      const action = run.send({ type: "header", textId: "replacement" });
      assert.equal(action, exists ? "save" : "text");
      const id = exists || reserved ? artifactId : "replacement";
      assert.equal(run.item.upload.artifactId, id);
      if (!exists) run.send({ type: "registered", upload: { artifactId: id } });
      assert.equal(
        run.send({ type: "saved", artifactId: id }),
        exists && current ? "cached" : "observe",
      );
    },
  );
});

it("keeps ambiguous deletions pending until the server confirms an outcome", () => {
  many(
    (random) => ({
      interruptions: Array.from({ length: whole(random, 8) }, () =>
        one(random, [
          { status: 0 },
          { status: 408 },
          { status: 429 },
          { status: 503 },
          { status: 409, body: { code: "EvidenceDeletionPending" } },
        ]),
      ),
      exists: random() < 0.5,
      rejected: one(random, [400, 403, 409, 422]),
    }),
    ({ interruptions, exists, rejected }) => {
      const intent = { artifactId: "target", replay: false };
      for (const error of interruptions) {
        assert.equal(transitionRemoval(intent, { type: "saved" }), "delete");
        assert.equal(
          transitionRemoval(intent, { type: "failed", error }),
          "pending",
        );
        intent.replay = true;
      }
      const action = transitionRemoval(intent, {
        type: "failed",
        error: { status: rejected },
      });
      if (!interruptions.length) return assert.equal(action, "restore");
      assert.equal(action, "verify");
      assert.equal(transitionRemoval(intent, { type: "verified" }), "pending");
      const artifacts = [{ artifactId: "other" }];
      if (exists) artifacts.push({ artifactId: "target" });
      assert.equal(
        transitionRemoval(intent, { type: "verified", artifacts }),
        exists ? "restore" : "remove",
      );
    },
  );
});
