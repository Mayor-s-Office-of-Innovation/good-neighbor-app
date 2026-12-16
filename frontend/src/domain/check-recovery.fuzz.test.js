import assert from "node:assert/strict";
import { it } from "vitest";
import { many, one, whole } from "../test-support/fuzz.js";
import {
  evidenceWork,
  nextRecoveryDelay,
  scorecardWork,
} from "./check-recovery.js";
import { nextRecovery } from "./evidence-retry.js";

const siteId = "site-a";
const submittedAt = "2026-08-27T00:21:00.000Z";
const photo = () => ({
  id: "photo",
  kind: "photo",
  media: { key: "synthetic" },
  analysis: { status: "waiting" },
});

// Only deliver a result to work the preceding pass actually started. Reload
// keeps the device record and server facts, but loses both in-flight requests.
/** @param {string[]} events */
function run(events) {
  let check = { id: "check", siteId, status: "in-progress", items: [] };
  const context = { nowMs: 100_000, boundSiteId: siteId, online: false };
  let sending = false,
    completing = false;
  let uploaded = false,
    registered = false,
    analyzed = false;
  let requests = 0;
  let resumeAt = 0;
  for (const [index, event] of events.entries()) {
    try {
      if (event === "reload") {
        check = JSON.parse(JSON.stringify(check));
        sending = completing = false;
      }
      if (event === "capture") check.items.push(photo());
      const item = check.items[0];
      switch (event) {
        case "finish":
          check.status = "capture-complete";
          check.submittedAt = submittedAt;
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
          assert(sending && !uploaded);
          uploaded = true;
          item.upload = {
            status: "uploading",
            artifactId: "reserved",
            bytesUploaded: true,
          };
          break;
        case "register":
          assert(sending && uploaded);
          assert.equal(item.upload.artifactId, "reserved");
          assert.equal(item.upload.bytesUploaded, true);
          registered = true;
          item.upload.status = "uploaded";
          item.analysis = { status: "analyzing", artifactId: "reserved" };
          break;
        case "analyze":
          assert(sending && registered);
          sending = false;
          analyzed = true;
          item.analysis.status = "analyzed";
          delete item.analysis.recovery;
          break;
        case "timeout":
          assert(sending);
          sending = false;
          resumeAt = context.nowMs + 2000;
          item.analysis.recovery = nextRecovery(
            null,
            registered ? "observe" : "upload",
            { status: 503 },
            context.nowMs,
            0.5,
          );
          break;
        case "early":
          context.nowMs += 1999;
          break;
        case "due":
          context.nowMs++;
          break;
        case "save failed":
          assert(completing);
          completing = false;
          check.finalizationRecovery = nextRecovery(
            check.finalizationRecovery,
            "complete",
            { status: 503 },
            context.nowMs,
            0.5,
          );
          break;
        case "advance":
          context.nowMs += 10_000;
          break;
        case "complete":
          assert(completing);
          check.scorecardDone = true;
          completing = false;
          break;
      }

      const uploads = event !== "settled" && event !== "analyze";
      const connected = context.online && context.boundSiteId === siteId;
      const work = evidenceWork(item, {
        ...context,
        siteId,
        uploads,
        active: sending,
      });
      const score = scorecardWork(check, {
        ...context,
        active: completing,
        manual: event === "manual",
      });
      const delay = nextRecoveryDelay([check], context);
      if (context.boundSiteId !== siteId || check.scorecardDone)
        assert.equal(delay, null);
      if (!context.online && delay !== null) assert.equal(delay, 60_000);
      if (event === "early") assert.equal(delay, 1000);
      if (work.action !== "wait") {
        assert(connected && uploads && !sending && !analyzed);
        assert.equal(work.action, "resume");
        assert(context.nowMs >= resumeAt);
        sending = true;
      }
      if (completing) assert.equal(score.action, "reuse");
      else if (score.action === "request") {
        assert(
          connected &&
            registered &&
            analyzed &&
            check.submittedAt &&
            !check.scorecardDone,
        );
        if (requests === 4) assert.equal(event, "manual");
        else if (requests > 0) assert.equal(event, "advance");
        assert.equal(score.originSiteId, siteId);
        assert.equal(score.completedAt, submittedAt);
        assert.equal(score.expectedArtifacts, 1);
        completing = true;
        requests++;
      } else assert.equal(score.action, "wait");
    } catch (error) {
      error.message = `Step ${index + 1}: ${events.slice(0, index + 1).join(" → ")}\n${error.message}`;
      throw error;
    }
  }
  assert.equal(
    requests,
    1 + events.filter((event) => event === "save failed").length,
  );
}

it("resumes a stored upload after reopening offline and coalesces two wake-ups", () => {
  run([
    "capture",
    "finish",
    "reload",
    "online",
    "upload",
    "reload",
    "register",
    "analyze",
    "wake",
    "wake",
    "complete",
    "wake",
  ]);
});

it("recovers across interruptions before upload, registration or analysis", () => {
  many((random) => {
    const events = ["capture", "online", "upload", "register", "analyze"];
    events.splice(1 + whole(random, events.length), 0, "finish");
    const before = one(random, ["upload", "register", "analyze"]);
    const pause = one(random, [
      ["offline", "reload", "online"],
      ["offline", "reload", "unbind", "online", "switch", "return"],
      ["timeout", "offline", "reload", "online", "early", "due"],
      ["reload", "wake"],
    ]);
    events.splice(events.indexOf(before), 0, ...pause);
    events.splice(1 + whole(random, events.length), 0, "settled");
    const failures = whole(random, 5);
    for (let i = 0; i < failures; i++) events.push("save failed", "advance");
    if (failures === 4) events.push("manual");
    return [...events, "wake", "complete", "reload", "wake"];
  }, run);
});

it("counts only surviving registrations after deletion or repair", () => {
  many(
    (random) => ({
      saved: whole(random, 4),
      rejected: one(random, [true, false]),
      registered: one(random, [true, false]),
      blocked: one(random, [true, false]),
    }),
    ({ saved, rejected, registered, blocked }) => {
      const context = {
        nowMs: 1000,
        boundSiteId: siteId,
        online: true,
        active: false,
      };
      const full = { ...context, siteId, uploads: true };
      const ids = new Set(
        Array.from({ length: saved }, (_, i) => `saved-${i}`),
      );
      const others = [...ids].map((id) => ({
        id,
        kind: "text",
        analysis: { status: "analyzed", artifactId: id },
      }));
      const item = {
        ...photo(),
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
      if (registered) ids.add("reserved");
      const score = () => scorecardWork(check, context);
      assert.equal(score().action, "wait", "pending deletion");
      assert.equal(evidenceWork(item, full).action, "delete");
      if (!rejected) {
        ids.delete("reserved");
        check.items.pop();
      } else {
        item.deletionPending = false;
        const saving = { removing: new Set([item.id]) };
        assert.equal(
          scorecardWork(check, { ...context, ...saving }).action,
          "wait",
          "saving rejection",
        );
        assert.equal(
          evidenceWork(item, { ...full, active: true }).action,
          "wait",
        );
        if (!registered && !blocked) {
          assert.equal(score().action, "wait", "reservation alone");
          assert.equal(evidenceWork(item, full).action, "repair");
          item.upload.status = "uploaded";
          ids.add("reserved");
        }
      }
      const result = score();
      if (ids.size) {
        assert.equal(result.action, "request");
        assert.equal(result.expectedArtifacts, ids.size);
      } else {
        assert.deepEqual(result, { action: "finish", clear: !rejected });
      }
    },
  );
});
